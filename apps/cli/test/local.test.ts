import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentHarness, callRunTool, type HarnessTurn } from "@footing/agent-run-local";
import { ASSETS_FILE, renderAssets } from "../../../scripts/embed-cli-assets.ts";
import { httpsUrl } from "../src/local/repo.ts";
import { main, VERSION } from "../src/main.ts";

// `footing judge` and `footing propose` on a git checkout that no config knows, with a scripted harness in place of the
// Copilot CLI: no network, no Copilot, no timers. The harness sets the outputs through the same tools the MCP server
// serves, and the author writes its change in the worktree the command made.

const root = mkdtempSync(join(tmpdir(), "footing-local-cli-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const home = join(root, "home");
const checkout = join(root, "sample");
mkdirSync(checkout);
const git = (...args: string[]) => execFileSync("git", args, { cwd: checkout, encoding: "utf8" }).trim();
git("init", "-q", "-b", "main");
git("config", "user.name", "t");
git("config", "user.email", "t@example.com");
git("config", "commit.gpgsign", "false");
writeFileSync(join(checkout, "AGENTS.md"), "# Agents\n\nBuild: `bun install`. Test: `bun test`.\n");
writeFileSync(join(checkout, "package.json"), JSON.stringify({ name: "sample", scripts: { test: "bun test" } }));
git("add", ".");
git("commit", "-q", "-m", "init");
const head = git("rev-parse", "HEAD");

const inputOf = (t: HarnessTurn): Record<string, unknown> => {
  const m = t.prompt.match(/checked against the input schema\):\n\n([\s\S]*?)\n\nDo the task now\./);
  if (!m?.[1]) throw new Error("no input in the prompt");
  return JSON.parse(m[1]);
};

type Turn = (t: HarnessTurn, input: Record<string, unknown>) => Record<string, unknown>;
const turns: HarnessTurn[] = [];
function harness(script: Turn): AgentHarness {
  return {
    name: "fake",
    async turn(t) {
      turns.push(t);
      const set = script(t, t.turn === 0 ? inputOf(t) : {});
      for (const [k, v] of Object.entries(set)) {
        const r = callRunTool(t.stateDir, `set_${k}`, { value: v });
        if (!r.ok) throw new Error(r.text);
      }
      return { ok: true, text: "done", usage: { provider: "github-copilot", model: "fake-1" } };
    },
  };
}

const reader: Turn = (t, input) => {
  // The worktree is at the input's commit, next to the staged pack.
  expect(readFileSync(join(t.cwd, "repo", "AGENTS.md"), "utf8")).toContain("bun test");
  expect(existsSync(join(t.cwd, "rulepack", "rulepacks", "footing-core", "pack.yaml"))).toBe(true);
  const [id, version] = String(input.rulePackId).split("@");
  return {
    commit: input.ref,
    rulePack: { id, version },
    results: [
      {
        checkId: "agents-md.accurate",
        rubric: "agents-md@1.0.0",
        criteria: ["commands-accurate", "stack-accurate", "actionable", "concise", "references-shared"].map((cid) => ({
          id: cid,
          score: 4,
          rationale: `${cid} holds`,
          quotes: ["Test: `bun test`."],
        })),
        summary: "Short and accurate.",
        suggestions: ["Name the lint command."],
      },
    ],
  };
};

async function cli(args: string[], script: Turn = reader, suffix = "abc123") {
  const lines: string[] = [];
  let n = 0;
  const code = await main(args, undefined, {
    home,
    harness: harness(script),
    out: (l) => lines.push(l),
    log: { debug() {}, info() {}, warn: (m) => lines.push(`warn ${m}`), error: (m) => lines.push(`error ${m}`) },
    newRunId: () => `run_t${++n}`,
    newSuffix: () => suffix,
  });
  return { code, text: lines.join("\n") };
}

describe("footing --version and the embedded assets", () => {
  test("--version prints the package version", async () => {
    const { code, text } = await cli(["--version"]);
    expect(code).toBe(0);
    expect(text).toBe(`footing ${VERSION}`);
  });

  test("the embedded agent definitions and rule packs match the repository (bun run embed)", () => {
    expect(readFileSync(ASSETS_FILE, "utf8").replaceAll("\r\n", "\n")).toBe(renderAssets());
  });

  test("a remote's identity is its https URL, without credentials", () => {
    expect(httpsUrl("git@github.com:o/r.git")).toBe("https://github.com/o/r.git");
    expect(httpsUrl("git@ssh.dev.azure.com:v3/org/proj/repo")).toBe("https://dev.azure.com/org/proj/_git/repo");
    expect(httpsUrl("https://user:secret@dev.azure.com/org/proj/_git/repo")).toBe(
      "https://dev.azure.com/org/proj/_git/repo",
    );
  });
});

describe("footing judge <path>", () => {
  const out = join(root, "judge-out");

  test("grades the last commit with one reader run and saves the results", async () => {
    turns.length = 0;
    const { code, text } = await cli(["judge", checkout, "--out", out]);
    expect(text).toContain("pass    agents-md.accurate  score 1");
    expect(text).toContain("- Name the lint command.");
    expect(text).toContain("run_t1 succeeded github-copilot/fake-1");
    expect(code).toBe(0);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.permissions).toEqual({ write: false, shell: false });
    const input = inputOf(turns[0] as HarnessTurn);
    expect(input.ref).toBe(head);
    expect(String(input.repoUrl)).toStartWith("file://");
    const saved = JSON.parse(readFileSync(join(out, "judgments.json"), "utf8"));
    expect(saved.repo.commit).toBe(head);
    expect(saved.judged[0]).toMatchObject({ checkId: "agents-md.accurate", status: "pass" });
    expect(readFileSync(join(out, "judge.md"), "utf8")).toContain("## agents-md.accurate: pass (score 1)");
    // The detached worktree is gone; the checkout is untouched.
    expect(git("worktree", "list").split("\n")).toHaveLength(1);
    expect(git("status", "--porcelain")).toBe("");
  });

  test("the same commit again comes from the cache: no run", async () => {
    turns.length = 0;
    const { code, text } = await cli(["judge", checkout, "--out", out]);
    expect(code).toBe(0);
    expect(text).toContain("(cached)");
    expect(turns).toHaveLength(0);
  });

  test("--practice limits the judge to one practice; an unknown one is refused", async () => {
    const r = await cli(["judge", checkout, "--practice", "codeowners", "--out", out]);
    expect(r.text).toContain("practice codeowners has no judged check");
    const bad = await cli(["judge", checkout, "--practice", "nope"]);
    expect(bad.code).toBe(2);
    expect(bad.text).toContain("unknown practice");
  });

  test("--runner sand is not there yet", async () => {
    const r = await cli(["judge", checkout, "--runner", "sand"]);
    expect(r.code).toBe(1);
    expect(r.text).toContain("not available yet");
  });

  test("a folder that is not a git repository", async () => {
    const r = await cli(["judge", home]);
    expect(r.code).toBe(1);
    expect(r.text).toContain("not in a git repository");
  });
});

