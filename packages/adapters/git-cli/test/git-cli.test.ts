import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitCliClient, gitEnv, safetyConfig } from "../src/index.ts";
import { bareRepo, pushCommit } from "../testing/index.ts";

// A real local bare repo, cloned through file:// with the test-only override. No network.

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

describe("git-cli adapter", () => {
  test("ls-remote: the branch head, the remote HEAD when no branch is given, and an empty repo", async () => {
    expect(await git.lsRemoteHead(remote, "main")).toEqual({ branch: "main", sha: first });
    expect(await git.lsRemoteHead(remote, null)).toEqual({ branch: "main", sha: first });
    expect(await git.lsRemoteHead(remote, "gone")).toEqual({ branch: "main", sha: first });
    expect((await git.lsRemoteHead({ url: empty.url, headers: {} }, "main")).sha).toBeNull();
  });

  test("shallow clone: blob limit, no symlinks, tree lists the omitted file", async () => {
    const dir = join(root, "clone-1");
    const c = await git.shallowClone(remote, dir, { branch: "main", blobLimitBytes: 512 * 1024 });
    expect(c.headSha).toBe(first);
    expect(c.committedAt).toBe("2026-01-02T03:04:05.000Z");
    expect(c.omittedBlobs).toBe(1);
    expect(c.bytes).toBeGreaterThan(0);
    expect(c.bytes).toBeLessThan(BIG.length); // the big blob was not fetched
    const big = c.tree.find((e) => e.path === "assets/big.bin");
    expect(big).toMatchObject({ type: "blob" });
    expect(big?.size).toBeUndefined();
    expect(c.tree.find((e) => e.path === ".github")).toMatchObject({ type: "tree" });
    expect(readFileSync(join(dir, ".github/CODEOWNERS"), "utf8")).toBe("* @contoso/web\n");
    expect(existsSync(join(dir, "assets/big.bin"))).toBe(false);
    expect(existsSync(join(dir, "escape-link"))).toBe(false);
    expect(await git.log(dir)).toEqual([
      { sha: first, committedAt: "2026-01-02T03:04:05.000Z", authorEmail: "test@example.com" },
    ]);
  });

  test("without the server-side filter (Azure DevOps): files over the limit are still omitted", async () => {
    const dir = join(root, "clone-nofilter");
    const c = await git.shallowClone({ ...remote, blobLimitFilter: false }, dir, {
      branch: "main",
      blobLimitBytes: 512 * 1024,
    });
    expect(c.headSha).toBe(first);
    expect(readFileSync(join(dir, ".git/config"), "utf8")).not.toContain("partialclonefilter"); // no --filter sent
    expect(c.omittedBlobs).toBe(1);
    expect(c.tree.find((e) => e.path === "assets/big.bin")?.size).toBeUndefined();
    expect(c.tree.find((e) => e.path === "README.md")?.size).toBe(6);
    expect(existsSync(join(dir, "assets/big.bin"))).toBe(false);
    expect(readFileSync(join(dir, "AGENTS.md"), "utf8")).toBe("agents\n");
  });

  test("history: fetch --shallow-since deepens the clone to the window", async () => {
    const h = bareRepo(root, "hist");
    pushCommit(root, h.dir, { "a.txt": "1" }, { date: "2025-01-01T00:00:00Z" });
    pushCommit(root, h.dir, { "a.txt": "2" }, { date: "2026-06-01T00:00:00Z" });
    const last = pushCommit(root, h.dir, { "a.txt": "3" }, { date: "2026-11-01T00:00:00Z" });
    const r = { url: h.url, headers: {} };
    const dir = join(root, "clone-hist");
    await git.shallowClone(r, dir, { branch: "main", blobLimitBytes: 1024 });
    expect((await git.log(dir)).map((c) => c.sha)).toEqual([last]);
    await git.fetchHistory(r, dir, { branch: "main", since: new Date("2026-03-01T00:00:00Z") });
    const commits = await git.log(dir, { since: new Date("2026-03-01T00:00:00Z") });
    expect(commits.map((c) => c.committedAt)).toEqual(["2026-11-01T00:00:00.000Z", "2026-06-01T00:00:00.000Z"]);
  });

  test("real runs refuse file:// (protocol.file.allow=never); the override is test-only", async () => {
    const strict = gitCliClient();
    await expect(strict.lsRemoteHead(remote, "main")).rejects.toThrow(/transport 'file' not allowed|not allowed/);
    expect(safetyConfig()).toContain("protocol.file.allow=never");
    expect(safetyConfig()).toEqual(
      expect.arrayContaining([
        "core.symlinks=false",
        "core.hooksPath=/dev/null",
        "protocol.allow=never",
        "submodule.recurse=false",
        "credential.helper=",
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
