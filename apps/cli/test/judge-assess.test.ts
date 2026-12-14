import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type FakeOutcome, fakeAgentRunClient, manualClock } from "@footing/agent-run-fake";
import { READER_INPUT_SCHEMA, READER_OUTPUT_SCHEMA } from "@footing/agent-tasks";
import { GIT_INFO_ARGS, type LocalGit } from "@footing/connector-local";
import { openSqliteStore } from "@footing/store-sqlite";
import { main } from "../src/main.ts";

// The judge inside `footing assess`: a local checkout, footing-core, and the agent-run fake as Agent Plane. The
// first assessment grades AGENTS.md with one run of agent `footing`, persona `reader`, whose typed input names the
// pack, the repo and the commit (no file contents); the same commit is answered from the judgment cache; a new
// commit that leaves AGENTS.md alone reuses the judgment; a commit that changes it is graded again. Time is a manual
// clock: polling moves it, nothing waits. The checkout's git is a fake behind the connector's `localGit` seam (no
// process: one costs 100 ms or more on a busy Windows computer); its files are real. Each test has its own.

const tmp = mkdtempSync(join(tmpdir(), "footing-judge-test-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
let folders = 0;

interface Commit {
  sha: string;
  files: Record<string, string>;
}
const first: Commit = {
  sha: "1".repeat(40),
  files: {
    "AGENTS.md": "# Agents\n\nBuild: `bun install`. Test: `bun test`.\n",
    "package.json": JSON.stringify({ dependencies: { hono: "^4" } }),
    "bun.lock": "{}\n",
  },
};
const second: Commit = { sha: "2".repeat(40), files: { ...first.files, "CHANGELOG.md": "# Changes\n" } };
const third: Commit = {
  sha: "3".repeat(40),
  files: { ...second.files, "AGENTS.md": "# Agents\n\nRun `npm test`.\n" },
};

const CHECK = "agents-md.accurate";
/** The reader's outputs: the commit and pack echoed from the input, one result for the check. */
const answer = (score: number) => (input: unknown) => {
  const { rulePackId, ref } = input as { rulePackId: string; ref: string };
  const [id, version] = rulePackId.split("@");
  return {
    commit: ref,
    rulePack: { id, version },
    results: [{ checkId: CHECK, rubric: "agents-md@1.0.0", ...grade(score) }],
  };
};
const grade = (score: number) => ({
  criteria: ["commands-accurate", "stack-accurate", "actionable", "concise", "references-shared"].map((id) => ({
    id,
    score,
    rationale: `${id} looks right`,
    quotes: ["Test: `bun test`."],
  })),
  summary: "Short and accurate.",
  suggestions: [],
});
type Outcome = Omit<FakeOutcome, "outputs"> & { outputs: ReturnType<typeof answer> };

/** A checkout at `first`, its config and store, and the agent-run fake that answers with `outcomes` in turn. */
function setup(outcomes: Outcome[]) {
  const root = join(tmp, `t${++folders}`);
  const checkout = join(root, "repo");
  mkdirSync(checkout, { recursive: true });
  let head = first;
  /** Move main (and the files on disk) to `commit`. */
  const checkoutAt = (commit: Commit) => {
    for (const p of Object.keys(head.files)) if (!(p in commit.files)) rmSync(join(checkout, p));
    for (const [p, text] of Object.entries(commit.files)) writeFileSync(join(checkout, p), text);
    head = commit;
  };
  checkoutAt(first);
  const localGit: LocalGit = async (cwd, args) => {
    if (resolve(cwd) !== resolve(checkout)) return { out: null, notRepo: true };
    const a = args.join(" ");
    if (a === GIT_INFO_ARGS.top.join(" ")) return { out: `${checkout}\nrefs/heads/main`, notRepo: false };
    if (a === GIT_INFO_ARGS.last.join(" ")) return { out: `${head.sha} 2026-12-01T12:00:00Z`, notRepo: false };
    throw new Error(`fake git: ${a}`);
  };
  const config = join(root, "footing.config.yaml");
  writeFileSync(
    config,
    `store: { kind: sqlite, path: footing.db }
agent:
  client: { kind: http, baseUrl: https://agentplane.invalid, auth: { type: none } }
  judge: { agent: footing, persona: reader, timeoutSeconds: 300, rulePacks: { repo: "https://git.example.com/footing" } }
connections:
  - { id: local-repo, kind: local, config: { path: ${JSON.stringify(checkout)} } }
`,
  );
  const clock = manualClock("2026-12-09T10:00:00.000Z");
  const host = fakeAgentRunClient({
    clock,
    agents: [
      {
        id: "footing",
        personas: [{ id: "reader", inputSchema: READER_INPUT_SCHEMA, outputSchema: READER_OUTPUT_SCHEMA }],
      },
    ],
    script: (req) => {
      const outcome = outcomes[host.submitted.length - 1] ?? outcomes[0];
      if (!outcome) return {};
      const { outputs, ...o } = outcome;
      return { ...o, outputs: outputs(req.input) };
    },
  });

  async function cli(...args: string[]) {
    const lines: string[] = [];
    const code = await main([...args, "--config", config], {
      out: (l) => lines.push(l),
      clock,
      http: { fetch: () => Promise.reject(new Error("no network in tests")) },
      log: {
        debug() {},
        info() {},
        warn: (m, d) => lines.push(`warn ${m} ${JSON.stringify(d)}`),
        error: (m, d) => lines.push(`error ${m} ${JSON.stringify(d)}`),
      },
      agentRunClient: host,
      sleep: clock.sleep,
      localGit,
    });
    if (code !== 0) throw new Error(lines.join("\n"));
  }

  async function assess(...flags: string[]) {
    await cli("assess", ...(flags.length > 0 ? flags : ["--force"]));
    const store = openSqliteStore(join(root, "footing.db"));
    try {
      const [row] = await store.read.inventory();
      const usage = await store.tx((u) => u.usage.list());
      return { result: row?.assessment?.results.find((r) => r.checkId === CHECK), usage };
    } finally {
      store.close();
    }
  }
  return { host, cli, assess, checkoutAt };
}

describe("footing assess with a judge", () => {
  test("discover", async () => {
    await setup([]).cli("discover");
  });

  test("one run per pack and commit: a hit submits nothing; a new commit re-grades only a changed file", async () => {
    const { host, cli, assess, checkoutAt } = setup([
      {
        queuedMs: 2000,
        runMs: 15_000,
        outputs: answer(4),
        usage: { inputTokens: 1200, outputTokens: 300, provider: "github-copilot", model: "gpt-5-mini" },
      },
      { runMs: 12_000, outputs: answer(1) },
    ]);
    await cli("discover");
    const graded = await assess();
    expect(graded.result).toMatchObject({
      status: "pass",
      reason: "AGENTS.md scores 1: Short and accurate.",
      evidence: { rubric: "agents-md@1.0.0", skill: "agents-md-grader@0.1.0", model: "github-copilot/gpt-5-mini" },
    });
    expect(host.submitted).toHaveLength(1);
    const req = host.submitted[0];
    expect(req).toMatchObject({ agent: "footing", persona: "reader", identity: { mode: "service" } });
    expect(req?.input).toEqual({
      rulePackId: expect.stringMatching(/^footing-core@\d+\.\d+\.\d+/),
      rulePackRepo: "https://git.example.com/footing",
      rulePackRef: expect.stringMatching(/^rulepacks\/footing-core\/v\d+\.\d+\.\d+/),
      repoUrl: expect.stringMatching(/^file:\/\/.+\/repo$/),
      branch: "main",
      ref: first.sha,
    });
    expect(req?.limits?.timeoutSeconds).toBe(300);
    // Only the typed input: the agent has the rubric and the grader, and reads AGENTS.md in its own clone.
    expect(Object.keys(req ?? {}).sort()).toEqual([
      "agent",
      "correlationId",
      "identity",
      "input",
      "limits",
      "metadata",
      "persona",
    ]);
    expect(JSON.stringify(req)).not.toContain("Build: `bun install`");
    expect(graded.usage).toMatchObject([
      { purpose: "judge", checkId: CHECK, runId: "run_fake_0001", inputTokens: 1200, costUsd: null },
    ]);

    const again = await assess();
    expect(again.result?.status).toBe("pass");
    expect(again.result?.evidence).toMatchObject({ cached: true });
    expect(host.submitted).toHaveLength(1);

    // A new commit that leaves AGENTS.md alone: the judgment of the first commit is reused.
    checkoutAt(second);
    const unchanged = await assess();
    expect(unchanged.result).toMatchObject({ status: "pass", evidence: { cached: true } });
    expect(host.submitted).toHaveLength(1);

    checkoutAt(third);
    const changed = await assess();
    expect(host.submitted).toHaveLength(2);
    expect(host.submitted[1]?.input).toMatchObject({ ref: third.sha });
    expect(changed.result).toMatchObject({
      status: "fail",
      reason: "AGENTS.md scores 0.25: Short and accurate.",
      evidence: { model: "agent/footing/reader" },
    });
    expect(changed.usage).toHaveLength(2);
  });

  test("--rejudge: the cached judgment is not read; a new run grades the same commit and its judgment is cached", async () => {
    const { host, cli, assess, checkoutAt } = setup([
      { runMs: 12_000, outputs: answer(1) },
      { runMs: 12_000, outputs: answer(4) },
    ]);
    checkoutAt(third);
    await cli("discover");
    expect((await assess()).result).toMatchObject({ status: "fail" });
    const before = await assess();
    expect(before.result).toMatchObject({ status: "fail", evidence: { cached: true } });
    expect(host.submitted).toHaveLength(1);

    // No --force: nothing changed, so nothing is collected; the judge still runs (the script now grades 4).
    const rejudged = await assess("--rejudge");
    expect(host.submitted).toHaveLength(2);
    expect(host.submitted[1]?.input).toMatchObject({ ref: third.sha });
    expect(rejudged.result).toMatchObject({ status: "pass", reason: "AGENTS.md scores 1: Short and accurate." });
    expect(rejudged.result?.evidence).not.toMatchObject({ cached: true });
    expect(rejudged.usage).toHaveLength(2);

    // The new judgment replaced the cached one: the next assessment reads it, with no run.
    const after = await assess();
    expect(host.submitted).toHaveLength(2);
    expect(after.result).toMatchObject({ status: "pass", evidence: { cached: true } });
  });

  test("help lists --rejudge", async () => {
    const lines: string[] = [];
    expect(await main(["--help"], { out: (l) => lines.push(l) })).toBe(0);
    expect(lines.join("\n")).toContain("--rejudge: skip the cache, start a judge run");
  });
});
