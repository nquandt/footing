import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderRunTools, runToolsSourcesHash } from "../../../../scripts/embed-cli-assets.ts";
import {
  AUTH_VOLUME,
  COPILOT_VERSION,
  copilotDockerHarness,
  type DockerResult,
  type DockerRun,
  dockerFailure,
  dockerfile,
  ensureImage,
  type HarnessTurn,
  imageTag,
  NO_AUTH_EXIT,
  RUN_TOOLS_JS,
  RUN_TOOLS_SOURCES_SHA256,
  redact,
  TOKEN_ENV,
  writeRunState,
} from "../src/index.ts";

// The docker runner with a fake docker CLI (it records the calls and answers from a script): no engine, no network.

const root = mkdtempSync(join(tmpdir(), "footing-docker-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const TOKEN = "ghu_0123456789abcdefghijABCDEFGHIJ0123";

interface Call {
  args: string[];
  stdin?: string;
}

function fakeDocker(answer: (args: string[]) => Partial<DockerResult> = () => ({})): {
  docker: DockerRun;
  calls: Call[];
} {
  const calls: Call[] = [];
  const docker: DockerRun = async (args, opts = {}) => {
    calls.push({ args, ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}) });
    return { code: 0, stdout: "", stderr: "", ...answer(args) };
  };
  return { docker, calls };
}

let n = 0;
function turn(over: Partial<HarnessTurn> = {}): HarnessTurn {
  const dir = join(root, `run-${++n}`);
  const cwd = join(dir, "workspace");
  const stateDir = join(dir, "state");
  mkdirSync(cwd, { recursive: true });
  writeRunState(stateDir, { type: "object", properties: { echo: { type: "string" } } });
  return {
    sessionId: `s-${n}`,
    turn: 0,
    prompt: "SECRET-PROMPT: grade the repository",
    cwd,
    stateDir,
    runTools: { command: "unused", args: [] },
    permissions: { write: false, shell: false },
    timeoutMs: 600_000,
    signal: new AbortController().signal,
    ...over,
  };
}

describe("copilotDockerHarness", () => {
  test("one hardened container per run; the prompt on stdin; the token by name only; rm -f on close", async () => {
    const { docker, calls } = fakeDocker((args) =>
      args[0] === "exec"
        ? { stdout: `${JSON.stringify({ type: "assistant.message", data: { content: "done" } })}\n` }
        : {},
    );
    const h = copilotDockerHarness({ docker, toolsScript: RUN_TOOLS_JS, env: { [TOKEN_ENV]: TOKEN } });
    const t = turn();
    const r = await h.turn(t);
    expect(r.ok).toBe(true);
    const [run, exec] = calls;
    expect(run?.args.slice(0, 2)).toEqual(["run", "--detach"]);
    for (const flag of [
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--pull=never",
      "--log-driver=none",
      "/tmp:rw,nosuid,nodev,exec,size=1g,mode=1777",
      "/usr/bin/timeout",
      "--signal=KILL",
    ]) {
      expect(run?.args).toContain(flag);
    }
    expect(run?.args.find((a) => a.includes("target=/workspace"))).toEndWith(",readonly");
    expect(run?.args.join(" ")).toContain(imageTag());
    // With a token, no credentials volume.
    expect(run?.args.join(" ")).not.toContain(AUTH_VOLUME);
    expect(exec?.args[0]).toBe("exec");
    expect(exec?.args).toContain("--interactive");
    expect(exec?.args).toContain("--no-color");
    const env = exec?.args.indexOf("--env") ?? -1;
    expect(exec?.args[env + 1]).toBe(TOKEN_ENV);
    expect(exec?.args).toContain(`--secret-env-vars=${TOKEN_ENV}`);
    expect(exec?.stdin).toBe(t.prompt);
    for (const c of calls) {
      expect(c.args.join(" ")).not.toContain(TOKEN);
      expect(c.args.join(" ")).not.toContain("SECRET-PROMPT");
    }
    // Pushing, committing and gh stay denied inside the container too.
    expect(exec?.args.join(" ")).toContain("--deny-tool");
    expect(exec?.args.join(" ")).toContain("git push");
    // The MCP server of the output tools runs in the container, from the embedded script.
    expect(await Bun.file(join(t.stateDir, "mcp-config.json")).text()).toContain("/opt/footing/run-tools.mjs");
    expect(await Bun.file(join(t.stateDir, "..", "tools", "run-tools.mjs")).text()).toBe(RUN_TOOLS_JS);
    // A hint resumes the same container.
    await h.turn({ ...t, turn: 1, prompt: "hint" });
    expect(calls.filter((c) => c.args[0] === "run")).toHaveLength(1);
    await h.close?.(t.sessionId);
    const rm = calls.at(-1)?.args ?? [];
    expect(rm.slice(0, 2)).toEqual(["rm", "-f"]);
    expect(rm[2]).toBe(run?.args[run.args.indexOf("--name") + 1]);
  });

  test("without a token: the credentials volume, read-only; no login in it: a clear error", async () => {
    const { docker, calls } = fakeDocker((args) => (args[0] === "exec" ? { code: NO_AUTH_EXIT } : {}));
    const h = copilotDockerHarness({ docker, toolsScript: RUN_TOOLS_JS, env: {} });
    const r = await h.turn(turn());
    expect(calls[0]?.args.join(" ")).toContain(`type=volume,source=${AUTH_VOLUME},target=`);
    expect(calls[0]?.args.find((a) => a.includes(AUTH_VOLUME))).toEndWith(",readonly");
    expect(calls[1]?.args).not.toContain("--env");
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("footing login --runner docker") });
  });

  test("the container does not start: removed, and the error says why", async () => {
    const { docker, calls } = fakeDocker((args) =>
      args[0] === "run" ? { code: 125, stderr: "Error response from daemon: mounts denied" } : {},
    );
    const h = copilotDockerHarness({ docker, toolsScript: RUN_TOOLS_JS, env: {} });
    const r = await h.turn(turn());
    expect(r.ok).toBe(false);
    expect(r.error).toContain("exit 125");
    expect(calls.at(-1)?.args.slice(0, 2)).toEqual(["rm", "-f"]);
    expect(calls.some((c) => c.args[0] === "exec")).toBe(false);
  });

  test("cancelled: the container is removed at once", async () => {
    const abort = new AbortController();
    const { docker, calls } = fakeDocker((args) => {
      if (args[0] === "exec") abort.abort();
      return {};
    });
    const h = copilotDockerHarness({ docker, toolsScript: RUN_TOOLS_JS, env: {} });
    const r = await h.turn(turn({ signal: abort.signal }));
    expect(r).toMatchObject({ ok: false, error: "cancelled" });
    expect(calls.map((c) => c.args[0])).toEqual(["run", "exec", "rm"]);
  });
});

