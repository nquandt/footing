import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  type AgentRun,
  type AgentRunClient,
  AgentRunError,
  type AgentSummary,
  checkIdempotencyKey,
  parseRunRequest,
  type RunAnswer,
  type RunPersona,
  validateJson,
} from "@footing/agent-run-contract";
import type { Clock, Logger } from "@footing/ports";
import type { AgentHarness, HarnessUsage } from "./harness.ts";
import { buildRunInstructions, hintPrompt, runPrompt } from "./instructions.ts";
import { type OutputRecord, outputFields, outputState } from "./outputs.ts";
import type { LocalAgent, LocalPersona } from "./registry.ts";
import { readOutputs, writeRunState } from "./run-tools.ts";

// The Agent Run API, hosted in the Footing process (docs/specs/local-runs.md): the same typed runs as Agent Plane
// (agent, persona, typed input checked against the persona's input schema, outputs through `set_<field>` tools,
// partial outputs, hints) with the agent on the developer's computer. A runner stages the workspace (a git worktree);
// a harness runs the agent (the GitHub Copilot CLI). Runs live in memory for the life of the process.

export interface StagedWorkspace {
  /** The agent's working directory. */
  cwd: string;
  /** Where the host put what (the repository, the rule pack), for the instructions' "This run is local" part. */
  notes: string;
  /** Beyond reading: may the agent write files, run any shell command. */
  permissions: { write: boolean; shell: boolean };
  /** Called when the run ends, whatever the end. */
  cleanup?: () => Promise<void>;
}

export interface StageContext {
  run: AgentRun;
  agent: LocalAgent;
  persona: LocalPersona;
  /** An empty directory for this run's workspace. */
  dir: string;
}

/** Prepares the workspace of a run (`worktree`: a git worktree of the local repository). */
export interface WorkspaceRunner {
  name: string;
  stage(ctx: StageContext): Promise<StagedWorkspace>;
}

export interface LocalAgentRunClientOptions {
  agents: LocalAgent[];
  harness: AgentHarness;
  runner: WorkspaceRunner;
  /** Run directories go here (`<workRoot>/<run id>/{work,state}`). */
  workRoot: string;
  runTools: (stateDir: string) => { command: string; args: string[] };
  clock: Clock;
  log: Logger;
  /** A Copilot model for every run (`--model`); absent: the harness's default. */
  model?: string;
  /** Keep the run directories after the end (debugging). */
  keep?: boolean;
  /**
   * Runs that stage and run at once (default 3): each is a git worktree and a Copilot process or container. More wait
   * as `queued` for a slot; a run cancelled while it waits never starts.
   */
  maxConcurrent?: number;
  newRunId?: () => string;
  newSessionId?: () => string;
}

export interface LocalAgentRunClient extends AgentRunClient {
  /** Resolves when any run changes, or after `ms`: the judge's wait between polls. */
  wait(ms: number): Promise<void>;
  /** Every run of this process, newest last. */
  runs(): AgentRun[];
  /** The turns' usage of a run, as the harness reported it. */
  usage(runId: string): HarnessUsage[];
  /** Calls `fn` after every change of any run (progress). Returns the unsubscribe. */
  onChange(fn: (runs: AgentRun[]) => void): () => void;
  /** Cancels every run not yet terminal and resolves when all of them are terminal (their workspaces cleaned up). */
  cancelAll(): Promise<void>;
}

const RETENTION_MS = 7 * 24 * 3600_000;

