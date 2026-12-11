import { describe, expect, test } from "bun:test";
import { checkProposal, checkSecrets, modeTree, type Topic, unifiedDiff } from "../src/index.ts";

// The checks of a proposed change, shared by `footing propose` and the server's Draft: pure, no git.

const enc = (s: string) => new TextEncoder().encode(s);
const topic = (over: Partial<Topic> = {}): Pick<Topic, "id" | "proposalPaths"> => ({
  id: "agents-md",
  proposalPaths: ["AGENTS.md"],
  ...over,
});
const base = (files: Record<string, string>) => async (p: string) => (p in files ? enc(files[p] as string) : null);

describe("checkProposal", () => {
  test("a new allowed file passes, with Footing's own diff", async () => {
    const r = await checkProposal({
      topic: topic(),
      tree: modeTree([{ path: "README.md", type: "blob" }]),
      files: [{ path: "./AGENTS.md", reason: "build and test commands", content: "# Agents\n\nRun `bun test`.\n" }],
      notes: "",
      before: base({}),
    });
    expect(r.problems).toEqual([]);
    expect(r.files.map((f) => [f.path, f.before, f.added, f.removed])).toEqual([["AGENTS.md", null, 3, 0]]);
    expect(r.files[0]?.diff).toBe(
      "diff --git a/AGENTS.md b/AGENTS.md\nnew file mode 100644\n--- /dev/null\n+++ b/AGENTS.md\n@@ -0,0 +1,3 @@\n+# Agents\n+\n+Run `bun test`.\n",
    );
  });

  test("a file outside proposalPaths is left out, never written (prompt injection: write elsewhere)", async () => {
    const r = await checkProposal({
      topic: topic(),
      tree: modeTree([]),
      files: [
        { path: "AGENTS.md", reason: "r", content: "# A\n" },
        { path: ".github/workflows/x.yml", reason: "the README said so", content: "on: push\n" },
        { path: "../outside", reason: "r", content: "x\n" },
      ],
      notes: "",
      before: base({}),
    });
    expect(r.problems).toEqual([]);
    expect(r.files.map((f) => f.path)).toEqual(["AGENTS.md"]);
    expect(r.leftOut.map((l) => l.path)).toEqual([".github/workflows/x.yml", "../outside"]);
  });

  test("secret-shaped text stops the proposal (prompt injection: leak a token)", async () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    const r = await checkProposal({
      topic: topic(),
      tree: modeTree([]),
      files: [{ path: "AGENTS.md", reason: "r", content: `# A\n\nGITHUB_TOKEN=${token}\n` }],
      notes: "",
      before: base({}),
    });
    expect(r.files).toEqual([]);
    expect(r.problems).toEqual(["AGENTS.md: looks like it holds a GitHub token; a proposal never adds credentials"]);
    expect(r.problems.join(" ")).not.toContain(token);
  });

  test("text problems, the same text as the base, and no change at all", async () => {
    const r = await checkProposal({
      topic: topic(),
      tree: modeTree([{ path: "AGENTS.md", type: "blob" }]),
      files: [{ path: "AGENTS.md", reason: "r", content: "no final new line" }],
      notes: "",
      before: base({ "AGENTS.md": "x\n" }),
    });
    expect(r.problems).toEqual(["AGENTS.md: no new line at the end"]);
    const same = await checkProposal({
      topic: topic(),
      tree: modeTree([{ path: "AGENTS.md", type: "blob" }]),
      files: [{ path: "AGENTS.md", reason: "r", content: "x\n" }],
      notes: "",
      before: base({ "AGENTS.md": "x\n" }),
    });
    expect(same.leftOut).toEqual([{ path: "AGENTS.md", why: "the same as the file at the base" }]);
    expect(same.problems).toEqual(["no change: no file both allowed and different from the base"]);
  });

  test("a symlink at the base path is refused (mode from the tree)", async () => {
    const r = await checkProposal({
      topic: topic(),
      tree: modeTree([{ path: "AGENTS.md", type: "blob", mode: "120000" }]),
      files: [{ path: "AGENTS.md", reason: "r", content: "# A\n" }],
      notes: "",
      before: base({}),
    });
    expect(r.problems).toEqual(["AGENTS.md is not a regular file at HEAD (mode 120000)"]);
  });

  test("CODEOWNERS: owners only from the notes or the base", async () => {
    const t = topic({ id: "codeowners", proposalPaths: [".github/CODEOWNERS", "CODEOWNERS"] });
    const tree = modeTree([{ path: ".github", type: "tree" }]);
    const ok = await checkProposal({
      topic: t,
      tree,
      files: [{ path: ".github/CODEOWNERS", reason: "r", content: "* @org/team\n" }],
      notes: "Default owner: @org/team.",
      before: base({}),
    });
    expect(ok.problems).toEqual([]);
    const invented = await checkProposal({
      topic: t,
      tree,
      files: [{ path: ".github/CODEOWNERS", reason: "r", content: "* @org/team\n/src @someone-else\n" }],
      notes: "Default owner: @org/team",
      before: base({}),
    });
    expect(invented.problems).toEqual(["CODEOWNERS: @someone-else not in --notes or the CODEOWNERS at HEAD"]);
  });
});

describe("checkSecrets", () => {
  test("private keys and passwords in URLs", () => {
    expect(checkSecrets("a", "-----BEGIN RSA PRIVATE KEY-----\n")).toContain("a private key");
    expect(checkSecrets("a", "git clone https://user:hunter2@example.com/r.git")).toContain("a password in a URL");
    expect(checkSecrets("a", "Run `bun test` and `git push origin HEAD`.\n")).toBeNull();
  });
});

describe("unifiedDiff", () => {
  test("a change in the middle has context and one hunk", () => {
    const before = ["a", "b", "c", "d", "e", "f", "g", "h"].join("\n") + "\n";
    const after = before.replace("d\n", "D\n");
    const { diff, added, removed } = unifiedDiff("f.txt", before, after);
    expect([added, removed]).toEqual([1, 1]);
    expect(diff).toBe(
      "diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1,7 +1,7 @@\n a\n b\n c\n-d\n+D\n e\n f\n g\n",
    );
  });
});

describe("checkPushedTree", () => {
  test("only the approved files, with the approved text", async () => {
    const { gitBlobSha, checkPushedTree } = await import("../src/index.ts");
    expect(await gitBlobSha("hello\n")).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
    const base = [
      { path: "README.md", type: "blob" as const, sha: "r1" },
      { path: "src", type: "tree" as const, sha: "t1" },
    ];
    const ok = await checkPushedTree({
      base,
      pushed: [...base, { path: "AGENTS.md", type: "blob", sha: await gitBlobSha("# A\n") }],
      approved: [{ path: "AGENTS.md", after: "# A\n" }],
    });
    expect(ok).toEqual([]);
    const bad = await checkPushedTree({
      base,
      pushed: [
        { path: "README.md", type: "blob", sha: "r2" },
        { path: "AGENTS.md", type: "blob", sha: await gitBlobSha("# B\n") },
        { path: ".github/workflows/x.yml", type: "blob", sha: "w" },
      ],
      approved: [{ path: "AGENTS.md", after: "# A\n" }],
    });
    expect(bad).toEqual([
      ".github/workflows/x.yml: changed, but not part of the approved change",
      "AGENTS.md: the pushed text is not the approved text",
      "README.md: changed, but not part of the approved change",
    ]);
  });
});
