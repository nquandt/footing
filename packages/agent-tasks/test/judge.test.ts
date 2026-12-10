import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  type AgentRun,
  type AgentRunClient,
  AgentRunError,
  AgentRunRequest,
  checkInputSchema,
  checkOutputSchema,
  validateJson,
} from "@footing/agent-run-contract";
import { type FakeAgent, type FakeOutcome, fakeAgentRunClient, manualClock } from "@footing/agent-run-fake";
import { type Judgment, Rubric } from "@footing/domain";
import type { JudgmentCacheRepo, UsageRecord, UsageRepo } from "@footing/ports";
import { silentLogger } from "@footing/ports";
import {
  buildJudgeRequest,
  DEFAULT_JUDGE_RUNNER,
  type JudgeCheck,
  type JudgeInput,
  type JudgeServiceOptions,
  judgeRunInput,
  judgeService,
  judgmentContentKey,
  judgmentKey,
  parseJudgment,
  READER_INPUT_SCHEMA,
  READER_OUTPUT_SCHEMA,
  readOutputs,
  rulePackTag,
  sha256Hex,
} from "../src/index.ts";

const rubric = Rubric.parse({
  id: "agents-md",
  version: "1.0.0",
  criteria: [
    { id: "commands-accurate", weight: 0.6, question: "Commands match?" },
    { id: "concise", weight: 0.4, question: "Concise?" },
  ],
});

const AGENTS = "agents-md.accurate";
const README = "readme.clear";

const check = (
  checkId: string,
  content: string,
  path = checkId === README ? "README.md" : "AGENTS.md",
): JudgeCheck => ({
  checkId,
  rubric,
  skill: { name: "agents-md-grader", version: "0.1.0" },
  files: [{ path, sha256: sha256Hex(content) }],
});

const SHA1 = "c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1";
/** A full commit SHA for a short name (the judge asks for a commit; the agent echoes it). */
const sha = (name: string) => (name === "c1" ? SHA1 : sha256Hex(name).slice(0, 40));

/** The pack's two judged checks at a commit; `agents`/`readme` stand for the graded files' contents. */
const input = (ref: string | null = "c1", agents = "# Agents\nbun test", readme = "# Readme"): JudgeInput => ({
  pack: { id: "footing-core", version: "1.2.0" },
  repo: { url: "https://github.com/contoso/api", branch: "main", ref: ref === null ? null : sha(ref) },
  checks: [check(AGENTS, agents), check(README, readme)],
  context: { repoId: "repo_1", correlationId: "snap_1" },
});

const answer = (s1 = 4, s2 = 2, checkId = AGENTS) => ({
  checkId,
  rubric: "agents-md@1.0.0",
  criteria: [
    { id: "commands-accurate", score: s1, rationale: "matches", quotes: ["bun test"] },
    { id: "concise", score: s2, rationale: "ok", quotes: [] },
  ],
  summary: "Good.",
  suggestions: ["Add lint"],
});

/** The run's `results`: one per check. */
const both = (a = answer(4, 2), r = answer(2, 2, README)) => [a, r];

const model = { provider: "github-copilot", name: "gpt-5-mini" };
const at = "2026-12-09T12:00:00.000Z";
const runner = DEFAULT_JUDGE_RUNNER;

function memoryCache(): JudgmentCacheRepo & { size(): number } {
  const m = new Map<string, Judgment>();
  return { get: async (k) => m.get(k) ?? null, put: async (k, j) => void m.set(k, j), size: () => m.size };
}

function memoryUsage(start: UsageRecord[] = []): UsageRepo & { rows: UsageRecord[] } {
  const rows = [...start];
  return {
    rows,
    record: async (u) => void rows.push(u),
    count: async (since, purpose) => rows.filter((r) => r.at >= since && (!purpose || r.purpose === purpose)).length,
    list: async () => rows,
  };
}

