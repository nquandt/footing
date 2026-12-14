import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixedClock, silentLogger } from "@footing/ports";
import { checkConnectorContract } from "@footing/ports/testing";
import { localConnector, localRepoPath } from "../src/index.ts";

const dirs: string[] = [];
function repoDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "footing-local-"));
  dirs.push(dir);
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(join(dir, p, ".."), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  return dir;
}
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const ctx = {
  connectionId: "local-test",
  credentialRef: null,
  secrets: { get: async () => null },
  http: { fetch: () => Promise.reject(new Error("no network")) },
  clock: fixedClock("2026-12-08T10:00:00Z"),
  log: silentLogger,
};

async function all<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

describe("local connector", () => {
  test("one directory is one repo; tree skips .git and node_modules; reads stay inside the root", async () => {
    const dir = repoDir({ "AGENTS.md": "# a", "src/x.ts": "x", "node_modules/y/index.js": "y" });
    const connector = localConnector.create({ path: dir }, ctx);
    const [ns] = await all(connector.discoverNamespaces());
    const [repo] = await all(connector.listRepositories(ns as never));
    expect(repo?.path).toBe(localRepoPath(dir));
    const ref = {
      connectionId: "local-test",
      key: "k",
      externalId: dir,
      name: "x",
      path: repo?.path ?? "",
      defaultBranch: null,
      namespace: ns as never,
    };
    const tree = await connector.content?.tree(ref, "HEAD");
    expect(tree?.map((e) => e.path)).toEqual(["AGENTS.md", "src", "src/x.ts"]);
    expect(await connector.content?.read(ref, "HEAD", "../../etc/passwd")).toBeNull();
    expect(await checkConnectorContract(connector, { missingPath: "missing.md" })).toEqual([]);
  });

  test("not a git work tree: last change is unavailable", async () => {
    const dir = repoDir({ "README.md": "x" });
    const facts = await localConnector.create({ path: dir }, ctx).collectPlatformFacts({} as never);
    expect(facts.find((f) => f.key === "git.default_branch.last_commit_at")).toEqual({
      key: "git.default_branch.last_commit_at",
      value: null,
      confidence: "unavailable",
    });
  });

  test("git work tree: branch, head sha and last commit date", async () => {
    const dir = repoDir({ "README.md": "x" });
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
      GIT_COMMITTER_DATE: "2026-11-01T12:00:00Z",
      GIT_AUTHOR_DATE: "2026-11-01T12:00:00Z",
    };
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env, stdio: "ignore" });
    git("init", "-q", "-b", "main");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    const facts = Object.fromEntries(
      (await localConnector.create({ path: dir }, ctx).collectPlatformFacts({} as never)).map((f) => [f.key, f.value]),
    );
    expect(facts["git.default_branch"]).toBe("main");
    expect(facts["git.default_branch.last_commit_at"]).toBe("2026-11-01T12:00:00.000Z");
    expect(String(facts["git.default_branch.head_sha"])).toMatch(/^[0-9a-f]{40}$/);
    // A detached HEAD names no branch; the commit stays.
    git("checkout", "-q", "--detach");
    const detached = await localConnector.create({ path: dir }, ctx).collectPlatformFacts({} as never);
    expect(detached.find((f) => f.key === "git.default_branch")).toBeUndefined();
    expect(detached.find((f) => f.key === "git.default_branch.head_sha")?.value).toBe(
      facts["git.default_branch.head_sha"],
    );
  });

  test("git work tree with no commit yet: the branch, no head sha", async () => {
    const dir = repoDir({ "README.md": "x" });
    execFileSync("git", ["init", "-q", "-b", "trunk"], { cwd: dir, stdio: "ignore" });
    const facts = await localConnector.create({ path: dir }, ctx).collectPlatformFacts({} as never);
    expect(facts.find((f) => f.key === "git.default_branch")?.value).toBe("trunk");
    expect(facts.find((f) => f.key === "git.default_branch.head_sha")).toBeUndefined();
    expect(facts.find((f) => f.key === "git.default_branch.last_commit_at")?.confidence).toBe("unavailable");
  });
});
