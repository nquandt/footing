import {
  type AgentRun,
  type AgentRunClient,
  AgentRunRequest,
  ERROR_CODES,
  isAgentRunError,
  isErrorCode,
  issuesOf,
  isTerminal,
  localTimeoutMs,
  STALE_MARGIN_MS,
  waitForRun,
} from "@footing/agent-run-contract";
import type { Judgment } from "@footing/domain";
import type { Clock, JudgmentCacheRepo, Logger, UsageRepo } from "@footing/ports";
import {
  buildJudgeRequest,
  DEFAULT_JUDGE_RUNNER,
  type JudgeCheck,
  type JudgeInput,
  type JudgeRunInput,
  type JudgeRunner,
  judgeDefinition,
  judgeRunInput,
  judgmentContentKey,
  judgmentKey,
  parseJudgment,
  type RulePackSource,
  readOutputs,
} from "./judge.ts";

// Judge runs in a bounded pool (docs/specs/agent-tasks.md#orchestration-in-the-server). One call judges the checks of
// one pack at one commit. Each check is looked up in the cache first (by commit, then by the graded files' hashes);
// the checks still to judge make one Agent Plane run (agent `footing`, persona `reader`, typed input
// `{ rulePackId, repoUrl, branch, ref }`) that takes one of `concurrency` slots, counts against the daily run cap,
// and is waited for with `waitForRun` (polling; with a callback, a verified webhook wakes the poll early). The run's
// `outputs` are read in any end state: a check with a valid result is judged even when the run failed (partial
// outputs). On a retryable failure the checks still without a result get one more run. A usage row is recorded per
// run. Each result is checked again here (rubric, criteria, scale), its score recomputed, and the judgment cached.

export type JudgeUnknownReason =
  /** `agent.client.kind: none`: no run host configured. */
  | "judge_not_configured"
  /** The snapshot has no commit: nothing the agent could clone and grade reproducibly. */
  | "judge_no_commit"
  /** `agent.judge.dailyRunCap` runs were submitted today (UTC); judging resumes tomorrow. */
  | "run_cap_reached"
  /**
   * The result failed Footing's check (schema, rubric version, a criterion missing or repeated, a score off the
   * scale), the run graded another commit or pack, or the run ended without a result for the check.
   */
  | "judge_invalid_output"
  /**
   * The run had no end by its `deadlineAt` + `agent.judge.staleMarginSeconds` (platform ADR 0013: Agent Plane ends a
   * run at its deadline, so this is a host fault). It is left as it is; the next assessment judges again.
   */
  | "judge_stale"
  /** The run was refused or ended without a result: `judge_failed:<contract error code>` (e.g. `timeout`). */
  | `judge_failed:${string}`;

export type JudgeOutcome =
  | { status: "judged"; judgment: Judgment; cached: boolean }
  | { status: "unknown"; reason: JudgeUnknownReason; detail?: string; runId?: string };

/** The outcome of each check of the input, by check id. */
export type JudgeOutcomes = Record<string, JudgeOutcome>;

/** Webhooks for judge runs (agent.judge.callback): the URL Agent Plane calls, and how a waiting judge is woken. */
export interface JudgeCallback {
  /** `callback.url` of each run: Footing's `/hooks/agent-runs`, on a host registered in Agent Plane. */
  url: string;
  /**
   * Waits at most `ms` for a verified webhook of the run (newer than `run.updatedAt`); returns early when one came.
   * A lost webhook costs at most `fallbackSeconds`: the poll comes then anyway.
   */
  wake: (run: AgentRun, ms: number) => Promise<void>;
  /** The longest wait between two polls (default 300 s). */
  fallbackSeconds?: number;
}

