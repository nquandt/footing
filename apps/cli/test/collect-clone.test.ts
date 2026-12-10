import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitCliClient } from "@footing/git-cli";
import { bareRepo, pushCommit } from "@footing/git-cli/testing";
import { fixedClock, type GitClient, type GitRemote } from "@footing/ports";
import { fakeHttp, json, type RecordedRequest } from "@footing/ports/testing";
import { openSqliteStore } from "@footing/store-sqlite";
import { main } from "../src/main.ts";

// Clone-based collect end to end, with no network: a GitHub connection over a fake API, and real bare
// git repos on disk. The git client maps the connector's https clone URL to a local file:// URL with
// the test-only override; real runs keep protocol.file.allow=never.

const root = mkdtempSync(join(tmpdir(), "footing-collect-test-"));
// Collect clones into os.tmpdir(). Point it at a directory of this test's own, so that a clone of another process
// (another test run on the machine) can't show up in the "temp clones deleted" check.
const cloneTmp = join(root, "tmp");
mkdirSync(cloneTmp);
const TMP_VARS = ["TEMP", "TMP", "TMPDIR"] as const;
const savedTmp = TMP_VARS.map((k) => [k, process.env[k]] as const);
for (const k of TMP_VARS) process.env[k] = cloneTmp;
afterAll(() => {
  for (const [k, v] of savedTmp) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(root, { recursive: true, force: true });
});
const remotes = join(root, "remotes");
mkdirSync(join(remotes, "contoso"), { recursive: true });
const healthy = bareRepo(join(remotes, "contoso"), "healthy");
const empty = bareRepo(join(remotes, "contoso"), "empty");
const sha1 = pushCommit(
  root,
  healthy.dir,
  {
    "AGENTS.md": "# Agents\n",
    ".github/CODEOWNERS": "* @contoso/payments\n",
    "package.json": JSON.stringify({ dependencies: { hono: "^4", react: "^19" } }),
    "bun.lock": "{}\n",
    "src/index.ts": "export {};\n",
    ".github/workflows/ci.yml": "on: [pull_request]\njobs: { t: { steps: [{ run: bun test }] } }\n",
  },
  { date: "2026-11-20T08:00:00Z" },
);

// --- fake GitHub API: ETags on repo reads, rate-limit headers we can turn down ---
const API = "https://api.github.com";
const rate = { remaining: "4000" };
const rateHeaders = () => ({
  "x-ratelimit-limit": "5000",
  "x-ratelimit-remaining": rate.remaining,
  "x-ratelimit-reset": String(Math.floor(Date.parse("2026-12-08T11:00:00Z") / 1000)),
});
const ghRepo = (name: string, extra: Record<string, unknown> = {}) => ({
  node_id: `R_${name}`,
  name,
  full_name: `contoso/${name}`,
  html_url: `https://github.com/contoso/${name}`,
  default_branch: "main",
  private: true,
  visibility: "private",
  pushed_at: "2026-11-20T08:00:00Z",
  size: 12,
  ...extra,
});
const repos = { healthy: ghRepo("healthy"), empty: ghRepo("empty", { pushed_at: null, size: 0 }) };
const withEtag = (req: RecordedRequest, etag: string, body: unknown) =>
  req.headers["if-none-match"] === etag
    ? new Response(null, { status: 304, headers: rateHeaders() })
    : json(body, { headers: { etag, ...rateHeaders() } });
const http = fakeHttp([
  { match: `GET ${API}/orgs/contoso`, respond: () => json({ login: "contoso", node_id: "O_c" }) },
  { match: `GET ${API}/orgs/contoso/repos`, respond: () => json(Object.values(repos), { headers: rateHeaders() }) },
  { match: `GET ${API}/repos/contoso/healthy`, respond: (r) => withEtag(r, '"h1"', repos.healthy) },
  { match: `GET ${API}/repos/contoso/empty`, respond: (r) => withEtag(r, '"e1"', repos.empty) },
  {
    match: `GET ${API}/repos/contoso/healthy/git/trees/main`,
    respond: () =>
      json({
        truncated: false,
        tree: [
          { path: "AGENTS.md", type: "blob", size: 9, sha: "a1" },
          { path: ".github", type: "tree", sha: "t1" },
          { path: ".github/CODEOWNERS", type: "blob", size: 20, sha: "c1" },
        ],
      }),
  },
  {
    match: /^GET https:\/\/api\.github\.com\/repos\/contoso\/healthy\/contents\//,
    respond: (r) => (r.url.includes("CODEOWNERS") ? new Response("* @contoso/payments\n") : new Response("# Agents\n")),
  },
]);

