import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { type AgentRun, isTerminal } from "@footing/agent-run-contract";
import {
  type AgentHarness,
  AUTH_HELP,
  AUTH_VOLUME,
  COPILOT_VERSION,
  copilotCliHarness,
  copilotDockerHarness,
  type DockerRun,
  dockerCli,
  dockerLogin,
  ensureImage,
  imageTag,
  type LocalAgentRunClient,
  localAgentRunClient,
  RUN_TOOLS_JS,
  serveRunTools,
  TOKEN_ENV,
  type WorkspaceRunner,
} from "@footing/agent-run-local";
import { loadConfig } from "@footing/config";
import type { LocalGit } from "@footing/connector-local";
import type { CheckResult } from "@footing/domain";
import type { Clock, Logger } from "@footing/ports";
import { systemClock } from "@footing/ports";
import { assessPath } from "../assess-local.ts";
import { reportDetail } from "../report.ts";
import { consoleLogger, createRuntime, onceGit, packSources, type Runtime } from "../runtime.ts";
import { loadLocalAgent, type PackSource } from "./assets.ts";
import { COPILOT_INSTALL_HINT, copilotVersion, findCopilot } from "./copilot.ts";
import { footingHome, selfCommand } from "./home.ts";
import { exec as defaultExec, type Exec, git } from "./proc.ts";
import { type ProgressStream, runProgress } from "./progress.ts";
import {
  allowedPaths,
  checkCodeowners,
  checkNotes,
  checkSecrets,
  checkText,
  headTree,
  normalizePath,
} from "./proposal.ts";
import { type LocalRepo, localGitOf, localRepo } from "./repo.ts";
import { worktreeRunner } from "./worktree.ts";

// `footing judge`, `footing propose`, `footing doctor`, `footing login`: the judge and the author on the developer's
// computer, with the same agent definitions and typed runs as the cloud (docs/specs/local-runs.md, ADR-0022). No
// Agent Plane, no Footing server, no Azure: a local Agent Run host, a git worktree, and the GitHub Copilot CLI, on
// the computer (`--runner worktree`) or in a local hardened container (`--runner docker`).

/** Test seams of the local commands. */
export interface LocalOverrides {
  /** The agent program (tests: a fake that sets outputs). Default: the GitHub Copilot CLI. */
  harness?: AgentHarness;
  /** Process runner for git, gh and copilot (default: Bun.spawn). */
  exec?: Exec;
  /** Footing's folder (default: $FOOTING_HOME or ~/.footing). */
  home?: string;
  clock?: Clock;
  log?: Logger;
  out?: (line: string) => void;
  /** Run ids and session ids (tests). */
  newRunId?: () => string;
  /** The branch suffix of `propose` (tests). */
  newSuffix?: () => string;
  /** The docker CLI (tests: a fake). Default: `docker` on PATH. */
  docker?: DockerRun;
  /** Where progress goes (default: process.stderr). */
  stderr?: ProgressStream;
  /** Ctrl-C (tests: a signal they abort). Default: SIGINT and SIGTERM of this process. */
  interrupt?: AbortSignal;
  /** Environment (`FOOTING_CONFIG`, `FOOTING_RUNNER`, `COPILOT_GITHUB_TOKEN`); default `process.env`. */
  env?: Record<string, string | undefined>;
  /** Folder where Footing looks for `footing.config.yaml`; default `process.cwd()`. */
  cwd?: string;
}

export interface LocalFlags {
  config?: string;
  db?: string;
  practice?: string;
  runner?: string;
  model?: string;
  copilot?: string;
  agents?: string;
  out?: string;
  notes?: string;
  shell?: boolean;
  keep?: boolean;
  force?: boolean;
  rejudge?: boolean;
  push?: boolean;
  pr?: boolean;
  live?: boolean;
  verbose?: boolean;
  patch?: string;
  host?: string;
}

export type RunnerName = "worktree" | "docker";

/** `--runner`, else `$FOOTING_RUNNER`, else `worktree` (ADR-0022 amendment 1: docker is opt-in). */
export function runnerName(
  flag: string | undefined,
  env: Record<string, string | undefined> = process.env,
): RunnerName {
  const runner = flag ?? env.FOOTING_RUNNER ?? "worktree";
  if (runner === "sand") {
    throw new Error(
      "--runner sand is not available yet (ADR-0022: a later step runs the agent in a local Sand sandbox); use --runner docker or worktree",
    );
  }
  if (runner !== "worktree" && runner !== "docker") throw new Error(`--runner ${runner}: one of worktree, docker`);
  return runner;
}

/** Calls `fn` once on Ctrl-C (or the test's signal) until the returned function is called. */
function onInterrupt(o: LocalOverrides, fn: () => void): () => void {
  if (o.interrupt) {
    if (o.interrupt.aborted) fn();
    o.interrupt.addEventListener("abort", fn, { once: true });
    return () => o.interrupt?.removeEventListener("abort", fn);
  }
  let fired = false;
  const handler = () => {
    if (fired) return;
    fired = true;
    fn();
  };
  process.on("SIGINT", handler);
  process.on("SIGTERM", handler);
  return () => {
    process.off("SIGINT", handler);
    process.off("SIGTERM", handler);
  };
}