describe("docker errors", () => {
  test("exit codes, authentication, unknown model; tokens never shown", () => {
    const env = { [TOKEN_ENV]: TOKEN };
    expect(dockerFailure({ code: 137, stdout: "", stderr: "" })).toContain("exit 137");
    expect(dockerFailure({ code: 125, stdout: "", stderr: "no such image" })).toContain("exit 125");
    expect(dockerFailure({ code: 1, stdout: "", stderr: `401 Unauthorized for ${TOKEN}` }, env)).toContain(
      "could not authenticate",
    );
    const model = dockerFailure(
      { code: 1, stdout: "", stderr: `Error: model "gpt-x" is not available (${TOKEN})` },
      env,
    );
    expect(model).toContain("--model");
    expect(model).not.toContain(TOKEN);
    expect(redact(`token ${TOKEN} and github_pat_${"a".repeat(30)} at https://u:p@example.com/x`, {})).toBe(
      "token [redacted] and [redacted] at https://[redacted]@example.com/x",
    );
  });
});

describe("the image", () => {
  test("pinned: base image by digest, Copilot by version; the tag follows the Dockerfile", () => {
    expect(dockerfile()).toMatch(/^FROM node:[^@\s]+@sha256:[0-9a-f]{64}$/m);
    expect(dockerfile()).toContain(`@github/copilot@${COPILOT_VERSION}`);
    expect(dockerfile()).toContain("USER node");
    expect(imageTag()).toMatch(new RegExp(`^footing-copilot:${COPILOT_VERSION.replaceAll(".", "\\.")}-[0-9a-f]{12}$`));
  });

  test("ensureImage: there already, no build; missing, built from the Dockerfile on stdin", async () => {
    const have = fakeDocker();
    expect(await ensureImage(have.docker)).toEqual({ built: false });
    expect(have.calls).toHaveLength(1);
    const missing = fakeDocker((args) => (args[0] === "image" ? { code: 1 } : {}));
    const logs: string[] = [];
    expect(await ensureImage(missing.docker, { log: (l) => logs.push(l) })).toEqual({ built: true });
    const build = missing.calls.at(-1);
    expect(build?.args).toEqual([
      "buildx",
      "build",
      "--load",
      "--tag",
      imageTag(),
      "--label",
      "dev.footing.image=1",
      "-",
    ]);
    expect(build?.stdin).toBe(dockerfile());
    expect(logs[0]).toContain("building");
  });

  test("ensureImage: an engine that does not answer is an error, not a hang", async () => {
    const { docker } = fakeDocker(() => ({ code: 137, killed: true }));
    await expect(ensureImage(docker)).rejects.toThrow("did not answer");
  });
});

describe("the embedded output tools (RUN_TOOLS_JS)", () => {
  test("matches its sources (bun run embed)", () => {
    expect(RUN_TOOLS_SOURCES_SHA256).toBe(runToolsSourcesHash());
  });

  test("the bundle is self-contained and renders", async () => {
    const js = await renderRunTools();
    expect(js).toContain("RUN_TOOLS_JS");
    expect(RUN_TOOLS_JS).not.toMatch(/from "(?!node:)[^"]+"/);
  });

  test("serves the MCP tools over stdio as a standalone script", async () => {
    const dir = join(root, "standalone");
    const stateDir = join(dir, "state");
    writeRunState(stateDir, {
      type: "object",
      required: ["echo"],
      properties: { echo: { type: "string", minLength: 2 } },
      additionalProperties: false,
    });
    const script = join(dir, "run-tools.mjs");
    writeFileSync(script, RUN_TOOLS_JS);
    const msgs = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "set_echo", arguments: { value: "x" } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "set_echo", arguments: { value: "hello" } } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_outputs", arguments: {} } },
    ];
    const proc = Bun.spawn([process.execPath, script, stateDir], {
      stdin: new Blob([`${msgs.map((m) => JSON.stringify(m)).join("\n")}\n`]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    const replies = out
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(replies.map((r) => r.id)).toEqual([1, 2, 3, 4, 5]);
    expect(replies[1].result.tools.map((t: { name: string }) => t.name)).toEqual(["set_echo", "get_outputs"]);
    expect(replies[2].result.isError).toBe(true);
    expect(replies[3].result.isError).toBe(false);
    expect(replies[4].result.content[0].text).toContain("hello");
  });
});