export function localAgentRunClient(opts: LocalAgentRunClientOptions): LocalAgentRunClient {
  const runs = new Map<string, AgentRun>();
  const usage = new Map<string, HarnessUsage[]>();
  const aborts = new Map<string, AbortController>();
  const byKey = new Map<string, { body: string; runId: string }>();
  let waiters: Array<() => void> = [];
  const listeners = new Set<(runs: AgentRun[]) => void>();
  const done = new Map<string, Promise<void>>();
  const slot = semaphore(Math.max(1, opts.maxConcurrent ?? 3));
  let version = 0;
  let seen = -1;
  const newRunId = opts.newRunId ?? (() => `run_local_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`);
  const newSessionId = opts.newSessionId ?? (() => crypto.randomUUID());
  const now = () => opts.clock.now().toISOString();

  const changed = () => {
    version++;
    const w = waiters;
    waiters = [];
    for (const f of w) f();
    if (listeners.size > 0) {
      const all = [...runs.values()];
      for (const f of listeners) f(all);
    }
  };
  const update = (id: string, patch: Partial<AgentRun>) => {
    const run = runs.get(id);
    if (!run) return;
    runs.set(id, { ...run, ...patch, updatedAt: now() });
    changed();
  };

  function find(agentId: string, personaId?: string): { agent: LocalAgent; persona: LocalPersona } {
    const agent = opts.agents.find((a) => a.id === agentId);
    if (!agent) throw new AgentRunError("unknown_agent", `no agent "${agentId}" in the local registry`);
    const persona = personaId ? agent.personas.find((p) => p.id === personaId) : agent.personas[0];
    if (!persona) throw new AgentRunError("invalid_request", `agent "${agentId}" has no run persona "${personaId}"`);
    return { agent, persona };
  }

  function outputsOf(persona: LocalPersona, record: OutputRecord) {
    // The setters checked each field; check again (a file can be edited by hand).
    const fields = outputFields(persona.outputSchema);
    const valid: Record<string, unknown> = {};
    const invalid = { ...record.invalid };
    for (const [name, value] of Object.entries(record.outputs)) {
      const field = fields.find((f) => f.name === name);
      if (!field) continue;
      const problems = validateJson(field.schema, value, `/${name}`);
      if (problems.length === 0) valid[name] = value;
      else invalid[name] = problems;
    }
    return outputState(persona.outputSchema, { outputs: valid, invalid });
  }

  async function execute(runId: string, agent: LocalAgent, persona: LocalPersona, abort: AbortController) {
    const base = join(opts.workRoot, runId);
    const dir = join(base, "work");
    const stateDir = join(base, "state");
    mkdirSync(dir, { recursive: true });
    writeRunState(stateDir, persona.outputSchema);
    let staged: StagedWorkspace | null = null;
    const finish = (patch: Partial<AgentRun>) => {
      const at = now();
      update(runId, { finishedAt: at, expiresAt: new Date(Date.parse(at) + RETENTION_MS).toISOString(), ...patch });
    };
    const read = () => outputsOf(persona, readOutputs(stateDir));
    const record = (s: ReturnType<typeof read>) => ({
      outputs: s.outputs,
      missing: s.missing,
      invalid: Object.entries(s.invalid).map(([field, problems]) => ({ field, problems })),
    });
    let terminal: Partial<AgentRun> = {
      status: "failed",
      error: { code: "internal", message: "the run ended without a result", retryable: false },
    };
    let sessionId: string | null = null;
    try {
      const run = runs.get(runId) as AgentRun;
      if (abort.signal.aborted) throw new Cancelled();
      staged = await opts.runner.stage({ run, agent, persona, dir });
      update(runId, { status: "running", startedAt: now() });
      const instructions = buildRunInstructions(agent, persona, staged.notes, {
        shell: persona.tools.shell,
        web: false,
      });
      sessionId = newSessionId();
      const deadline = Date.parse(run.deadlineAt);
      const turns = 1 + persona.limits.hints;
      let last = { ok: true, text: "", error: undefined as string | undefined, timedOut: false };
      let state = read();
      for (let turn = 0; turn < turns; turn++) {
        if (abort.signal.aborted) break;
        const left = deadline - opts.clock.now().getTime();
        if (left <= 0) {
          last = { ...last, ok: false, timedOut: true, error: "the run ran out of time" };
          break;
        }
        const prompt = turn === 0 ? `${instructions}\n---\n\n${runPrompt(run.input)}` : hintPrompt(state);
        opts.log.info("local run turn", { run: runId, turn, harness: opts.harness.name });
        const r = await opts.harness.turn({
          sessionId: sessionId as string,
          turn,
          prompt,
          cwd: staged.cwd,
          stateDir,
          runTools: opts.runTools(stateDir),
          ...(opts.model ? { model: opts.model } : {}),
          permissions: staged.permissions,
          timeoutMs: left,
          signal: abort.signal,
        });
        if (r.usage) usage.set(runId, [...(usage.get(runId) ?? []), r.usage]);
        last = { ok: r.ok, text: r.text, error: r.error, timedOut: Boolean(r.timedOut) };
        state = read();
        update(runId, record(state));
        if (!r.ok || state.complete) break;
      }
      const model = [...(usage.get(runId) ?? [])].reverse().find((u) => u.model)?.model;
      const totals = sumUsage(usage.get(runId) ?? []);
      const result = {
        ...(state.complete ? { output: state.outputs } : {}),
        text: last.text,
        artifacts: [],
        usage: { provider: "github-copilot", ...(model ? { model } : {}), ...totals },
      };
      const modelField = model ? { model: `github-copilot/${model}` } : {};
      if (abort.signal.aborted) {
        terminal = {
          status: "cancelled",
          result,
          ...modelField,
          error: { code: "cancelled", message: "cancelled", retryable: false },
        };
      } else if (state.complete) terminal = { status: "succeeded", result, ...modelField, error: null };
      else if (last.timedOut) {
        terminal = {
          status: "timed_out",
          result,
          ...modelField,
          error: { code: "timeout", message: last.error ?? "timeout", retryable: true },
        };
      } else if (!last.ok) {
        terminal = {
          status: "failed",
          result,
          ...modelField,
          error: { code: "provider_error", message: last.error ?? "the agent failed", retryable: true },
        };
      } else {
        const code = state.missing.length > 0 ? "no_output" : "output_invalid";
        terminal = {
          status: "failed",
          result,
          ...modelField,
          error: { code, message: `the outputs are not complete after ${turns} turn(s)`, retryable: true },
        };
      }
    } catch (err) {
      terminal =
        err instanceof Cancelled || abort.signal.aborted
          ? { status: "cancelled", error: { code: "cancelled", message: "cancelled", retryable: false } }
          : {
              status: "failed",
              error: { code: "internal", message: err instanceof Error ? err.message : String(err), retryable: false },
            };
    } finally {
      // The session's resources (a container) and the workspace are released before the run turns terminal: a caller
      // that sees the end may reuse the repository, and a cancelled run leaves no process behind.
      if (sessionId && opts.harness.close) {
        await opts.harness
          .close(sessionId)
          .catch((err) => opts.log.warn("local run close", { run: runId, error: String(err) }));
      }
      await staged?.cleanup?.().catch((err) => opts.log.warn("local run cleanup", { run: runId, error: String(err) }));
      if (!opts.keep) rmSync(base, { recursive: true, force: true });
      aborts.delete(runId);
      finish(terminal);
    }
  }

  const answer = (run: AgentRun): RunAnswer => ({ run });
  const summary = (a: LocalAgent): AgentSummary => ({
    id: a.id,
    displayName: a.displayName,
    description: a.description,
    personas: a.personas.map((p, i) => ({
      id: p.id,
      kind: "run" as const,
      description: p.description,
      default: i === 0,
    })),
    features: ["input.schema", "output.schema", "output.partial", "identity.service"],
  });

  return {
    async agents() {
      return opts.agents.filter((a) => a.personas.length > 0).map(summary);
    },
    async persona(agentId, personaId): Promise<RunPersona> {
      const { agent, persona } = find(agentId, personaId);
      return {
        agent: agent.id,
        id: persona.id,
        kind: "run",
        description: persona.description,
        inputSchema: persona.inputSchema,
        outputSchema: persona.outputSchema,
        limits: persona.limits,
        models: [],
      };
    },
    async submit(req, { idempotencyKey }) {
      checkIdempotencyKey(idempotencyKey);
      const parsed = parseRunRequest(req);
      if (parsed.identity?.mode === "on-behalf-of") {
        throw new AgentRunError(
          "unsupported_feature",
          'identity.mode "on-behalf-of": the local host runs as you already',
        );
      }
      const body = JSON.stringify(parsed);
      const seen = byKey.get(idempotencyKey);
      if (seen) {
        if (seen.body !== body) throw new AgentRunError("idempotency_conflict", "another request used this key");
        return answer(runs.get(seen.runId) as AgentRun);
      }
      const { agent, persona } = find(parsed.agent, parsed.persona);
      const errors = validateJson(persona.inputSchema, parsed.input);
      if (errors.length > 0)
        throw new AgentRunError("invalid_input", "the input does not match the schema", 400, errors);
      const timeoutSeconds = Math.min(
        parsed.limits?.timeoutSeconds ?? persona.limits.timeoutSeconds,
        persona.limits.timeoutSeconds,
      );
      const created = opts.clock.now();
      const id = newRunId();
      const run: AgentRun = {
        id,
        agent: agent.id,
        persona: persona.id,
        status: "queued",
        ...(parsed.correlationId ? { correlationId: parsed.correlationId } : {}),
        identity: { mode: "service" },
        metadata: parsed.metadata ?? {},
        input: parsed.input,
        limits: { timeoutSeconds },
        createdAt: created.toISOString(),
        startedAt: null,
        finishedAt: null,
        deadlineAt: new Date(created.getTime() + timeoutSeconds * 1000).toISOString(),
        updatedAt: created.toISOString(),
        expiresAt: null,
        resumes: 0,
        outputs: {},
        missing: outputFields(persona.outputSchema)
          .filter((f) => f.required)
          .map((f) => f.name),
        invalid: [],
        result: null,
        error: null,
      };
      runs.set(id, run);
      byKey.set(idempotencyKey, { body, runId: id });
      const abort = new AbortController();
      aborts.set(id, abort);
      done.set(
        id,
        slot(() => execute(id, agent, persona, abort)).catch(() => undefined),
      );
      return answer(run);
    },
    async get(runId) {
      const run = runs.get(runId);
      if (!run) throw new AgentRunError("not_found", `no run ${runId}`);
      seen = version;
      return answer(run);
    },
    async artifact() {
      throw new AgentRunError("not_found", "a local run has no artifacts");
    },
    async cancel(runId) {
      const run = runs.get(runId);
      if (!run) throw new AgentRunError("not_found", `no run ${runId}`);
      aborts.get(runId)?.abort();
      return runs.get(runId) as AgentRun;
    },
    wait(ms) {
      // A change since the last read: no wait.
      if (seen !== version) {
        seen = version;
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        const timer = setTimeout(done, ms);
        function done() {
          clearTimeout(timer);
          resolve();
        }
        waiters.push(done);
      });
    },
    runs: () => [...runs.values()],
    usage: (runId) => usage.get(runId) ?? [],
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async cancelAll() {
      for (const a of aborts.values()) a.abort();
      await Promise.all(done.values());
    },
  };
}

class Cancelled extends Error {}

/** At most `max` calls of `fn` in flight; the others wait in order. */
function semaphore(max: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active < max) active++;
    else await new Promise<void>((ready) => waiting.push(ready));
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

function sumUsage(list: HarnessUsage[]): { inputTokens?: number; outputTokens?: number } {
  const out: { inputTokens?: number; outputTokens?: number } = {};
  for (const u of list) {
    if (u.inputTokens !== undefined) out.inputTokens = (out.inputTokens ?? 0) + u.inputTokens;
    if (u.outputTokens !== undefined) out.outputTokens = (out.outputTokens ?? 0) + u.outputTokens;
  }
  return out;
}