interface Setup {
  runner: RunnerName;
  env: Record<string, string | undefined>;
  run: Exec;
  home: string;
  clock: Clock;
  log: Logger;
  out: (line: string) => void;
  repo: LocalRepo;
  /** git as the local connector asks it, with the answers `localRepo` got: the assessment starts no git process. */
  localGit: LocalGit;
  packs: PackSource[];
  dbPath?: string;
}

async function setup(path: string, flags: LocalFlags, o: LocalOverrides): Promise<Setup> {
  const env = o.env ?? process.env;
  const runner = runnerName(flags.runner, env);
  const run = o.exec ?? defaultExec;
  const home = o.home ?? footingHome();
  mkdirSync(home, { recursive: true });
  const loaded = loadConfig({ cwd: o.cwd ?? process.cwd(), path: flags.config, env });
  // No config file: the store is Footing's own (~/.footing), never a folder in the developer's repository.
  const dbPath = flags.db ?? (loaded.file ? undefined : join(home, "footing.db"));
  const localGit = onceGit(localGitOf(run));
  const repo = await localRepo(run, path, localGit);
  return {
    runner,
    env,
    run,
    home,
    clock: o.clock ?? systemClock,
    log: o.log ?? consoleLogger(Boolean(flags.verbose)),
    out: o.out ?? ((line) => process.stdout.write(`${line}\n`)),
    repo,
    localGit,
    packs: packSources({ loaded }),
    ...(dbPath ? { dbPath } : {}),
  };
}

async function harnessFor(s: Setup, flags: LocalFlags, o: LocalOverrides, logDir?: string): Promise<AgentHarness> {
  if (s.runner === "docker") {
    const docker = o.docker ?? dockerCli();
    if (!o.harness) {
      await ensureImage(docker, { log: s.out });
      if (!s.env[TOKEN_ENV] && (await docker(["volume", "inspect", AUTH_VOLUME], { timeoutMs: 30_000 })).code !== 0) {
        throw new Error(`Copilot has no login in the docker runner: ${AUTH_HELP}`);
      }
    }
    return (
      o.harness ??
      copilotDockerHarness({ docker, toolsScript: RUN_TOOLS_JS, env: s.env, ...(logDir ? { logDir } : {}) })
    );
  }
  if (o.harness) return o.harness;
  const loc = await findCopilot(s.run, flags.copilot ? { flag: flags.copilot } : {});
  if (!loc) throw new Error(`the GitHub Copilot CLI was not found: ${COPILOT_INSTALL_HINT}`);
  return copilotCliHarness({ command: loc.command, ...(logDir ? { logDir } : {}) });
}

function client(
  s: Setup,
  harness: AgentHarness,
  runner: WorkspaceRunner,
  flags: LocalFlags,
  o: LocalOverrides,
): LocalAgentRunClient {
  const self = selfCommand();
  return localAgentRunClient({
    agents: [loadLocalAgent("footing", flags.agents)],
    harness,
    runner,
    workRoot: join(s.home, "work"),
    runTools: (stateDir) => ({ command: self.command, args: [...self.args, "__run-tools", stateDir] }),
    clock: s.clock,
    log: s.log,
    maxConcurrent: 3,
    ...(flags.model ? { model: flags.model } : {}),
    ...(flags.keep ? { keep: true } : {}),
    ...(o.newRunId ? { newRunId: o.newRunId, newSessionId: o.newRunId } : {}),
  });
}

const slug = (repo: LocalRepo) =>
  basename(repo.root)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-");
const stamp = (clock: Clock) => clock.now().toISOString().replace(/[:.]/g, "-").slice(0, 19);

function topicChecks(packs: PackSource[], topic: string) {
  return packs.flatMap((p) => p.pack.checks.filter((c) => c.topic === topic).map((c) => ({ pack: p, check: c })));
}

function knownTopics(packs: PackSource[]): string[] {
  return [...new Set(packs.flatMap((p) => Object.keys(p.pack.topics)))].sort();
}

// ---------------------------------------------------------------------------------------------------------- judge

interface JudgedLine {
  checkId: string;
  status: CheckResult["status"];
  reason: string;
  evidence: Record<string, unknown>;
}