export interface JudgeServiceOptions {
  /** null: no run host configured; every miss is `unknown` (`judge_not_configured`). */
  client: AgentRunClient | null;
  /** The agent and persona that grade (`footing`/`reader`): part of the cache key. */
  runner?: JudgeRunner;
  /**
   * Where the agent reads the rule packs (agent.judge.rulePacks): sent in each run's input as `rulePackRepo` and
   * `rulePackRef`. Absent: the input names no source (the persona's own rule then applies).
   */
  rulePacks?: RulePackSource | null;
  /** `limits.timeoutSeconds` of each run. */
  timeoutSeconds?: number;
  /**
   * The stale rule (agent.judge.staleMarginSeconds, default 600): a run with no end by its `deadlineAt` + this margin
   * is left and the checks read `judge_stale`.
   */
  staleMarginSeconds?: number;
  /** Webhooks; absent: polling only (the default). */
  callback?: JudgeCallback | null;
  cache: JudgmentCacheRepo;
  usage: UsageRepo;
  clock: Clock;
  log: Logger;
  /** Runs in flight at once (agent.concurrency.judge). */
  concurrency?: number;
  /** Runs per UTC day (agent.judge.dailyRunCap); null = no cap. Every run submitted counts, whatever its end. */
  dailyRunCap?: number | null;
  /** The wait between polls. Tests pass a manual clock's sleep, which moves the clock instead of waiting. */
  sleep?: (ms: number) => Promise<void>;
  newKey?: () => string;
  newUsageId?: () => string;
}

export interface JudgeCallOptions {
  /**
   * Skip the cache lookup (`footing assess --rejudge`): every check goes to a run, as on a miss. The new judgments
   * are written to the cache as usual. The pool, the daily run cap and the sharing of an identical run in flight
   * still apply.
   */
  skipCache?: boolean;
}

export interface JudgeService {
  judge(input: JudgeInput, opts?: JudgeCallOptions): Promise<JudgeOutcomes>;
}

function semaphore(max: number) {
  let active = 0;
  const waiters: Array<() => void> = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    while (active >= max) await new Promise<void>((r) => waiters.push(r));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      waiters.shift()?.();
    }
  };
}

const startOfUtcDay = (d: Date) =>
  new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())).toISOString();

/** One attempt's end: a run (ended, or stale), or a failure with the contract's error code. */
type Attempt =
  | { kind: "run"; run: AgentRun }
  | { kind: "failed"; code: string; message: string; retryable: boolean }
  | { kind: "cap" };

const retryableCode = (code: string) => (isErrorCode(code) ? ERROR_CODES[code].retryable : false);

const every = (checks: JudgeCheck[], outcome: JudgeOutcome): JudgeOutcomes =>
  Object.fromEntries(checks.map((c) => [c.checkId, outcome]));

/** The model of a judgment: the run's `<provider>/<name>`, else the usage's, else the agent. */
function modelOf(run: AgentRun, runner: JudgeRunner): { provider: string; name: string } {
  const i = run.model?.indexOf("/") ?? -1;
  if (run.model && i > 0) return { provider: run.model.slice(0, i), name: run.model.slice(i + 1) };
  const u = run.result?.usage;
  return { provider: u?.provider ?? "agent", name: u?.model ?? `${runner.agent}/${runner.persona}` };
}