// --- git: the real adapter, with https://github.com/<o>/<r>.git mapped to the local bare repo ---
const seenRemotes: GitRemote[] = [];
const real = gitCliClient({ allowFileProtocolForTests: true, timeoutMs: 60_000 });
const toLocal = (r: GitRemote): GitRemote => {
  seenRemotes.push(r);
  const m = /^https:\/\/github\.com\/(.+)\.git$/.exec(r.url);
  if (!m) throw new Error(`unexpected clone url ${r.url}`);
  const path = m[1] === "contoso/healthy" ? healthy.url : empty.url;
  return { url: path, headers: {} };
};
const git: GitClient = {
  lsRemoteHead: (r, b) => real.lsRemoteHead(toLocal(r), b),
  shallowClone: (r, d, o) => real.shallowClone(toLocal(r), d, o),
  fetchHistory: (r, d, o) => real.fetchHistory(toLocal(r), d, o),
  log: (d, o) => real.log(d, o),
};

const dbPath = join(root, "footing.db");
function writeConfig(name: string, collect = "{}") {
  const p = join(root, name);
  writeFileSync(
    p,
    `store: { kind: sqlite, path: footing.db }
queue: { kind: inprocess, concurrency: 1 }
collect: ${collect}
connections:
  - { id: gh-contoso, kind: github, config: { org: contoso }, credentialRef: env:GH_TEST_TOKEN }
`,
  );
  return p;
}
const config = writeConfig("footing.config.yaml");

let clock = fixedClock("2026-12-08T10:00:00.000Z");
async function cli(...args: string[]): Promise<{ code: number; out: string; summary: string }> {
  const lines: string[] = [];
  const code = await main(args.includes("--config") ? args : [...args, "--config", config], {
    out: (l) => lines.push(l),
    clock,
    http,
    git,
    secrets: { get: async (ref) => (ref === "env:GH_TEST_TOKEN" ? "ghp_secret_test" : null) },
    log: { debug() {}, info() {}, warn() {}, error() {} },
  });
  const out = lines.join("\n");
  return { code, out, summary: lines.find((l) => l.startsWith("summary:")) ?? "" };
}
const cloneDirs = () => readdirSync(cloneTmp).filter((n) => n.startsWith("footing-collect-"));

async function statuses(key: string) {
  const store = openSqliteStore(dbPath);
  try {
    const row = (await store.read.inventory()).find((r) => r.repo.key === key);
    return {
      checks: Object.fromEntries(row?.assessment?.results.map((x) => [x.checkId, x.status]) ?? []),
      facts: row?.facts ?? {},
      jobs: await store.tx((u) => u.collectJobs.list({ repoId: row?.repo.id })),
      suggestions: Object.fromEntries(
        (await store.tx((u) => u.suggestions.list({ repoId: row?.repo.id }))).map((x) => [x.topicId, x.state]),
      ),
    };
  } finally {
    store.close();
  }
}

// The scenario runs once, here, before the tests: every git command (ls-remote, clone, fetch) is in this untimed
// setup, and the tests check what each step returned and stored. Git's local transport starts several processes per
// command, which takes seconds on Windows and longer on a busy machine; under a test's time limit that made the push
// step flaky (Bun stopped the test and its git, and the assessment read "1 failed"). Each step's store state is read
// right after it.
const before = cloneDirs();

// 1. First run.
const discovered = await cli("discover");
const first = await cli("assess");
const firstHealthy = await statuses("github:github.com/contoso/healthy");
const firstEmpty = await statuses("github:github.com/contoso/empty");
const firstRemotes = [...seenRemotes];
const afterFirst = cloneDirs();

// 2. Nothing changed.
const unchanged = await cli("assess");
const unchangedHealthy = await statuses("github:github.com/contoso/healthy");
const unchangedEmpty = await statuses("github:github.com/contoso/empty");

// 3. A push to the default branch.
pushCommit(root, healthy.dir, { "CHANGELOG.md": "## 1.1\n" }, { date: "2026-12-01T00:00:00Z" });
const pushed = await cli("assess");
const pushedHealthy = await statuses("github:github.com/contoso/healthy");

// 4. --force with a spent budget. The clone path makes no API calls, so the budget only bites on the API path:
// force it with a tiny size limit.
rate.remaining = "900"; // under 20% of 5000
const forced = await cli("assess", "--force", "--config", writeConfig("api.config.yaml", "{ maxRepoBytes: 1 }"));
const forcedEmpty = await statuses("github:github.com/contoso/empty");
const forcedHealthy = await statuses("github:github.com/contoso/healthy");
rate.remaining = "4000";

// 5. The weekly refresh comes due; the repo is over maxRepoBytes.
clock = fixedClock("2026-12-16T10:00:00.000Z");
const small = writeConfig("small.config.yaml", "{ maxRepoBytes: 1024 }");
const refreshLines: string[] = [];
const refreshCode = await main(["assess", "--repo", "github:github.com/contoso/healthy", "--config", small], {
  out: (l) => refreshLines.push(l),
  clock,
  http,
  git,
  secrets: { get: async () => "ghp_secret_test" },
  log: { debug() {}, info() {}, warn() {}, error() {} },
});
const refreshHealthy = await statuses("github:github.com/contoso/healthy");