export async function judgeCmd(path: string, flags: LocalFlags, o: LocalOverrides = {}): Promise<number> {
  const s = await setup(path, flags, o);
  const outDir = flags.out ?? join(s.home, "runs", slug(s.repo), `${stamp(s.clock)}-judge-${s.repo.head.slice(0, 7)}`);
  mkdirSync(outDir, { recursive: true });
  const judged = new Set(
    s.packs.flatMap((p) =>
      p.pack.checks
        .filter((c) => c.type === "agent-judgment" && (!flags.practice || c.topic === flags.practice))
        .map((c) => c.id),
    ),
  );
  if (flags.practice && !knownTopics(s.packs).includes(flags.practice)) {
    s.out(`unknown practice "${flags.practice}": one of ${knownTopics(s.packs).join(", ")}`);
    return 2;
  }
  if (judged.size === 0) {
    s.out(
      flags.practice
        ? `practice ${flags.practice} has no judged check`
        : "the rule packs have no judged check (agent-judgment)",
    );
    return 0;
  }
  const harness = await harnessFor(s, flags, o, flags.keep ? outDir : undefined);
  const runner = worktreeRunner({ run: s.run, repoRoot: s.repo.root, packs: s.packs, shell: Boolean(flags.shell) });
  const local = client(s, harness, runner, flags, o);
  const rt = createRuntime({
    configPath: flags.config,
    cwd: o.cwd ?? process.cwd(),
    env: s.env,
    ...(s.dbPath ? { dbPath: s.dbPath } : {}),
    verbose: flags.verbose,
    overrides: {
      agentRunClient: local,
      sleep: (ms) => local.wait(ms),
      clock: s.clock,
      log: s.log,
      out: s.out,
      localGit: s.localGit,
    },
  });
  const progress = runProgress(o.stderr ?? process.stderr);
  const unsubscribe = local.onChange((runs) => progress.update(runs));
  let interrupted = false;
  const release = onInterrupt(o, () => {
    interrupted = true;
    progress.stop();
    s.out("cancelling: stopping the runs and removing their worktrees and containers");
    void local.cancelAll();
  });
  try {
    filterJudge(rt, (checkId) => judged.has(checkId));
    s.out(
      `judging ${s.repo.root} at ${s.repo.head.slice(0, 7)}${s.repo.branch ? ` (${s.repo.branch})` : ""} (runner ${s.runner})`,
    );
    if (s.repo.dirty) s.out("note: uncommitted changes are not judged: the judge grades the last commit");
    const r = await assessPath(rt, s.repo.root, { force: true, rejudge: flags.rejudge });
    progress.stop();
    const [row] = await rt.store.read.inventory({ connectionId: r.connectionId });
    const results: JudgedLine[] = (row?.assessment?.results ?? [])
      .filter((x) => judged.has(x.checkId))
      .map((x) => ({
        checkId: x.checkId,
        status: x.status,
        reason: x.reason,
        evidence: (x.evidence ?? {}) as Record<string, unknown>,
      }));
    const runs = local.runs();
    writeFileSync(
      join(outDir, "judgments.json"),
      JSON.stringify(
        {
          repo: { path: s.repo.root, url: s.repo.url, branch: s.repo.branch, commit: s.repo.head },
          runner: s.runner,
          assessment: row?.assessment ?? null,
          judged: results,
        },
        null,
        2,
      ),
    );
    writeFileSync(join(outDir, "runs.json"), JSON.stringify(runs, null, 2));
    writeFileSync(join(outDir, "judge.md"), judgeMarkdown(s.repo, results, runs));
    // One report: the deterministic and the judged checks, the score and the level, as `footing report` shows it.
    if (row) {
      s.out("");
      s.out(reportDetail(row));
    }
    s.out("");
    for (const line of judgeSummary(results)) s.out(line);
    s.out("");
    s.out(
      `runs: ${runs.length}${
        runs.length
          ? ` (${runs.map(runLine).join("; ")})`
          : results.every((x) => x.status === "not_applicable")
            ? " (no judged check applies yet)"
            : " (all from the cache: --rejudge to judge again)"
      }`,
    );
    s.out(`saved: ${outDir}; the store: footing report${s.dbPath ? ` --db ${s.dbPath}` : ""}`);
    if (interrupted) {
      s.out("cancelled: every run stopped; the checks it did not grade stay unknown");
      return 130;
    }
    const failed = results.some((x) => x.status === "unknown" && x.reason !== "judge_not_run");
    return failed || r.code !== 0 ? 1 : 0;
  } finally {
    release();
    unsubscribe();
    progress.stop();
    await local.cancelAll();
    rt.store.close();
  }
}

/** Judge only some checks (`--practice`): the others stay `unknown` (`judge_not_run`) and are not shown. */
function filterJudge(rt: Runtime, keep: (checkId: string) => boolean): void {
  const base = rt.judge.bind(rt);
  rt.judge = async () => {
    const svc = await base();
    return {
      judge: (input, opts) => svc.judge({ ...input, checks: input.checks.filter((c) => keep(c.checkId)) }, opts),
    };
  };
}

const runLine = (r: AgentRun) =>
  `${r.id} ${r.status}${r.model ? ` ${r.model}` : ""}${r.error ? `: ${r.error.code} ${r.error.message}` : ""}`;

function judgeSummary(results: JudgedLine[]): string[] {
  if (results.length === 0) return ["no judged check applies to this repository"];
  const lines: string[] = [];
  for (const x of results) {
    const e = x.evidence;
    if (typeof e.score === "number") {
      lines.push(`${x.status.padEnd(7)} ${x.checkId}  score ${e.score}${e.cached ? " (cached)" : ""}`);
      if (typeof e.summary === "string") lines.push(`        ${e.summary}`);
      for (const sug of (e.suggestions as string[] | undefined) ?? []) lines.push(`        - ${sug}`);
    } else {
      const hint = x.reason === "no_files_to_judge" ? " (nothing to grade yet)" : "";
      lines.push(`${x.status.padEnd(7)} ${x.checkId}  ${x.reason}${hint}`);
    }
  }
  return lines;
}