describe("judge task", () => {
  test("request: only the typed input {rulePackId, repoUrl, branch, ref}; no prompt, skills, schema or files", () => {
    const i = input("c1", "SECRET-CONTENT");
    const runInput = judgeRunInput(i);
    expect(runInput).toEqual({
      rulePackId: "footing-core@1.2.0",
      repoUrl: "https://github.com/contoso/api",
      branch: "main",
      ref: SHA1,
    });
    if (!runInput) return;
    expect(validateJson(READER_INPUT_SCHEMA, runInput)).toEqual([]);
    const req = buildJudgeRequest(i, runInput, {
      ...runner,
      timeoutSeconds: 600,
      callbackUrl: "https://footing.example.com/hooks/agent-runs",
    });
    expect(AgentRunRequest.safeParse(req).success).toBe(true);
    expect(req).toEqual({
      agent: "footing",
      persona: "reader",
      identity: { mode: "service" },
      input: runInput,
      correlationId: "snap_1",
      limits: { timeoutSeconds: 600 },
      callback: { url: "https://footing.example.com/hooks/agent-runs" },
      metadata: {
        purpose: "judge",
        definition: "footing-judge@0.1.0",
        pack: "footing-core@1.2.0",
        "repo-id": "repo_1",
      },
    });
    expect(JSON.stringify(req)).not.toContain("SECRET-CONTENT");
    // Without a branch the input leaves it out; without a commit there is nothing to send.
    expect(judgeRunInput({ ...i, repo: { url: "u", ref: "c1" } })).toEqual({
      rulePackId: "footing-core@1.2.0",
      repoUrl: "u",
      ref: "c1",
    });
    expect(judgeRunInput(input(null))).toBeNull();
    expect(rulePackTag(i.pack)).toBe("rulepacks/footing-core/v1.2.0");
  });

  test("the rule-pack source from config: rulePackRepo and the filled-in tag rulePackRef, valid for the schema", () => {
    const i = input("c1");
    const runInput = judgeRunInput(i, { repo: "https://github.com/contoso/footing" });
    expect(runInput).toEqual({
      rulePackId: "footing-core@1.2.0",
      rulePackRepo: "https://github.com/contoso/footing",
      rulePackRef: "rulepacks/footing-core/v1.2.0",
      repoUrl: "https://github.com/contoso/api",
      branch: "main",
      ref: SHA1,
    });
    if (!runInput) return;
    expect(validateJson(READER_INPUT_SCHEMA, runInput)).toEqual([]);
    expect(buildJudgeRequest(i, runInput, runner).input).toEqual(runInput);
    const custom = judgeRunInput(i, {
      repo: "https://dev.azure.com/contoso/p/_git/packs",
      tag: "packs/{id}-{version}",
    });
    expect(custom?.rulePackRef).toBe("packs/footing-core-1.2.0");
    expect(rulePackTag({ id: "a", version: "2.0.0" }, "{id}/{version}/{id}")).toBe("a/2.0.0/a");
    // No source (an older config): the input is as before, so a persona schema without the fields accepts it.
    expect(judgeRunInput(i, null)).toEqual(judgeRunInput(i));
  });

  test("the reader persona's schemas are portable (R-13) and are the files in docs/agents/footing/reader", () => {
    expect(checkInputSchema(READER_INPUT_SCHEMA)).toEqual([]);
    expect(checkOutputSchema(READER_OUTPUT_SCHEMA)).toEqual([]);
    const dir = new URL("../../../docs/agents/footing/reader/", import.meta.url);
    expect(JSON.parse(readFileSync(new URL("input.schema.json", dir), "utf8"))).toEqual(READER_INPUT_SCHEMA);
    expect(JSON.parse(readFileSync(new URL("output.schema.json", dir), "utf8"))).toEqual(READER_OUTPUT_SCHEMA);
    const out = { commit: SHA1, rulePack: { id: "footing-core", version: "1.2.0" }, results: both() };
    expect(validateJson(READER_OUTPUT_SCHEMA, out)).toEqual([]);
  });

  test("readOutputs: the graded commit and pack must be the ones asked for", () => {
    const runInput = judgeRunInput(input()) as NonNullable<ReturnType<typeof judgeRunInput>>;
    const pack = { id: "footing-core", version: "1.2.0" };
    const ok = readOutputs({ commit: SHA1.slice(0, 12), rulePack: pack, results: both() }, runInput);
    expect(ok.problem).toBeNull();
    expect([...ok.outputs.results.keys()]).toEqual([AGENTS, README]);
    expect(readOutputs({ commit: "deadbeef00", rulePack: pack, results: both() }, runInput).problem).toContain(
      "graded commit deadbeef00",
    );
    expect(
      readOutputs({ commit: SHA1, rulePack: { ...pack, version: "1.1.0" }, results: both() }, runInput).problem,
    ).toBe("graded with footing-core@1.1.0, asked for footing-core@1.2.0");
    expect(readOutputs({ results: both() }, runInput).problem).toContain("without the commit");
    // Nothing graded yet: no problem, nothing to use.
    expect(readOutputs({ commit: SHA1 }, runInput)).toEqual({
      outputs: { commit: SHA1, results: new Map() },
      problem: null,
    });
  });

  test("score is recomputed from weights; a total in the answer is ignored", () => {
    const c = check(AGENTS, "# Agents\nbun test");
    const r = parseJudgment(c, { ...answer(4, 2), score: 0.01 }, { model, judgedAt: at });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.judgment.score).toBeCloseTo(0.6 * 1 + 0.4 * 0.5, 10);
    expect(r.judgment.criteria.map((c) => c.normalized)).toEqual([1, 0.5]);
    expect(r.judgment.rubric).toBe("agents-md@1.0.0");
    expect(r.judgment.skill).toBe("agents-md-grader@0.1.0");
    // The hashes come from Footing's facts at the commit, for the engine's stale check.
    expect(r.judgment.files).toEqual({ "AGENTS.md": sha256Hex("# Agents\nbun test") });
  });

  test("invalid answers: schema, missing, repeated or unknown criterion, score off the scale", () => {
    const bad = [
      { criteria: "nope" },
      { ...answer(), criteria: [answer().criteria[0]] },
      { ...answer(), criteria: [...answer().criteria, answer().criteria[0]] },
      { ...answer(), criteria: [...answer().criteria, { id: "other", score: 1, rationale: "", quotes: [] }] },
      answer(5, 2),
      answer(4, -1),
      { ...answer(), rubric: "agents-md@0.9.0" },
    ];
    const reasons = bad.map((o) => {
      const r = parseJudgment(check(AGENTS, "x"), o, { model, judgedAt: at });
      return r.ok ? "ok" : r.reason;
    });
    expect(reasons).toEqual([
      "output does not match the schema",
      "criterion concise missing",
      "criterion commands-accurate graded twice",
      "unknown criterion other",
      "criterion commands-accurate: score 5 is not an integer in 0–4",
      "criterion concise: score -1 is not an integer in 0–4",
      "graded with rubric agents-md@0.9.0, the pack has agents-md@1.0.0",
    ]);
  });

  test("cache keys: the commit key has no file hashes; the content key has no commit", () => {
    const i = input("c1");
    const c = i.checks[0] as JudgeCheck;
    const k = judgmentKey(i, c, runner);
    expect(judgmentKey(input("c1"), c, runner)).toBe(k);
    // A new commit is a new commit key, whatever the files.
    expect(judgmentKey(input("c2"), c, runner)).not.toBe(k);
    // The commit key ignores the hashes (the agent reads the files at the commit).
    expect(judgmentKey(i, check(AGENTS, "other"), runner)).toBe(k);
    for (const changed of [
      { ...i, pack: { ...i.pack, version: "1.3.0" } },
      { ...i, repo: { ...i.repo, url: "https://github.com/contoso/web" } },
    ])
      expect(judgmentKey(changed, c, runner)).not.toBe(k);
    expect(judgmentKey(i, { ...c, rubric: { ...rubric, version: "1.1.0" } }, runner)).not.toBe(k);
    expect(judgmentKey(i, { ...c, skill: { ...c.skill, version: "0.2.0" } }, runner)).not.toBe(k);
    expect(judgmentKey(i, c, { ...runner, persona: "reader-ref" })).not.toBe(k);
    expect(judgmentKey(i, c, { ...runner, agent: "footing-next" })).not.toBe(k);
    // The content key: the same graded files at another commit match; a changed file does not.
    const ck = judgmentContentKey(i, c, runner);
    expect(judgmentContentKey(input("c2"), c, runner)).toBe(ck);
    expect(judgmentContentKey(i, check(AGENTS, "other"), runner)).not.toBe(ck);
    expect(judgmentContentKey(i, c, runner)).not.toBe(k);
  });
});

