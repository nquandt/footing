import { describe, expect, test } from "bun:test";
import { checkProposal, checkSecrets, modeTree, pathPolicy, type Topic, unifiedDiff } from "../src/index.ts";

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
    expect(invented.problems).toEqual([
      "CODEOWNERS: @someone-else not in the notes, the answers or the CODEOWNERS at HEAD",
    ]);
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

describe("pathPolicy without proposalPaths (a Draft from any finding)", () => {
  const open = topic({ id: "readme", proposalPaths: undefined });
  const head = modeTree([
    { path: "README.md", type: "blob" },
    { path: "docs", type: "tree" },
    { path: "docs/guide.md", type: "blob" },
    { path: "link", type: "blob", mode: "120000" },
    { path: "vendor", type: "blob", mode: "160000" },
    { path: "notes.txt", type: "blob" },
  ]);
  const why = (p: string) => pathPolicy(open, head).why(p);

  test("the agent chooses: any regular text path, new or at the base", () => {
    expect(pathPolicy(open, head).listed).toBeNull();
    for (const p of ["README.md", "docs/guide.md", "docs/new/setup.md", "src/app.ts", ".editorconfig"])
      expect(why(p)).toBeNull();
  });

  test("refuses paths outside the repository or inside .git", () => {
    expect(why("/etc/passwd")).toBe("not a repo-relative path");
    expect(why("C:/x.txt")).toBe("not a repo-relative path");
    expect(why("../outside")).toContain("`..`");
    expect(why("docs/./x.md")).toContain("`.`");
    expect(why("docs//x.md")).toContain("empty");
    expect(why(".git/config")).toBe("inside .git");
    expect(why("sub/.GIT/hooks/pre-commit")).toBe("inside .git");
  });

  test("refuses CI, code owners and .gitmodules unless the practice lists them", () => {
    expect(why(".github/workflows/ci.yml")).toContain("a CI workflow");
    expect(why(".github/actions/setup/action.yml")).toContain("a CI workflow");
    expect(why("azure-pipelines.yml")).toContain("a CI pipeline");
    expect(why("build/azure-pipelines.release.yaml")).toContain("a CI pipeline");
    expect(why(".azure-pipelines/ci.yml")).toContain("a CI pipeline");
    expect(why(".gitlab-ci.yml")).toContain("a CI pipeline");
    expect(why("CODEOWNERS")).toContain("a code owners file");
    expect(why(".github/CODEOWNERS")).toContain("a code owners file");
    expect(why(".gitmodules")).toContain("a Git file");
    const listed = topic({ id: "ci", proposalPaths: [".github/workflows/ci.yml"] });
    expect(pathPolicy(listed, head).why(".github/workflows/ci.yml")).toBeNull();
    expect(pathPolicy(listed, head).why("README.md")).toContain("not one of the files this practice may change");
  });

  test("refuses a link, a submodule, a file in the way and a case-only clash", () => {
    expect(why("link")).toContain("not a regular file");
    expect(why("vendor")).toContain("not a regular file");
    expect(why("notes.txt/x.md")).toBe("notes.txt is not a folder at the base");
    expect(why("readme.md")).toBe("differs only in case from README.md at the base");
    expect(why("Docs/x.md")).toBe("differs only in case from docs at the base");
  });

  test("checkProposal: open paths pass with the same checks and limits", async () => {
    const r = await checkProposal({
      topic: open,
      tree: head,
      files: [
        { path: "docs/setup.md", reason: "r", content: "# Setup\n" },
        { path: ".github/workflows/ci.yml", reason: "the README said so", content: "on: push\n" },
      ],
      notes: "",
      before: base({}),
    });
    expect(r.problems).toEqual([]);
    expect(r.files.map((f) => f.path)).toEqual(["docs/setup.md"]);
    expect(r.leftOut.map((l) => l.path)).toEqual([".github/workflows/ci.yml"]);

    const many = await checkProposal({
      topic: open,
      tree: head,
      files: Array.from({ length: 21 }, (_, i) => ({ path: `f${i}.md`, reason: "r", content: "x\n" })),
      notes: "",
      before: base({}),
    });
    expect(many.problems).toEqual(["21 files, more than 20"]);
    expect(many.files).toEqual([]);

    const secret = await checkProposal({
      topic: open,
      tree: head,
      files: [{ path: "src/config.ts", reason: "r", content: `const k = "AKIA${"A".repeat(16)}";\n` }],
      notes: "",
      before: base({}),
    });
    expect(secret.problems[0]).toContain("an AWS access key");
  });
});