function judgeMarkdown(repo: LocalRepo, results: JudgedLine[], runs: AgentRun[]): string {
  const lines = [
    `# Judge: ${basename(repo.root)} at ${repo.head.slice(0, 7)}`,
    "",
    `Repository: ${repo.url}${repo.branch ? ` (branch ${repo.branch})` : ""}`,
    "",
  ];
  for (const x of results) {
    const e = x.evidence;
    lines.push(`## ${x.checkId}: ${x.status}${typeof e.score === "number" ? ` (score ${e.score})` : ""}`, "");
    if (typeof e.summary === "string") lines.push(e.summary, "");
    const criteria = (e.criteria as { id: string; score: number; rationale: string }[] | undefined) ?? [];
    if (criteria.length > 0) {
      lines.push("| Criterion | Score | Rationale |", "| --- | --- | --- |");
      for (const c of criteria)
        lines.push(`| ${c.id} | ${c.score} | ${c.rationale.replaceAll("|", "\\|").replaceAll("\n", " ")} |`);
      lines.push("");
    }
    const sugs = (e.suggestions as string[] | undefined) ?? [];
    if (sugs.length > 0) lines.push("Suggestions:", "", ...sugs.map((x2) => `- ${x2}`), "");
    if (typeof e.score !== "number") lines.push(`Reason: ${x.reason}`, "");
  }
  if (runs.length > 0) lines.push("## Runs", "", ...runs.map((r) => `- ${runLine(r)}`), "");
  return lines.join("\n");
}

// -------------------------------------------------------------------------------------------------------- propose

export interface Proposal {
  branch: string;
  base: string;
  title: string;
  explanation: string;
  files: { path: string; reason: string }[];
  stillToDo: string[];
}