/** The registered `footing` agent with the `reader` persona as docs/agents/footing proposes it. */
const readerAgent = (model: string | undefined): FakeAgent => ({
  id: "footing",
  personas: [
    {
      id: "reader",
      inputSchema: READER_INPUT_SCHEMA,
      outputSchema: READER_OUTPUT_SCHEMA,
      limits: { timeoutSeconds: 3600, maxTurns: 60 },
      ...(model ? { model } : {}),
    },
  ],
});

/**
 * What one run does: `results` set just before its end (with `commit` and `rulePack` echoed from the input, unless
 * `echo` overrides them), or at `resultsAtMs` (partial outputs, before an error), plus the run's timing and error.
 */
interface Scripted extends Omit<FakeOutcome, "outputs" | "sets"> {
  results?: unknown[];
  resultsAtMs?: number;
  echo?: Record<string, unknown>;
}

/** A fake Agent Plane whose runs follow a list of scripts, one per run submitted (the last repeats). */
function host(
  scripts: Scripted[],
  clock = manualClock(at),
  opts: { model?: string; callbackHosts?: string[] } = { model: "github-copilot/gpt-5-mini" },
) {
  let n = 0;
  const client = fakeAgentRunClient({
    clock,
    agents: [readerAgent(opts.model)],
    ...(opts.callbackHosts ? { callbackHosts: opts.callbackHosts } : {}),
    script: (req) => {
      const { results, resultsAtMs, echo, ...rest } = scripts[Math.min(n++, scripts.length - 1)] ?? {};
      const input = req.input as { rulePackId: string; ref: string };
      const [id, version] = input.rulePackId.split("@");
      const head = echo ?? { commit: input.ref, rulePack: { id, version } };
      const sets = Object.entries(head).map(([field, value]) => ({ atMs: 0, field, value }));
      if (results && resultsAtMs !== undefined) sets.push({ atMs: resultsAtMs, field: "results", value: results });
      return {
        ...rest,
        sets,
        ...(results && resultsAtMs === undefined ? { outputs: { results } } : {}),
      };
    },
  });
  return { client, clock };
}