describe("footing propose <path> --practice", () => {
  const out = join(root, "propose-out");

  test("the author's change becomes one commit on footing/<practice>-<id>; the checkout is not touched", async () => {
    turns.length = 0;
    const author: Turn = (t, input) => {
      expect(input).toMatchObject({ topic: "codeowners", ref: head });
      expect((input.checks as { checkId: string }[]).length).toBeGreaterThan(0);
      mkdirSync(join(t.cwd, "repo", ".github"), { recursive: true });
      writeFileSync(join(t.cwd, "repo", ".github", "CODEOWNERS"), "* @TODO-owner\n");
      writeFileSync(join(t.cwd, "repo", "scratch.tmp"), "notes");
      return {
        title: "Add a CODEOWNERS file",
        explanation: "Reviews need an owner; the owner is left as a TODO.",
        files: [{ path: ".github/CODEOWNERS", reason: "names the reviewers" }],
        stillToDo: ["Replace @TODO-owner with the owning team."],
      };
    };
    const { code, text } = await cli(["propose", checkout, "--practice", "codeowners", "--out", out], author);
    expect(text).toContain("branch: footing/codeowners-abc123");
    expect(text).toContain("left out (changed, but not in the agent's files): scratch.tmp");
    expect(code).toBe(0);
    expect(turns[0]?.permissions.write).toBe(true);
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(git("status", "--porcelain")).toBe("");
    expect(git("worktree", "list").split("\n")).toHaveLength(1);
    expect(git("rev-list", "--count", `${head}..footing/codeowners-abc123`)).toBe("1");
    expect(git("show", "--name-only", "--format=%s", "footing/codeowners-abc123")).toBe(
      "Add a CODEOWNERS file\n\n.github/CODEOWNERS",
    );
    expect(git("log", "-1", "--format=%b", "footing/codeowners-abc123")).toContain("Generated-by: footing-proposer");
    expect(readFileSync(join(out, "proposal.md"), "utf8")).toContain("- [ ] Replace @TODO-owner");
  });

  test("no change: no branch", async () => {
    const r = await cli(
      ["propose", checkout, "--practice", "codeowners", "--force", "--out", out],
      () => ({ title: "Nothing to do", explanation: "Already fine.", files: [] }),
      "def456",
    );
    expect(r.code).toBe(0);
    expect(r.text).toContain("no change");
    expect(git("branch", "--list", "footing/codeowners-def456")).toBe("");
  });

  test("a run that does not finish leaves no branch", async () => {
    const r = await cli(
      ["propose", checkout, "--practice", "codeowners", "--out", out],
      (t) => {
        writeFileSync(join(t.cwd, "repo", "half.txt"), "x");
        return {};
      },
      "0dd000",
    );
    expect(r.code).toBe(1);
    expect(r.text).toContain("did not finish");
    expect(git("branch", "--list", "footing/codeowners-0dd000")).toBe("");
  });

  test("--practice is required", async () => {
    const r = await cli(["propose", checkout]);
    expect(r.code).toBe(2);
    expect(r.text).toContain("propose needs --practice");
  });
});