export async function proposeCmd(path: string, flags: LocalFlags, o: LocalOverrides = {}): Promise<number> {
  const s = await setup(path, flags, o);
  const topic = flags.practice;
  if (!topic) {
    s.out(`propose needs --practice <topic>: one of ${knownTopics(s.packs).join(", ")}`);
    return 2;
  }
  const checks = topicChecks(s.packs, topic);
  const source = s.packs.find((p) => p.pack.topics[topic]);
  const topicDef = source?.pack.topics[topic];
  if (!source || !topicDef) {
    s.out(`unknown practice "${topic}": one of ${knownTopics(s.packs).join(", ")}`);
    return 2;
  }
  try {
    allowedPaths(topicDef, new Map()); // a topic with no proposalPaths: refused before any git process
  } catch (err) {
    s.out(`no proposal: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  const notesProblem = checkNotes(topicDef, flags.notes);
  if (notesProblem) {
    s.out(notesProblem);
    return 2;
  }
  const patchFile = flags.patch ? resolve(flags.patch) : undefined;
  if (patchFile && existsSync(patchFile)) {
    s.out(`--patch ${flags.patch}: the file exists; Footing does not overwrite it`);
    return 2;
  }
  if (flags.pr && !flags.push) flags.push = true;
  // HEAD's tree, while the deterministic assessment runs (no judge run): the input carries the topic's checks as
  // they stand.
  const tree = headTree(s.run, s.repo.root, s.repo.head).then(
    (entries) => ({ entries }),
    (error: unknown) => ({ error }),
  );
  const rt = createRuntime({
    configPath: flags.config,
    cwd: o.cwd ?? process.cwd(),
    env: s.env,
    ...(s.dbPath ? { dbPath: s.dbPath } : {}),
    verbose: flags.verbose,
    overrides: { agentRunClient: null, clock: s.clock, log: s.log, out: () => {}, localGit: s.localGit },
  });
  let inputChecks: { checkId: string; status: string; message?: string }[] = [];
  let suggestions: string[] = [];
  try {
    const r = await assessPath(rt, s.repo.root, { force: true });
    const [row] = await rt.store.read.inventory({ connectionId: r.connectionId });
    const ids = new Set(checks.map((c) => c.check.id));
    const results = (row?.assessment?.results ?? []).filter((x) => ids.has(x.checkId));
    inputChecks = results.map((x) => ({ checkId: x.checkId, status: x.status, message: x.reason.slice(0, 2000) }));
    suggestions = results
      .flatMap((x) => ((x.evidence as { suggestions?: string[] } | null)?.suggestions ?? []) as string[])
      .slice(0, 20);
  } finally {
    rt.store.close();
  }
  const head = await tree;
  let allowed: string[];
  try {
    if ("error" in head) throw head.error;
    allowed = allowedPaths(topicDef, head.entries);
  } catch (err) {
    s.out(`no proposal: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  const atHead = head.entries;
  const open = inputChecks.filter((c) => c.status !== "pass" && c.status !== "not_applicable");
  if (inputChecks.length > 0 && open.length === 0 && !flags.force) {
    s.out(
      `${topic}: every check passes already (${inputChecks.map((c) => c.checkId).join(", ")}); --force to propose anyway`,
    );
    return 0;
  }
  if (s.repo.dirty) s.out("note: uncommitted changes are not part of the proposal: it starts from the last commit");
  const suffix = (o.newSuffix ?? (() => crypto.randomUUID().slice(0, 6)))();
  const branch = `footing/${topic}-${suffix}`;
  mkdirSync(join(s.home, "work"), { recursive: true });
  const work = mkdtempSync(join(s.home, "work", "propose-"));
  const repoDir = join(work, "repo");
  await git(s.run, s.repo.root, ["worktree", "add", "-b", branch, repoDir, s.repo.head]);
  let keepBranch = false;
  let removing: Promise<unknown> | undefined;
  const removeWorktree = () =>
    (removing ??= git(s.run, s.repo.root, ["worktree", "remove", "--force", repoDir]).catch(() => undefined));
  const outDir = flags.out ?? join(s.home, "runs", slug(s.repo), `${stamp(s.clock)}-propose-${topic}`);
  mkdirSync(outDir, { recursive: true });
  const readOnly = s.runner === "docker";
  let local: LocalAgentRunClient | undefined;
  const release = onInterrupt(o, () => {
    s.out("cancelling: stopping the run and removing its worktree and container");
    void local?.cancelAll();
  });
  try {
    const harness = await harnessFor(s, flags, o, flags.keep ? outDir : undefined);
    // The folders of the allowed files exist (Copilot's create tool does not make a folder).
    if (!readOnly) for (const p of allowed) mkdirSync(dirname(join(repoDir, p)), { recursive: true });
    const runner = worktreeRunner({
      run: s.run,
      repoRoot: s.repo.root,
      packs: s.packs,
      shell: Boolean(flags.shell),
      existing: work,
      readOnly,
      allowedPaths: allowed,
    });
    local = client(s, harness, runner, flags, o);
    const pack = source.pack.manifest.metadata;
    const input = {
      rulePackId: `${pack.id}@${pack.version}`,
      topic,
      repoUrl: s.repo.url,
      ref: s.repo.head,
      ...(s.repo.branch ? { branch: s.repo.branch } : {}),
      ...(inputChecks.length ? { checks: inputChecks.slice(0, 30) } : {}),
      ...(suggestions.length ? { suggestions } : {}),
      ...(flags.notes ? { notes: flags.notes.slice(0, 2000) } : {}),
    };
    s.out(
      `proposing ${topic} for ${s.repo.root} from ${s.repo.head.slice(0, 7)} on ${branch} (runner ${s.runner}; files: ${allowed.join(", ")})`,
    );
    const { run: submitted } = await local.submit(
      {
        agent: "footing",
        persona: "author",
        identity: { mode: "service" },
        input,
        metadata: { purpose: "propose", topic, pack: input.rulePackId },
      },
      { idempotencyKey: `propose-${suffix}` },
    );
    let run = submitted;
    while (!isTerminal(run.status)) {
      await local.wait(60_000);
      run = (await local.get(run.id)).run;
    }
    writeFileSync(join(outDir, "run.json"), JSON.stringify(run, null, 2));
    const out = run.outputs as Partial<Omit<Proposal, "files">> & {
      files?: { path: string; reason: string; content?: string }[];
    };
    if (run.status !== "succeeded") {
      s.out(
        `the agent did not finish (${run.status}${run.error ? `: ${run.error.code} ${run.error.message}` : ""}): no commit`,
      );
      return run.status === "cancelled" ? 130 : 1;
    }
    const files = (out.files ?? []).map((f) => ({ ...f, path: normalizePath(f.path) }));
    const allowedSet = new Set(allowed);
    // A file's `content`, when given, is its new text (the docker runner's copy is read-only, and an agent that
    // could not write a file may give it too): Footing writes the allowed ones.
    for (const f of files) {
      if (typeof f.content !== "string" || !allowedSet.has(f.path)) continue;
      mkdirSync(dirname(join(repoDir, f.path)), { recursive: true });
      writeFileSync(join(repoDir, f.path), f.content);
    }
    const proposal: Proposal = {
      branch,
      base: s.repo.head,
      title: out.title ?? `Adopt ${topic}`,
      explanation: out.explanation ?? "",
      files: files.map(({ path, reason }) => ({ path, reason })),
      stillToDo: out.stillToDo ?? [],
    };
    // Committed: the files the agent changed AND listed AND the topic's proposalPaths allow; nothing else.
    await git(s.run, repoDir, ["add", "-A"]);
    const modes = await stagedModes(s.run, repoDir);
    const touched = [...modes.keys()];
    if (!touched.length) {
      s.out(`no change${files.length ? ` (the agent listed ${files.map((f) => f.path).join(", ")})` : ""}`);
      if (proposal.explanation) s.out(proposal.explanation);
      return 0;
    }
    const listed = new Set(proposal.files.map((f) => f.path));
    const keep = touched.filter((p) => listed.has(p) && allowedSet.has(p));
    const leftOut = touched.filter((p) => !keep.includes(p));
    for (const p of leftOut) {
      s.out(`left out: ${p} (${allowedSet.has(p) ? "changed, but not in the agent's files" : "not in proposalPaths"})`);
    }
    if (!keep.length) {
      s.out(
        `no commit: none of the changed files is both listed by the agent and in proposalPaths (${allowed.join(", ")})`,
      );
      return 1;
    }
    const { problems, stat } = await checkStaged(s, repoDir, keep, modes, atHead, topic, flags.notes ?? "");
    if (problems.length) {
      for (const p of problems) s.out(`rejected: ${p}`);
      s.out("no commit: the proposal failed its checks");
      return 1;
    }
    proposal.files = proposal.files.filter((f) => keep.includes(f.path));
    const message = [
      proposal.title,
      "",
      proposal.explanation,
      ...(proposal.stillToDo.length ? ["", "Still to do:", ...proposal.stillToDo.map((t) => `- ${t}`)] : []),
      "",
      `Generated-by: footing-proposer (footing/author, ${input.rulePackId}, ${run.model ?? "github-copilot"})`,
    ].join("\n");
    writeFileSync(join(work, "COMMIT_MSG"), message);
    // Only the kept files (`--only`, git's default with paths): the left-out ones stay staged in the worktree.
    await git(s.run, repoDir, ["commit", "-q", "-F", join(work, "COMMIT_MSG"), "--", ...keep]);
    keepBranch = true;
    // The patch and the worktree's removal at once: the patch is made from the branch, not the worktree.
    const [formatted] = await Promise.all([
      patchFile ? s.run(["git", "format-patch", "-1", "--stdout", branch], { cwd: s.repo.root }) : undefined,
      removeWorktree(),
    ]);
    writeFileSync(join(outDir, "proposal.json"), JSON.stringify(proposal, null, 2));
    writeFileSync(join(outDir, "proposal.md"), proposalMarkdown(proposal, stat));
    s.out("");
    s.out(`branch: ${branch}`);
    s.out(`title:  ${proposal.title}`);
    s.out(stat);
    for (const f of proposal.files) s.out(`  ${f.path}: ${f.reason}`);
    for (const t of proposal.stillToDo) s.out(`still to do: ${t}`);
    if (patchFile && formatted) {
      const r = formatted;
      if (r.code !== 0) throw new Error(`git format-patch: ${r.stderr.trim()}`);
      writeFileSync(patchFile, r.stdout, { flag: "wx" });
      s.out(`patch: ${patchFile} (git am < it, or git apply)`);
    }
    s.out(`saved: ${outDir}`);
    if (flags.push) {
      if (!s.repo.remote) {
        s.out("--push: the repository has no remote origin; the branch stays local");
        return 1;
      }
      await git(s.run, s.repo.root, ["push", "-u", "origin", branch]);
      s.out(`pushed ${branch} to origin`);
      if (flags.pr) return await openPr(s, proposal, outDir);
    } else {
      s.out(`review: git diff ${s.repo.head.slice(0, 7)}..${branch}   then: git push -u origin ${branch}`);
    }
    return 0;
  } finally {
    release();
    await local?.cancelAll();
    // The worktree and, with no commit, its branch, at once: `update-ref -d` (unlike `branch -D`) does not wait for
    // the worktree that has the branch checked out to be gone.
    await Promise.all([
      removeWorktree(),
      keepBranch
        ? undefined
        : git(s.run, s.repo.root, ["update-ref", "-d", `refs/heads/${branch}`]).catch(() => undefined),
    ]);
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * The staged changes against HEAD, each with its new mode ("000000": deleted), from one `git diff --cached --raw`
 * (paths as they are, `-z`).
 */
export async function stagedModes(run: Exec, repoDir: string): Promise<Map<string, string>> {
  const raw = await git(run, repoDir, ["diff", "--cached", "--raw", "--no-renames", "-z"]);
  const modes = new Map<string, string>();
  const parts = raw.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i] ?? "";
    const path = parts[i + 1] ?? "";
    if (!meta.startsWith(":") || !path) continue;
    modes.set(path, meta.slice(1).split(" ")[1] ?? "");
  }
  return modes;
}

/**
 * The checks of the staged proposal before its commit: regular files only (no link, no deletion), text that is
 * bounded UTF-8 with a final new line, CODEOWNERS owners from `--notes` or HEAD, and the diff applies to HEAD
 * (`git apply --check` against an index of HEAD). With no problem, also the change's `git diff --stat` (the
 * commit's, made at the same time as the check's diff).
 */
async function checkStaged(
  s: Setup,
  repoDir: string,
  paths: string[],
  modes: Map<string, string>,
  atHead: Map<string, unknown>,
  topic: string,
  notes: string,
): Promise<{ problems: string[]; stat: string }> {
  const problems: string[] = [];
  for (const p of paths) {
    const mode = modes.get(p);
    if (!mode || mode === "000000") {
      problems.push(`${p}: deleted (a proposal creates or replaces files, it does not delete them)`);
      continue;
    }
    if (mode !== "100644" && mode !== "100755") {
      problems.push(`${p}: not a regular file (mode ${mode})`);
      continue;
    }
    const bytes = new Uint8Array(readFileSync(join(repoDir, p)));
    const bad = checkText(p, bytes) ?? checkSecrets(p, new TextDecoder().decode(bytes));
    if (bad) problems.push(bad);
    else if (topic === "codeowners") {
      // The owners at HEAD may stay; a file new in this change has none.
      const before = atHead.has(p) ? await s.run(["git", "show", `${s.repo.head}:${p}`], { cwd: repoDir }) : null;
      const owners = checkCodeowners(new TextDecoder().decode(bytes), before?.code === 0 ? before.stdout : "", notes);
      if (owners) problems.push(owners);
    }
  }
  if (problems.length) return { problems, stat: "" };
  const scratch = mkdtempSync(join(s.home, "work", "check-"));
  try {
    // The diff, its stat and the index of HEAD at once: none writes the worktree's index.
    const env = { ...process.env, GIT_INDEX_FILE: join(scratch, "index") };
    const [diff, stat, read] = await Promise.all([
      s.run(["git", "diff", "--cached", "--binary", "--no-renames", s.repo.head, "--", ...paths], { cwd: repoDir }),
      s.run(["git", "diff", "--cached", "--stat", "--no-renames", s.repo.head, "--", ...paths], { cwd: repoDir }),
      s.run(["git", "read-tree", s.repo.head], { cwd: repoDir, env }),
    ]);
    if (diff.code !== 0) return { problems: [`git diff: ${diff.stderr.trim()}`], stat: "" };
    const patch = join(scratch, "proposal.patch");
    writeFileSync(patch, diff.stdout);
    const apply =
      read.code === 0 ? await s.run(["git", "apply", "--check", "--cached", patch], { cwd: repoDir, env }) : read;
    if (apply.code !== 0)
      problems.push(`the diff does not apply to ${s.repo.head.slice(0, 7)}: ${apply.stderr.trim()}`);
    return { problems, stat: stat.code === 0 ? stat.stdout.trim() : "" };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function openPr(s: Setup, p: Proposal, outDir: string): Promise<number> {
  if (!/github\.com\//.test(s.repo.url)) {
    s.out("--pr: only GitHub repositories (gh); for Azure DevOps: az repos pr create --source-branch <branch> --draft");
    return 1;
  }
  const body = join(outDir, "pr-body.md");
  writeFileSync(
    body,
    [
      p.explanation,
      ...(p.stillToDo.length ? ["", "### Still yours to do", "", ...p.stillToDo.map((t) => `- [ ] ${t}`)] : []),
    ].join("\n"),
  );
  const r = await s.run(
    ["gh", "pr", "create", "--draft", "--head", p.branch, "--title", p.title, "--body-file", body],
    {
      cwd: s.repo.root,
    },
  );
  if (r.code !== 0) {
    s.out(`gh pr create failed: ${r.stderr.trim()}`);
    return 1;
  }
  s.out(`pull request: ${r.stdout.trim()}`);
  return 0;
}

function proposalMarkdown(p: Proposal, stat: string): string {
  return [
    `# ${p.title}`,
    "",
    `Branch \`${p.branch}\` from \`${p.base.slice(0, 7)}\``,
    "",
    p.explanation,
    "",
    "## Files",
    "",
    ...p.files.map((f) => `- \`${f.path}\`: ${f.reason}`),
    "",
    ...(p.stillToDo.length ? ["## Still to do", "", ...p.stillToDo.map((t) => `- [ ] ${t}`), ""] : []),
    "```",
    stat,
    "```",
    "",
  ].join("\n");
}

// --------------------------------------------------------------------------------------------- doctor and login

export async function doctorCmd(flags: LocalFlags, o: LocalOverrides = {}): Promise<number> {
  const run = o.exec ?? defaultExec;
  const out = o.out ?? ((line: string) => process.stdout.write(`${line}\n`));
  let bad = 0;
  const line = (ok: boolean | null, what: string, detail: string) => {
    if (ok === false) bad++;
    out(`${ok === null ? "info" : ok ? "ok  " : "FAIL"}  ${what.padEnd(14)} ${detail}`);
  };
  const g = await run(["git", "--version"]);
  line(g.code === 0, "git", g.code === 0 ? g.stdout.trim() : "not found: install git 2.30+");
  const gh = await run(["gh", "auth", "status", "--active"]);
  const ghLogin = `${gh.stdout}\n${gh.stderr}`.match(/account (\S+)/)?.[1];
  line(
    gh.code === 0 ? true : null,
    "gh",
    gh.code === 0
      ? `signed in${ghLogin ? ` as ${ghLogin}` : ""} (used for --push/--pr, and by Copilot when it has no login of its own)`
      : "not signed in or not installed (optional: --pr, and a Copilot login through gh)",
  );
  const loc = await findCopilot(run, flags.copilot ? { flag: flags.copilot } : {});
  if (!loc) line(false, "copilot", `not found: ${COPILOT_INSTALL_HINT}`);
  else {
    const v = await copilotVersion(run, loc);
    line(
      v !== null,
      "copilot",
      v ? `${v} (${loc.command.join(" ")}, from ${loc.source})` : `${loc.command.join(" ")} does not run`,
    );
    if (v && flags.live) {
      const r = await run(
        [
          ...loc.command,
          "-p",
          "Answer with the single word OK.",
          "--no-custom-instructions",
          "--disable-builtin-mcps",
          "--no-ask-user",
          "-s",
          ...(flags.model ? ["--model", flags.model] : []),
        ],
        {
          cwd: o.home ?? footingHome(),
        },
      );
      line(
        r.code === 0,
        "copilot login",
        r.code === 0
          ? `a test prompt answered: ${r.stdout.trim().slice(0, 40)}`
          : `the test prompt failed: ${r.stderr.trim().split("\n").slice(-1)[0] ?? ""}: run \`footing login\``,
      );
    } else if (v) line(null, "copilot login", "not tested (--live sends one test prompt, one premium request)");
  }
  const docker = await doctorDocker(o, line);
  const env = o.env ?? process.env;
  const chosen = (() => {
    try {
      return runnerName(flags.runner, env);
    } catch {
      return "worktree";
    }
  })();
  const ready = chosen === "docker" ? docker : bad === 0;
  out(
    ready
      ? `ready (runner ${chosen}): footing judge <path>, footing propose <path> --practice <topic>${
          chosen === "worktree" && docker
            ? "\n  tip: --runner docker runs Copilot in a hardened container instead of on this computer"
            : ""
        }`
      : `${bad} problem(s) for runner ${chosen}`,
  );
  return ready ? 0 : 1;
}

/** The docker runner: the engine answers, the image, the credentials. True when it is ready. */
async function doctorDocker(
  o: LocalOverrides,
  line: (ok: boolean | null, what: string, detail: string) => void,
): Promise<boolean> {
  const docker = o.docker ?? dockerCli();
  const env = o.env ?? process.env;
  const v = await docker(["version", "--format", "{{.Server.Version}} {{.Server.Os}}/{{.Server.Arch}}"], {
    timeoutMs: 30_000,
  });
  if (v.code !== 0 || v.killed) {
    line(
      null,
      "docker",
      v.code === 127
        ? "not found (optional: --runner docker)"
        : v.killed
          ? "the engine did not answer in 30 s (optional: --runner docker)"
          : `the engine does not run (optional: --runner docker): ${v.stderr.trim().split("\n").slice(-1)[0] ?? ""}`,
    );
    return false;
  }
  const engine = v.stdout.trim();
  line(true, "docker", `engine ${engine}${engine.includes("linux") ? "" : " (the runner needs Linux containers)"}`);
  const image = imageTag();
  const have = await docker(["image", "inspect", "--format", "{{.Id}}", image], { timeoutMs: 30_000 });
  line(
    null,
    "docker image",
    have.code === 0 ? `${image} (Copilot CLI ${COPILOT_VERSION})` : `${image} not built yet: the first run builds it`,
  );
  const token = Boolean(env[TOKEN_ENV]);
  const vol = token ? null : await docker(["volume", "inspect", AUTH_VOLUME], { timeoutMs: 30_000 });
  const authed = token || vol?.code === 0;
  line(
    authed ? true : null,
    "docker login",
    token
      ? `${TOKEN_ENV} is set (passed to the container by name)`
      : authed
        ? `the volume ${AUTH_VOLUME} (from footing login --runner docker)`
        : `none: ${AUTH_HELP}`,
  );
  return engine.includes("linux") && authed;
}

export async function loginCmd(flags: LocalFlags, o: LocalOverrides = {}): Promise<number> {
  const run = o.exec ?? defaultExec;
  const out = o.out ?? ((line: string) => process.stdout.write(`${line}\n`));
  if (runnerName(flags.runner, o.env ?? process.env) === "docker") {
    const docker = o.docker ?? dockerCli();
    await ensureImage(docker, { log: out });
    out(
      `signing in to GitHub Copilot for the docker runner (a device code; the login is kept in the Docker volume ${AUTH_VOLUME} only)`,
    );
    const code = await dockerLogin(docker, flags.host ? { host: flags.host } : {});
    if (code !== 0) out(`the login did not finish (exit ${code})`);
    return code === 0 ? 0 : 1;
  }
  const loc = await findCopilot(run, flags.copilot ? { flag: flags.copilot } : {});
  if (!loc) {
    out(`the GitHub Copilot CLI was not found: ${COPILOT_INSTALL_HINT}`);
    return 1;
  }
  out("signing in to GitHub Copilot (the Copilot CLI's own login; a GitHub CLI login also works)");
  const r = await run([...loc.command, "login"], { inherit: true });
  return r.code === 0 ? 0 : 1;
}

/** `footing __run-tools <state dir>`: the output tools of a local run, as the harness's MCP server. */
export async function runToolsCmd(stateDir: string | undefined): Promise<number> {
  if (!stateDir) {
    process.stderr.write("usage: footing __run-tools <state dir>\n");
    return 2;
  }
  await serveRunTools(stateDir);
  return 0;
}
