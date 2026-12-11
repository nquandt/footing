import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentHarness, HarnessTurn, HarnessTurnResult, HarnessUsage } from "./harness.ts";
import { RUN_TOOLS_SERVER } from "./run-tools.ts";

// The GitHub Copilot CLI as the harness of a local run (`copilot -p`, non-interactive), signed in as the developer:
// its own login (`copilot login`), `COPILOT_GITHUB_TOKEN`, or the GitHub CLI's login. Footing passes no token and
// makes no model call: the CLI talks to GitHub Copilot. Each turn is one `copilot -p` process; a hint resumes the
// session (`--session-id`). The output tools are Footing's MCP server (`--additional-mcp-config`).
//
// Safety: repository text is data. The CLI does not load the repository's own instructions (`--no-custom-instructions`)
// nor its built-in MCP servers, it may touch only the workspace (path checks stay on), it gets no URL, and in
// non-interactive mode every request that no `--allow-tool` rule allows is denied. Writes are allowed only to a
// persona that changes files; shell commands beyond the read-only ones only with `shell: true`; `git push`, `git
// commit` and `gh` never.

/** How to start the Copilot CLI: `["copilot"]`, an absolute path, or `["gh", "copilot", "--"]`. */
export type CopilotCommand = string[];

export interface CopilotCliOptions {
  command: CopilotCommand;
  /** The environment of the CLI (default: this process's, without `GH_TOKEN` and `GITHUB_TOKEN`). */
  env?: Record<string, string | undefined>;
  /** Where each turn's JSONL events are written (for `--verbose` and the run folder). */
  logDir?: string;
}

/** The environment of the CLI: a connector token in `GITHUB_TOKEN`/`GH_TOKEN` is not the developer's Copilot login. */
export function copilotEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out = { ...env };
  delete out.GH_TOKEN;
  delete out.GITHUB_TOKEN;
  return out;
}

/**
 * The CLI arguments of one turn (exported for tests). `promptOnStdin`: the prompt is piped on stdin, not given as
 * `-p` (the `docker` harness: no prompt in process arguments or container metadata).
 */
export function copilotArgs(
  t: HarnessTurn,
  files: { mcpConfig: string; usage: string },
  opts: { promptOnStdin?: boolean; secretEnvVars?: string[] } = {},
): string[] {
  const args = [
    ...(opts.promptOnStdin ? [] : ["-p", t.prompt]),
    "--session-id",
    t.sessionId,
    "--output-format",
    "json",
    "--usage-output-file",
    files.usage,
    "--additional-mcp-config",
    `@${files.mcpConfig}`,
    "--no-custom-instructions",
    "--disable-builtin-mcps",
    "--no-auto-update",
    "--no-ask-user",
    "--allow-tool",
    RUN_TOOLS_SERVER,
  ];
  if (t.permissions.write) args.push("--allow-tool", "write");
  if (t.permissions.shell) args.push("--allow-tool", "shell");
  args.push("--deny-tool", "shell(git push)", "--deny-tool", "shell(git commit)", "--deny-tool", "shell(gh)");
  if (t.model) args.push("--model", t.model);
  if (opts.secretEnvVars?.length) args.push(`--secret-env-vars=${opts.secretEnvVars.join(",")}`);
  return args;
}

/** Reads the JSONL events of a turn: the last assistant message, its model, and the result's exit code. */
export function readEvents(jsonl: string): { text: string; model?: string; exitCode?: number; error?: string } {
  let text = "";
  let model: string | undefined;
  let exitCode: number | undefined;
  let error: string | undefined;
  for (const line of jsonl.split(/\r?\n/)) {
    if (!line.startsWith("{")) continue;
    let e: { type?: string; data?: Record<string, unknown>; exitCode?: number };
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.type === "assistant.message" && e.data) {
      if (typeof e.data.content === "string" && e.data.content.trim()) text = e.data.content;
      if (typeof e.data.model === "string") model = e.data.model;
    } else if (e.type === "session.error" && e.data) {
      error = typeof e.data.message === "string" ? e.data.message : JSON.stringify(e.data);
    } else if (e.type === "result" && typeof e.exitCode === "number") exitCode = e.exitCode;
  }
  return {
    text,
    ...(model ? { model } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(error ? { error } : {}),
  };
}

/** Reads `--usage-output-file`: tokens and premium requests of the turn. */
export function readUsage(json: string | null, model?: string): HarnessUsage {
  const usage: HarnessUsage = { provider: "github-copilot", ...(model ? { model } : {}) };
  if (!json) return usage;
  try {
    const u = JSON.parse(json) as {
      totalPremiumRequestCost?: number;
      tokenDetails?: { input?: { tokenCount?: number }; output?: { tokenCount?: number } };
    };
    if (typeof u.tokenDetails?.input?.tokenCount === "number") usage.inputTokens = u.tokenDetails.input.tokenCount;
    if (typeof u.tokenDetails?.output?.tokenCount === "number") usage.outputTokens = u.tokenDetails.output.tokenCount;
    if (typeof u.totalPremiumRequestCost === "number") usage.premiumRequests = u.totalPremiumRequestCost;
  } catch {
    // no usage
  }
  return usage;
}

export function copilotCliHarness(opts: CopilotCliOptions): AgentHarness {
  return {
    name: "copilot-cli",
    async turn(t: HarnessTurn): Promise<HarnessTurnResult> {
      const mcpConfig = join(t.stateDir, "mcp-config.json");
      const usageFile = join(t.stateDir, `usage-${t.turn}.json`);
      writeFileSync(
        mcpConfig,
        JSON.stringify({
          mcpServers: {
            [RUN_TOOLS_SERVER]: { type: "local", command: t.runTools.command, args: t.runTools.args, tools: ["*"] },
          },
        }),
      );
      const [cmd, ...prefix] = opts.command;
      if (!cmd) return { ok: false, text: "", error: "no Copilot CLI command" };
      const proc = Bun.spawn([cmd, ...prefix, ...copilotArgs(t, { mcpConfig, usage: usageFile })], {
        cwd: t.cwd,
        env: copilotEnv(opts.env ?? process.env),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      let timedOut = false;
      const kill = () => proc.kill();
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, t.timeoutMs);
      t.signal.addEventListener("abort", kill, { once: true });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      clearTimeout(timer);
      t.signal.removeEventListener("abort", kill);
      if (opts.logDir) writeFileSync(join(opts.logDir, `turn-${t.turn}.jsonl`), stdout);
      const events = readEvents(stdout);
      const usage = readUsage(
        await Bun.file(usageFile)
          .text()
          .catch(() => null),
        events.model,
      );
      if (timedOut) return { ok: false, text: events.text, timedOut: true, error: "the turn ran out of time", usage };
      if (t.signal.aborted) return { ok: false, text: events.text, error: "cancelled", usage };
      const exit = events.exitCode ?? code;
      if (exit !== 0) {
        const why = events.error ?? stderr.trim().split(/\r?\n/).slice(-3).join(" ").slice(0, 500);
        return { ok: false, text: events.text, error: `copilot exited with ${exit}${why ? `: ${why}` : ""}`, usage };
      }
      return { ok: true, text: events.text, usage };
    },
  };
}