export function judgeService(opts: JudgeServiceOptions): JudgeService {
  const runner = opts.runner ?? DEFAULT_JUDGE_RUNNER;
  const slot = semaphore(Math.max(1, opts.concurrency ?? 10));
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const newKey = opts.newKey ?? (() => crypto.randomUUID());
  const newUsageId = opts.newUsageId ?? (() => `use_${crypto.randomUUID()}`);
  const inFlight = new Map<string, Promise<JudgeOutcomes>>();
  const marginMs = opts.staleMarginSeconds !== undefined ? opts.staleMarginSeconds * 1000 : STALE_MARGIN_MS;
  // A run that states no deadline (not Agent Plane) is given its timeout + 120 s + the margin.
  const timeoutMs =
    localTimeoutMs(opts.timeoutSeconds ? { timeoutSeconds: opts.timeoutSeconds } : undefined) + marginMs;
  const callback = opts.callback ?? null;
  // Runs reserved in this process but not yet recorded: with the store's count they keep the cap exact while up to
  // `concurrency` runs are in flight.
  let reserved = 0;

  async function reserve(): Promise<boolean> {
    if (opts.dailyRunCap === null || opts.dailyRunCap === undefined) {
      reserved++;
      return true;
    }
    const today = await opts.usage.count(startOfUtcDay(opts.clock.now()), "judge");
    if (today + reserved >= opts.dailyRunCap) return false;
    reserved++;
    return true;
  }

  async function recordUsage(input: JudgeInput, run: AgentRun): Promise<void> {
    const u = run.result?.usage;
    const model = modelOf(run, runner);
    await opts.usage.record({
      id: newUsageId(),
      at: opts.clock.now().toISOString(),
      purpose: "judge",
      definition: judgeDefinition(input.checks),
      provider: model.provider,
      model: model.name,
      inputTokens: u?.inputTokens ?? null,
      outputTokens: u?.outputTokens ?? null,
      costUsd: u?.costUsd ?? null,
      runId: run.id,
      repoId: input.context?.repoId ?? null,
      checkId: input.checks.map((c) => c.checkId).join(","),
      correlationId: input.context?.correlationId ?? null,
    });
  }

  /** Submits one run and waits for its end (or until it is stale). A row is recorded for every accepted run. */
  async function attempt(client: AgentRunClient, input: JudgeInput, req: AgentRunRequest): Promise<Attempt> {
    if (!(await reserve())) return { kind: "cap" };
    let accepted: AgentRun | null = null;
    try {
      const { run } = await client.submit(req, { idempotencyKey: newKey() });
      accepted = run;
      const done = isTerminal(run.status)
        ? run
        : await waitForRun(client, run.id, {
            clock: opts.clock,
            sleep,
            timeoutMs,
            deadlineMarginMs: marginMs,
            cancelAtDeadline: false,
            ...(callback ? { wake: callback.wake, wakeFallbackMs: (callback.fallbackSeconds ?? 300) * 1000 } : {}),
          });
      accepted = done;
      return { kind: "run", run: done };
    } catch (err) {
      if (!isAgentRunError(err)) throw err;
      // A poll that failed leaves the run behind: cancel it (best effort) before a retry submits another.
      if (accepted) await client.cancel(accepted.id).catch(() => undefined);
      return { kind: "failed", code: err.code, message: err.message, retryable: err.retryable };
    } finally {
      try {
        if (accepted) await recordUsage(input, accepted);
      } finally {
        reserved--;
      }
    }
  }

  async function runJudge(
    client: AgentRunClient,
    input: JudgeInput,
    runInput: JudgeRunInput,
    keys: Map<string, string[]>,
  ): Promise<JudgeOutcomes> {
    const req = buildJudgeRequest(input, runInput, {
      ...runner,
      ...(opts.timeoutSeconds ? { timeoutSeconds: opts.timeoutSeconds } : {}),
      ...(callback ? { callbackUrl: callback.url } : {}),
    });
    const checked = AgentRunRequest.safeParse(req);
    if (!checked.success) {
      return every(input.checks, {
        status: "unknown",
        reason: "judge_failed:invalid_request",
        detail: issuesOf(checked.error).join("; "),
      });
    }
    const out: JudgeOutcomes = {};
    let remaining = input.checks;
    const settle = (outcome: JudgeOutcome) => {
      Object.assign(out, every(remaining, outcome));
      remaining = [];
    };
    for (let n = 1; n <= 2 && remaining.length > 0; n++) {
      const a = await attempt(client, input, req);
      if (a.kind === "cap") {
        settle({ status: "unknown", reason: "run_cap_reached" });
        break;
      }
      let failure: { code: string; message: string; retryable: boolean; runId?: string } | null = null;
      if (a.kind === "failed") failure = a;
      else if (!isTerminal(a.run.status)) {
        // Stale: left as it is, not retried (the next assessment judges again).
        opts.log.warn("judge run stale", { runId: a.run.id, status: a.run.status, deadlineAt: a.run.deadlineAt });
        settle({
          status: "unknown",
          reason: "judge_stale",
          detail: `run ${a.run.id} still ${a.run.status} ${marginMs / 1000} s after its deadline ${a.run.deadlineAt}`,
          runId: a.run.id,
        });
        break;
      } else {
        const run = a.run;
        const read = readOutputs(run.outputs, runInput);
        if (read.problem) {
          opts.log.warn("judge run graded something else", { runId: run.id, problem: read.problem });
          settle({ status: "unknown", reason: "judge_invalid_output", detail: read.problem, runId: run.id });
          break;
        }
        const at = opts.clock.now().toISOString();
        const model = modelOf(run, runner);
        const left: JudgeCheck[] = [];
        for (const check of remaining) {
          const result = read.outputs.results.get(check.checkId);
          if (result === undefined) {
            left.push(check);
            continue;
          }
          const parsed = parseJudgment(check, result, {
            model,
            judgedAt: at,
            run: { id: run.id, agent: runner.agent, persona: runner.persona },
          });
          if (!parsed.ok) {
            out[check.checkId] = {
              status: "unknown",
              reason: "judge_invalid_output",
              detail: parsed.reason,
              runId: run.id,
            };
            continue;
          }
          for (const key of keys.get(check.checkId) ?? []) await opts.cache.put(key, parsed.judgment, at);
          out[check.checkId] = { status: "judged", judgment: parsed.judgment, cached: false };
        }
        remaining = left;
        if (remaining.length === 0) break;
        if (run.status === "succeeded") {
          settle({
            status: "unknown",
            reason: "judge_invalid_output",
            detail: `run ${run.id} gave no result for the check`,
            runId: run.id,
          });
          break;
        }
        const code = run.error?.code ?? run.status;
        failure = {
          code,
          message: run.error?.message ?? `run ${run.id} ended ${run.status}`,
          retryable: run.error?.retryable ?? retryableCode(code),
          runId: run.id,
        };
      }
      opts.log.warn("judge run failed", {
        code: failure.code,
        attempt: n,
        pack: runInput.rulePackId,
        left: remaining.map((c) => c.checkId).join(","),
      });
      if (!failure.retryable || n === 2) {
        // The host found no output or a bad one at its hint cap: the same rule as Footing's own check.
        const invalid = failure.code === "output_invalid" || failure.code === "no_output";
        settle({
          status: "unknown",
          reason: invalid ? "judge_invalid_output" : `judge_failed:${failure.code}`,
          detail: failure.message,
          ...(failure.runId ? { runId: failure.runId } : {}),
        });
      }
    }
    return out;
  }

  async function judge(input: JudgeInput, call: JudgeCallOptions = {}): Promise<JudgeOutcomes> {
    const out: JudgeOutcomes = {};
    const now = opts.clock.now().toISOString();
    const keys = new Map<string, string[]>();
    const todo: JudgeCheck[] = [];
    for (const check of input.checks) {
      const content = judgmentContentKey(input, check, runner);
      const commit = input.repo.ref ? judgmentKey(input, check, runner) : null;
      keys.set(check.checkId, commit ? [commit, content] : [content]);
      if (call.skipCache) {
        todo.push(check);
        continue;
      }
      const atCommit = commit ? await opts.cache.get(commit, now) : null;
      // Same graded files at another commit: reuse that judgment, and remember it for this commit.
      const hit = atCommit ?? (await opts.cache.get(content, now));
      if (hit) {
        if (!atCommit && commit) await opts.cache.put(commit, hit, now);
        out[check.checkId] = { status: "judged", judgment: hit, cached: true };
      } else todo.push(check);
    }
    if (todo.length === 0) return out;
    const client = opts.client;
    if (!client) return { ...out, ...every(todo, { status: "unknown", reason: "judge_not_configured" }) };
    const pending: JudgeInput = { ...input, checks: todo };
    const runInput = judgeRunInput(pending, opts.rulePacks);
    if (!runInput) return { ...out, ...every(todo, { status: "unknown", reason: "judge_no_commit" }) };
    // The same checks at the same commit asked twice at once (a re-run) make one run.
    const flightKey = todo.map((c) => keys.get(c.checkId)?.[0]).join("|");
    let p = inFlight.get(flightKey);
    if (!p) {
      p = slot(() => runJudge(client, pending, runInput, keys)).finally(() => inFlight.delete(flightKey));
      inFlight.set(flightKey, p);
    }
    return { ...out, ...(await p) };
  }

  return { judge };
}
