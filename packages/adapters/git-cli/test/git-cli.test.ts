import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitCliClient, gitEnv, safetyConfig } from "../src/index.ts";
import { bareRepo, pushCommit } from "../testing/index.ts";

// Real local bare repos, cloned through file:// with the test-only override. No network.
//
// Every git command runs once, in the setup below, before the tests; the tests only check what it returned. Git's
// local transport starts several processes per command (sh, upload-pack, pack-objects, index-pack), which takes
// seconds on Windows and longer on a busy machine: under a test's time limit that is a flaky test. The setup is
// not timed, so the outcome does not depend on how fast the machine is. The fixtures use fixed dates.

const root = mkdtempSync(join(tmpdir(), "footing-git-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const git = gitCliClient({ allowFileProtocolForTests: true, timeoutMs: 60_000 });
const BIG = new Uint8Array(600 * 1024).fill(7);

const repo = bareRepo(root, "web");
const first = pushCommit(
  root,
  repo.dir,
  {
    "README.md": "# web\n",
    "AGENTS.md": "agents\n",
    ".github/CODEOWNERS": "* @contoso/web\n",
    "assets/big.bin": BIG,
    ...(process.platform === "win32" ? {} : { "escape-link": { symlink: "/etc/passwd" } }),
  },
  { date: "2026-01-02T03:04:05Z" },
);
const empty = bareRepo(root, "empty");
const remote = { url: repo.url, headers: {} };

const hist = bareRepo(root, "hist");
pushCommit(root, hist.dir, { "a.txt": "1" }, { date: "2025-01-01T00:00:00Z" });
pushCommit(root, hist.dir, { "a.txt": "2" }, { date: "2026-06-01T00:00:00Z" });
const histLast = pushCommit(root, hist.dir, { "a.txt": "3" }, { date: "2026-11-01T00:00:00Z" });
const histRemote = { url: hist.url, headers: {} };
const WINDOW = new Date("2026-03-01T00:00:00Z");

/** Runs a git operation in the setup; an error is kept for the test to check, not thrown at load. */
async function attempt<T>(fn: () => Promise<T>): Promise<{ value?: T; error?: unknown }> {
  try {
    return { value: await fn() };
  } catch (error) {
    return { error };
  }
}

const lsRemote = {
  main: await git.lsRemoteHead(remote, "main"),
  remoteHead: await git.lsRemoteHead(remote, null),
  gone: await git.lsRemoteHead(remote, "gone"),
  empty: await git.lsRemoteHead({ url: empty.url, headers: {} }, "main"),
};

const cloneDir = join(root, "clone-1");
const clone = await git.shallowClone(remote, cloneDir, { branch: "main", blobLimitBytes: 512 * 1024 });
const cloneLog = await git.log(cloneDir);

const noFilterDir = join(root, "clone-nofilter");
const noFilter = await git.shallowClone({ ...remote, blobLimitFilter: false }, noFilterDir, {
  branch: "main",
  blobLimitBytes: 512 * 1024,
});

const histDir = join(root, "clone-hist");
await git.shallowClone(histRemote, histDir, { branch: "main", blobLimitBytes: 1024 });
const histBefore = await git.log(histDir);
// GIT_TRACE lists every process git starts, to check that the fetch starts no `git maintenance` or gc.
const trace = join(root, "fetch.trace");
process.env.GIT_TRACE = trace;
try {
  await git.fetchHistory(histRemote, histDir, { branch: "main", since: WINDOW });
} finally {
  delete process.env.GIT_TRACE;
}
const fetchTrace = readFileSync(trace, "utf8");
const histAfter = await git.log(histDir, { since: WINDOW });

const strict = await attempt(() => gitCliClient().lsRemoteHead(remote, "main"));

describe("git-cli adapter", () => {
  test("ls-remote: the branch head, the remote HEAD when no branch is given, and an empty repo", () => {
    expect(lsRemote.main).toEqual({ branch: "main", sha: first });
    expect(lsRemote.remoteHead).toEqual({ branch: "main", sha: first });
    expect(lsRemote.gone).toEqual({ branch: "main", sha: first });
    expect(lsRemote.empty.sha).toBeNull();
  });

  test("shallow clone: blob limit, no symlinks, tree lists the omitted file", () => {
    const c = clone;
    expect(c.headSha).toBe(first);
    expect(c.committedAt).toBe("2026-01-02T03:04:05.000Z");
    expect(c.omittedBlobs).toBe(1);
    expect(c.bytes).toBeGreaterThan(0);
    expect(c.bytes).toBeLessThan(BIG.length); // the big blob was not fetched
    const big = c.tree.find((e) => e.path === "assets/big.bin");
    expect(big).toMatchObject({ type: "blob" });
    expect(big?.size).toBeUndefined();
    expect(c.tree.find((e) => e.path === ".github")).toMatchObject({ type: "tree" });
    expect(readFileSync(join(cloneDir, ".github/CODEOWNERS"), "utf8")).toBe("* @contoso/web\n");
    expect(existsSync(join(cloneDir, "assets/big.bin"))).toBe(false);
    expect(existsSync(join(cloneDir, "escape-link"))).toBe(false);
    expect(cloneLog).toEqual([
      { sha: first, committedAt: "2026-01-02T03:04:05.000Z", authorEmail: "test@example.com" },
    ]);
  });

  test("without the server-side filter (Azure DevOps): files over the limit are still omitted", () => {
    const c = noFilter;
    expect(c.headSha).toBe(first);
    expect(readFileSync(join(noFilterDir, ".git/config"), "utf8")).not.toContain("partialclonefilter"); // no --filter
    expect(c.omittedBlobs).toBe(1);
    expect(c.tree.find((e) => e.path === "assets/big.bin")?.size).toBeUndefined();
    expect(c.tree.find((e) => e.path === "README.md")?.size).toBe(6);
    expect(existsSync(join(noFilterDir, "assets/big.bin"))).toBe(false);
    expect(readFileSync(join(noFilterDir, "AGENTS.md"), "utf8")).toBe("agents\n");
  });

  test("history: fetch --shallow-since deepens the clone to the window", () => {
    expect(histBefore.map((c) => c.sha)).toEqual([histLast]);
    expect(histAfter.map((c) => c.committedAt)).toEqual(["2026-11-01T00:00:00.000Z", "2026-06-01T00:00:00.000Z"]);
  });

  test("a fetch starts no background maintenance or gc in the clone", () => {
    // Off, git starts `git maintenance run --auto --detach` after a fetch: one more process (Windows), or one that
    // outlives the command and keeps working in the clone that collect deletes next (Linux).
    expect(fetchTrace).toContain("upload-pack");
    expect(fetchTrace).not.toMatch(/maintenance|\bgc\b/);
  });

  test("real runs refuse file:// (protocol.file.allow=never); the override is test-only", () => {
    expect(String(strict.error)).toMatch(/transport 'file' not allowed|not allowed/);
    expect(strict.value).toBeUndefined();
    expect(safetyConfig()).toContain("protocol.file.allow=never");
    expect(safetyConfig()).toEqual(
      expect.arrayContaining([
        "core.symlinks=false",
        "core.hooksPath=/dev/null",
        "protocol.allow=never",
        "submodule.recurse=false",
        "credential.helper=",
        "maintenance.auto=false",
        "gc.auto=0",
      ]),
    );
  });

  test("credentials go in env (http.<url>.extraHeader), never in the arguments or the URL", () => {
    const env = gitEnv(
      { url: "https://github.com/o/r.git", headers: { Authorization: "Basic c2VjcmV0" } },
      { PATH: "/bin", GIT_CONFIG_COUNT: "3", GIT_CONFIG_KEY_2: "x" },
    );
    expect(env).toMatchObject({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader",
      GIT_CONFIG_VALUE_0: "Authorization: Basic c2VjcmV0",
      GIT_TERMINAL_PROMPT: "0",
      GIT_LFS_SKIP_SMUDGE: "1",
    });
    expect(env.GIT_CONFIG_KEY_2).toBeUndefined();
    expect(safetyConfig().join(" ")).not.toContain("c2VjcmV0");
  });
});