function service(
  client: AgentRunClient | null,
  clock: ReturnType<typeof manualClock>,
  extra: Partial<JudgeServiceOptions> = {},
) {
  let k = 0;
  let u = 0;
  const cache = memoryCache();
  const usage = memoryUsage();
  const svc = judgeService({
    client,
    cache,
    usage,
    clock,
    log: silentLogger,
    sleep: clock.sleep,
    newKey: () => `k${++k}`,
    newUsageId: () => `use_${++u}`,
    ...extra,
  });
  return { svc, cache, usage: (extra.usage as ReturnType<typeof memoryUsage> | undefined) ?? usage };
}

describe("judge service (through the agent-run fake)", () => {
  const usage = { inputTokens: 1200, outputTokens: 300, provider: "github-copilot", model: "gpt-5-mini" };

  test("graded: one run per pack, read from outputs; usage recorded; cached; a hit submits nothing", async () => {
    const { client, clock } = host([{ queuedMs: 1000, runMs: 9000, results: both(), usage }]);
    const { svc, usage: u, cache } = service(client, clock);
    const first = await svc.judge(input());
    expect(first[AGENTS]).toMatchObject({ status: "judged", cached: false });
    expect(first[README]).toMatchObject({ status: "judged", cached: false });
    const a = first[AGENTS];
    if (a?.status !== "judged") return;
    expect(a.judgment.score).toBeCloseTo(0.8, 10);
    expect(a.judgment.model).toEqual(model);
    expect(a.judgment.run).toEqual({ id: "run_fake_0001", agent: "footing", persona: "reader" });
    expect(client.submitted).toHaveLength(1);
    expect(client.submitted[0]?.input).toEqual({
      rulePackId: "footing-core@1.2.0",
      repoUrl: "https://github.com/contoso/api",
      branch: "main",
      ref: SHA1,
    });
    // Polled by Retry-After on the injected clock: no real waiting.
    expect(clock.slept.length).toBeGreaterThan(0);
    expect(u.rows).toEqual([
      {
        id: "use_1",
        at: "2026-12-09T12:00:10.000Z",
        purpose: "judge",
        definition: "footing-judge@0.1.0",
        provider: "github-copilot",
        model: "gpt-5-mini",
        inputTokens: 1200,
        outputTokens: 300,
        costUsd: null,
        runId: "run_fake_0001",
        repoId: "repo_1",
        checkId: `${AGENTS},${README}`,
        correlationId: "snap_1",
      },
    ]);
    // Two keys per check: by commit and by the graded files.
    expect(cache.size()).toBe(4);

    const second = await svc.judge(input());
    expect(second[AGENTS]).toMatchObject({ status: "judged", cached: true });
    expect(second[README]).toMatchObject({ status: "judged", cached: true });
    expect(client.submitted).toHaveLength(1);
  });

  test("a new commit: unchanged graded files reuse the judgment; a changed file is graded again", async () => {
    const { client, clock } = host([{ results: both() }, { results: both(answer(1, 1), answer(4, 4, README)) }]);
    const { svc } = service(client, clock);
    await svc.judge(input("c1"));
    // c2 changes nothing graded: no run.
    const same = await svc.judge(input("c2"));
    expect(same[AGENTS]).toMatchObject({ status: "judged", cached: true });
    expect(client.submitted).toHaveLength(1);
    // c3 changes AGENTS.md only: one run at c3 (the agent grades the pack); README stays the cached judgment.
    const changed = await svc.judge(input("c3", "# Agents\nnpm test"));
    expect(changed[README]).toMatchObject({ status: "judged", cached: true });
    expect(changed[AGENTS]).toMatchObject({ status: "judged", cached: false });
    const a = changed[AGENTS];
    if (a?.status === "judged") expect(a.judgment.score).toBeCloseTo(0.25, 10);
    expect(client.submitted).toHaveLength(2);
    expect(client.submitted[1]?.input).toMatchObject({ ref: sha("c3") });
  });

  test("skipCache (assess --rejudge): a cached check is judged by a new run, and the new judgment is cached", async () => {
    const { client, clock } = host([{ results: both() }, { results: both(answer(1, 1), answer(4, 4, README)) }]);
    const { svc, cache } = service(client, clock);
    await svc.judge(input());
    expect(client.submitted).toHaveLength(1);
    const again = await svc.judge(input(), { skipCache: true });
    expect(client.submitted).toHaveLength(2);
    expect(client.submitted[1]?.input).toMatchObject({ ref: SHA1 });
    expect(again[AGENTS]).toMatchObject({ status: "judged", cached: false });
    expect(again[README]).toMatchObject({ status: "judged", cached: false });
    const a = again[AGENTS];
    if (a?.status === "judged") expect(a.judgment.score).toBeCloseTo(0.25, 10);
    expect(cache.size()).toBe(4); // the same keys, now holding the new judgments
    // Without the option the next call reads the new judgment from the cache: no third run.
    const cached = await svc.judge(input());
    expect(client.submitted).toHaveLength(2);
    expect(cached[AGENTS]).toMatchObject({ status: "judged", cached: true });
    const c = cached[AGENTS];
    if (c?.status === "judged") expect(c.judgment.score).toBeCloseTo(0.25, 10);
  });

  test("a run with no model and no usage: the agent/persona is the model", async () => {
    const { client, clock } = host([{ results: both() }], manualClock(at), {});
    const { svc, usage: u } = service(client, clock);
    const out = await svc.judge(input());
    const a = out[AGENTS];
    expect(a?.status === "judged" && a.judgment.model).toEqual({ provider: "agent", name: "footing/reader" });
    expect(u.rows[0]).toMatchObject({ provider: "agent", model: "footing/reader", inputTokens: null, costUsd: null });
  });

  test("a result off the rubric: that check is unknown (judge_invalid_output); the others are kept", async () => {
    const { client, clock } = host([{ results: both(answer(9, 1)) }]);
    const { svc, usage: u, cache } = service(client, clock);
    const out = await svc.judge(input());
    expect(out[AGENTS]).toEqual({
      status: "unknown",
      reason: "judge_invalid_output",
      detail: "criterion commands-accurate: score 9 is not an integer in 0–4",
      runId: "run_fake_0001",
    });
    expect(out[README]).toMatchObject({ status: "judged" });
    expect(client.submitted).toHaveLength(1);
    expect(cache.size()).toBe(2);
    expect(u.rows).toHaveLength(1);
  });

  test("partial outputs: a failed run's valid result is used; the retry grades what is left", async () => {
    const { client, clock } = host([
      { runMs: 60_000, results: [answer()], resultsAtMs: 30_000, error: { code: "provider_error", message: "503" } },
      { results: both(answer(0, 0), answer(1, 1, README)) },
    ]);
    const { svc, usage: u } = service(client, clock);
    const out = await svc.judge(input());
    expect(out[AGENTS]).toMatchObject({ status: "judged", judgment: { run: { id: "run_fake_0001" } } });
    const r = out[README];
    expect(r).toMatchObject({ status: "judged", judgment: { run: { id: "run_fake_0002" } } });
    if (r?.status === "judged") expect(r.judgment.score).toBeCloseTo(0.25, 10);
    expect(client.submitted).toHaveLength(2);
    expect(u.rows.map((x) => x.runId)).toEqual(["run_fake_0001", "run_fake_0002"]);
  });

  test("partial outputs of a run that timed out twice: the graded check is kept, the rest is judge_failed", async () => {
    const { client, clock } = host([{ runMs: 2 * 3600_000, results: [answer()], resultsAtMs: 1000 }]);
    const { svc } = service(client, clock, { timeoutSeconds: 60 });
    const out = await svc.judge(input());
    expect(out[AGENTS]).toMatchObject({ status: "judged" });
    expect(out[README]).toMatchObject({
      status: "unknown",
      reason: "judge_failed:timeout",
      runId: "run_fake_0002",
    });
    expect(client.submitted.map((x) => x.limits?.timeoutSeconds)).toEqual([60, 60]);
  });

  test("the host's hint cap twice (no_output): retried once, then judge_invalid_output", async () => {
    const { client, clock } = host([{ results: [{ checkId: AGENTS, criteria: "nope" }] }]);
    const { svc, usage: u } = service(client, clock);
    const out = await svc.judge(input());
    expect(out[AGENTS]).toMatchObject({ status: "unknown", reason: "judge_invalid_output" });
    expect(out[README]).toMatchObject({ status: "unknown", reason: "judge_invalid_output" });
    expect(client.submitted).toHaveLength(2);
    expect(u.rows.map((r) => r.runId)).toEqual(["run_fake_0001", "run_fake_0002"]);
  });

  test("a run that succeeds without a check's result: that check is judge_invalid_output, not retried", async () => {
    const { client, clock } = host([{ results: [answer()] }]);
    const { svc } = service(client, clock);
    const out = await svc.judge(input());
    expect(out[AGENTS]).toMatchObject({ status: "judged" });
    expect(out[README]).toEqual({
      status: "unknown",
      reason: "judge_invalid_output",
      detail: "run run_fake_0001 gave no result for the check",
      runId: "run_fake_0001",
    });
    expect(client.submitted).toHaveLength(1);
  });

  test("a run that graded another commit or pack: nothing of it is used", async () => {
    const other = { commit: "0123456789abcdef", rulePack: { id: "footing-core", version: "1.2.0" } };
    const { client, clock } = host([{ results: both(), echo: other }]);
    const { svc, cache } = service(client, clock);
    const out = await svc.judge(input());
    expect(out[AGENTS]).toEqual({
      status: "unknown",
      reason: "judge_invalid_output",
      detail: `graded commit 0123456789abcdef, asked for ${SHA1}`,
      runId: "run_fake_0001",
    });
    expect(cache.size()).toBe(0);
  });

  test("a failed run that is retryable is retried once with a new idempotency key", async () => {
    const keys: string[] = [];
    const { client, clock } = host([
      { error: { code: "provider_error", message: "upstream 503" } },
      { results: both(), usage },
    ]);
    const spy: AgentRunClient = {
      ...client,
      submit: (req, o) => {
        keys.push(o.idempotencyKey);
        return client.submit(req, o);
      },
    };
    const { svc } = service(spy, clock);
    expect((await svc.judge(input()))[AGENTS]?.status).toBe("judged");
    expect(keys).toEqual(["k1", "k2"]);
  });

  test("failed twice: unknown with the code and the message", async () => {
    const twice = host([{ error: { code: "provider_error", message: "upstream 503" } }]);
    const a = await service(twice.client, twice.clock).svc.judge(input());
    expect(a[AGENTS]).toEqual({
      status: "unknown",
      reason: "judge_failed:provider_error",
      detail: "upstream 503",
      runId: "run_fake_0002",
    });
    expect(twice.client.submitted).toHaveLength(2);
  });

  test("a refused request is not retried: unauthorized, invalid_input; no usage row", async () => {
    const { client, clock } = host([{ results: both() }]);
    let submits = 0;
    const refusing: AgentRunClient = {
      ...client,
      submit: async () => {
        submits++;
        throw new AgentRunError("unauthorized", "no token for the run host");
      },
    };
    const { svc, usage: u } = service(refusing, clock);
    expect((await svc.judge(input()))[AGENTS]).toMatchObject({
      status: "unknown",
      reason: "judge_failed:unauthorized",
    });
    expect(submits).toBe(1);
    expect(u.rows).toHaveLength(0);
    // The host checks the input against the persona's schema: a short ref is invalid_input.
    const short = input("c1");
    short.repo.ref = "abc";
    const out = await service(client, clock).svc.judge(short);
    expect(out[AGENTS]).toMatchObject({ status: "unknown", reason: "judge_failed:invalid_input" });
    expect(client.submitted).toHaveLength(0);
  });

  test("stale: no end by deadlineAt + staleMarginSeconds; left as it is, not retried", async () => {
    // A broken host: the run never ends (Agent Plane would end it at its deadline).
    const { client, clock } = host([{ queuedMs: 1000, runMs: 24 * 3600_000, results: both() }]);
    const stuck: AgentRunClient = {
      ...client,
      get: async (id, o) => {
        const a = await client.get(id, o);
        return { ...a, run: { ...a.run, status: "running", finishedAt: null, expiresAt: null, error: null } };
      },
    };
    const { svc, usage: u } = service(stuck, clock, { timeoutSeconds: 600, staleMarginSeconds: 300 });
    const out = await svc.judge(input());
    expect(out[AGENTS]).toEqual({
      status: "unknown",
      reason: "judge_stale",
      detail: "run run_fake_0001 still running 300 s after its deadline 2026-12-09T12:10:00.000Z",
      runId: "run_fake_0001",
    });
    expect(client.submitted).toHaveLength(1);
    expect(client.calls.some((c) => c.startsWith("cancel"))).toBe(false);
    expect(clock.now().toISOString()).toBe("2026-12-09T12:15:00.000Z");
    expect(u.rows).toHaveLength(1);
  });

  test("a resuming run is waited for (resumes do not move the deadline)", async () => {
    const { client, clock } = host([{ runMs: 120_000, resume: { atMs: 30_000, forMs: 20_000 }, results: both() }]);
    const { svc } = service(client, clock, { timeoutSeconds: 600 });
    const out = await svc.judge(input());
    expect(out[AGENTS]).toMatchObject({ status: "judged" });
    expect((await client.get("run_fake_0001")).run.resumes).toBe(1);
  });

  test("callback: the run carries callback.url; a webhook wakes the poll early, else the fallback poll", async () => {
    const { client, clock } = host([{ queuedMs: 1000, runMs: 600_000, results: both() }], manualClock(at), {
      model: "github-copilot/gpt-5-mini",
      callbackHosts: ["footing.example.com"],
    });
    const waits: Array<{ status: string; ms: number }> = [];
    const wake = async (run: AgentRun, ms: number) => {
      waits.push({ status: run.status, ms });
      // The first wait: no webhook comes, the fallback poll is due. The second: the run's end webhook comes at
      // 12:10:01, before the next fallback poll.
      await clock.sleep(waits.length === 1 ? ms : 301_000);
    };
    const { svc } = service(client, clock, {
      timeoutSeconds: 3600,
      callback: { url: "https://footing.example.com/hooks/agent-runs", wake, fallbackSeconds: 300 },
      sleep: async () => {
        throw new Error("no sleep with a callback");
      },
    });
    const out = await svc.judge(input());
    expect(out[AGENTS]).toMatchObject({ status: "judged" });
    expect(client.submitted[0]?.callback).toEqual({ url: "https://footing.example.com/hooks/agent-runs" });
    expect(waits).toEqual([
      { status: "queued", ms: 300_000 },
      { status: "running", ms: 300_000 },
    ]);
    expect(clock.now().toISOString()).toBe("2026-12-09T12:10:01.000Z");
  });

  test("no host configured, or no commit: unknown, nothing submitted", async () => {
    const clock = manualClock(at);
    expect((await service(null, clock).svc.judge(input()))[AGENTS]).toEqual({
      status: "unknown",
      reason: "judge_not_configured",
    });
    const { client } = host([{ results: both() }], clock);
    expect((await service(client, clock).svc.judge(input(null)))[README]).toEqual({
      status: "unknown",
      reason: "judge_no_commit",
    });
    expect(client.submitted).toHaveLength(0);
  });

  test("the daily run cap (UTC day) stops new runs, counting runs in flight; cache hits still answer", async () => {
    const yesterday: UsageRecord = {
      id: "u0",
      at: "2026-12-08T23:59:00.000Z",
      purpose: "judge",
      definition: "footing-judge@0.1.0",
      provider: "agent",
      model: "footing/reader",
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
      runId: "run_old",
      repoId: null,
      checkId: null,
      correlationId: null,
    };
    const u = memoryUsage([yesterday, { ...yesterday, id: "u1" }, { ...yesterday, id: "u2" }]);
    const { client, clock } = host([{ runMs: 4000, results: both() }]);
    const { svc } = service(client, clock, { usage: u, dailyRunCap: 2 });
    // Three repos (or commits with new files) at once: two runs fit the cap; the third sees the two in flight.
    const outs = await Promise.all([
      svc.judge(input("a", "a")),
      svc.judge(input("b", "b")),
      svc.judge(input("c", "c")),
    ]);
    expect(outs.map((o) => o[AGENTS]?.status)).toEqual(["judged", "judged", "unknown"]);
    expect(outs[2]?.[AGENTS]).toEqual({ status: "unknown", reason: "run_cap_reached" });
    expect(client.submitted).toHaveLength(2);
    expect((await svc.judge(input("d", "d")))[AGENTS]).toEqual({ status: "unknown", reason: "run_cap_reached" });
    expect((await svc.judge(input("a", "a")))[AGENTS]?.status).toBe("judged"); // a hit costs no run
    expect(client.submitted).toHaveLength(2);
    // Tomorrow (UTC) the cap is fresh.
    clock.advance(24 * 3600_000);
    expect((await svc.judge(input("d", "d")))[AGENTS]).toMatchObject({ status: "judged" });
    expect(client.submitted).toHaveLength(3);
  });

  test("the pool holds at most `concurrency` runs in flight; identical requests share one run", async () => {
    const { client, clock } = host([{ queuedMs: 1000, runMs: 6000, results: both() }]);
    let inFlight = 0;
    let maxInFlight = 0;
    const counting: AgentRunClient = {
      ...client,
      submit: async (req, o) => {
        const r = await client.submit(req, o);
        maxInFlight = Math.max(maxInFlight, ++inFlight);
        return r;
      },
      get: async (id, o) => {
        const r = await client.get(id, o);
        if (["succeeded", "failed", "cancelled", "timed_out"].includes(r.run.status)) inFlight--;
        return r;
      },
    };
    const { svc } = service(counting, clock, { concurrency: 10 });
    const jobs = Array.from({ length: 25 }, (_, i) => svc.judge(input(`c${i}`, `agents ${i}`, `readme ${i}`)));
    const dup = svc.judge(input("c0", "agents 0", "readme 0"));
    const outs = await Promise.all([...jobs, dup]);
    expect(outs.every((o) => o[AGENTS]?.status === "judged" && o[README]?.status === "judged")).toBe(true);
    expect(client.submitted).toHaveLength(25);
    expect(maxInFlight).toBe(10);
    expect(inFlight).toBe(0);
  });
});