describe("collect from a clone (ADR-0019)", () => {
  test("first run: clones the repo, an empty repo has no files (L0, as on the API path), counts are printed", () => {
    expect(discovered.code).toBe(0);
    const r = first;
    expect(r.code).toBe(0);
    expect(r.out).toContain("assessed 2 of 2 repo(s)");
    // healthy: 1 API call (repo) + ls-remote + clone; empty: 1 API call + ls-remote (nothing to clone).
    expect(r.summary).toMatch(
      /^summary: 2 assessed, 0 skipped \(unchanged\), 0 deferred, 0 failed · API calls 0 \(304: 0\) · git requests 3 · \d+\.\d MB · \d+\.\d s$/,
    );

    const h = firstHealthy;
    expect(h.checks).toMatchObject({
      "activity.recent-change": "pass",
      "agents-md.present": "pass",
      "codeowners.present": "pass",
      "codeowners.valid": "pass",
      "gates.pr-validation": "pass", // a line probe over a file read from the clone
      "gates.no-manual-steps": "pass",
      "style.configured": "fail",
    });
    expect(h.facts["git.default_branch.last_commit_at"]).toBe("2026-11-20T08:00:00.000Z");
    expect(h.facts["tech.frameworks"]).toEqual(["hono", "react"]);
    expect(h.jobs[0]).toMatchObject({ status: "collected", reason: "new", mode: "clone", apiCalls: 0, gitRequests: 2 });
    expect(h.jobs[0]?.bytesFetched).toBeGreaterThan(0);
    expect(h.jobs[0]?.headSha).toBe(sha1);

    const e = firstEmpty;
    expect(e.checks["agents-md.present"]).toBe("fail"); // shown as an opportunity;
    expect(e.checks["codeowners.present"]).toBe("fail");
    expect(e.jobs[0]).toMatchObject({ status: "collected", gitRequests: 1, bytesFetched: 0, headSha: null });
    // assess derives the opportunities (assessment.md#suggestions)
    expect(e.suggestions).toMatchObject({ "agents-md": "open", codeowners: "open" });
    expect(h.suggestions["agents-md"]).toBeUndefined();

    // The credential travels only as a header; never in the clone URL.
    expect(firstRemotes.length).toBeGreaterThan(0);
    for (const rem of firstRemotes) {
      expect(rem.url).not.toContain("ghp_secret_test");
      expect(rem.headers).toEqual({ Authorization: `Basic ${btoa("x-access-token:ghp_secret_test")}` });
    }
    expect(afterFirst).toEqual(before); // temp clones deleted
  });

  test("unchanged repos are skipped: one ls-remote each, no API calls", () => {
    expect(unchanged.summary).toMatch(
      /^summary: 0 assessed, 2 skipped \(unchanged\), 0 deferred, 0 failed · API calls 0 \(304: 0\) · git requests 2 · 0\.0 MB/,
    );
    expect(unchangedHealthy.checks["agents-md.present"]).toBe("pass");
    // the skipped path assesses again and keeps the suggestions
    expect(unchangedEmpty.suggestions["agents-md"]).toBe("open");
  });

  test("a push to the default branch is seen by ls-remote; collecting it from the clone makes no API call", () => {
    expect(pushed.summary).toContain(
      "1 assessed, 1 skipped (unchanged), 0 deferred, 0 failed · API calls 0 (304: 0) · git requests 3",
    );
    expect(pushedHealthy.jobs[0]).toMatchObject({ status: "collected", reason: "head_changed", apiNotModified: 0 });
  });

  test("--force collects everything; a spent budget defers the rest with a not-before time", () => {
    expect(forced.out).toContain("github:github.com/contoso/healthy: deferred until 2026-12-08T11:00:00.000Z");
    expect(forced.summary).toContain(
      "1 assessed, 0 skipped (unchanged), 1 deferred, 0 failed · API calls 1 (304: 0) · git requests 1",
    );
    expect(forcedEmpty.jobs[0]).toMatchObject({ status: "collected", reason: "forced" });
    expect(forcedHealthy.jobs[0]).toMatchObject({ status: "deferred", notBefore: "2026-12-08T11:00:00.000Z" });
  });

  test("weekly refresh comes due; a repo over maxRepoBytes uses the API content path and is reported", () => {
    expect(refreshCode).toBe(0);
    expect(refreshLines.join("\n")).toContain("over collect.maxRepoBytes: collected from the API, not a clone");
    expect(refreshHealthy.jobs[0]).toMatchObject({ status: "collected", mode: "api", gitRequests: 0 });
    expect(refreshHealthy.jobs[0]?.reason).toBe("refresh");
  });
});
