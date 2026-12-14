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
git("config", "maintenance.auto", "false"); // a commit starts no `git maintenance` process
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

const stderr: string[] = [];
async function cli(args: string[], script: Turn = reader, suffix = "abc123", interrupt?: AbortSignal) {
  const lines: string[] = [];
  let n = 0;
  stderr.length = 0;
  const code = await main(args, undefined, {
    home,
    harness: harness(script),
    env: {},
    stderr: { isTTY: false, write: (t: string) => stderr.push(t) },
    ...(interrupt ? { interrupt } : {}),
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

  test("the report folds the judged check in; progress goes to stderr as plain lines", async () => {
    const { code, text } = await cli(["judge", checkout, "--rejudge", "--out", out]);
    expect(code).toBe(0);
    // The deterministic and the judged checks in one report, with the level.
    expect(text).toMatch(/level/i);
    expect(text).toContain("agents-md.accurate");
    expect(text).toContain("agents-md.present");
    const progress = stderr.join("");
    expect(progress).toContain("running: reader");
    expect(progress).toContain("succeeded: reader");
    expect(progress).not.toContain("\x1b[");
  });

  test("Ctrl-C cancels the runs: no worktree is left, the check stays unknown, exit 130", async () => {
    const ctrlC = new AbortController();
    const lines: string[] = [];
    const code = await main(["judge", checkout, "--rejudge", "--out", join(root, "judge-cancel")], undefined, {
      home,
      env: {},
      stderr: { isTTY: false, write: () => true },
      interrupt: ctrlC.signal,
      out: (l) => lines.push(l),
      log: { debug() {}, info() {}, warn() {}, error() {} },
      harness: {
        name: "slow",
        async turn(t) {
          ctrlC.abort(); // the developer presses Ctrl-C while the agent works
          if (!t.signal.aborted) {
            await new Promise((stopped) => t.signal.addEventListener("abort", stopped, { once: true }));
          }
          return { ok: false, text: "", error: "cancelled" };
        },
      },
    });
    expect(code).toBe(130);
    expect(lines.join("\n")).toContain("cancelled: every run stopped");
    expect(lines.join("\n")).toMatch(/unknown\s+agents-md\.accurate/);
    expect(git("worktree", "list").split("\n")).toHaveLength(1);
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
  const notes = ["--notes", "Default owner: @contoso/platform"];

  test("the author's change becomes one commit on footing/<practice>-<id>; the checkout is not touched", async () => {
    turns.length = 0;
    const author: Turn = (t, input) => {
      expect(input).toMatchObject({ topic: "codeowners", ref: head, notes: "Default owner: @contoso/platform" });
      expect((input.checks as { checkId: string }[]).length).toBeGreaterThan(0);
      expect(t.prompt).toContain("The only files this change may create or replace: `.github/CODEOWNERS`.");
      mkdirSync(join(t.cwd, "repo", ".github"), { recursive: true });
      writeFileSync(join(t.cwd, "repo", ".github", "CODEOWNERS"), "* @contoso/platform\n");
      writeFileSync(join(t.cwd, "repo", "scratch.tmp"), "notes");
      writeFileSync(join(t.cwd, "repo", "README.md"), "# listed, but not in proposalPaths\n");
      return {
        title: "Add a CODEOWNERS file",
        explanation: "Reviews need an owner.",
        files: [
          { path: ".github/CODEOWNERS", reason: "names the reviewers" },
          { path: "README.md", reason: "not allowed" },
        ],
        stillToDo: ["Name owners for the docs."],
      };
    };
    const patch = join(root, "codeowners.patch");
    const { code, text } = await cli(
      ["propose", checkout, "--practice", "codeowners", ...notes, "--out", out, "--patch", patch],
      author,
    );
    expect(text).toContain("branch: footing/codeowners-abc123");
    expect(text).toContain("left out: scratch.tmp (not in proposalPaths)");
    expect(text).toContain("left out: README.md (not in proposalPaths)");
    expect(code).toBe(0);
    expect(turns[0]?.permissions.write).toBe(true);
    // The checkout: still at HEAD on main, nothing changed (one git process: each costs 100 ms or more when busy).
    expect(git("status", "--porcelain=v2", "--branch")).toBe(`# branch.oid ${head}\n# branch.head main`);
    expect(git("worktree", "list").split("\n")).toHaveLength(1);
    // One commit on the branch: its subject, its trailer, its one file.
    const commits = git("log", "--format=commit%n%s%n%b", "--name-only", `${head}..footing/codeowners-abc123`);
    expect(commits.match(/^commit$/gm)).toHaveLength(1);
    expect(commits).toStartWith("commit\nAdd a CODEOWNERS file\n");
    expect(commits).toContain("Generated-by: footing-proposer");
    expect(commits.split(/\n{2,}/).at(-1)).toBe(".github/CODEOWNERS");
    expect(readFileSync(join(out, "proposal.md"), "utf8")).toContain("- [ ] Name owners for the docs.");
    // --patch: the commit as `git format-patch`; an existing file is not overwritten.
    expect(readFileSync(patch, "utf8")).toContain("+* @contoso/platform");
  });

  test("--patch: an existing file is not overwritten", async () => {
    const patch = join(root, "existing.patch");
    writeFileSync(patch, "keep me\n");
    const again = await cli(
      ["propose", checkout, "--practice", "codeowners", ...notes, "--patch", patch],
      reader,
      "x1",
    );
    expect(again.code).toBe(2);
    expect(again.text).toContain("the file exists");
    expect(readFileSync(patch, "utf8")).toBe("keep me\n");
  });

  test("codeowners needs --notes that name the default owner", async () => {
    turns.length = 0;
    const none = await cli(["propose", checkout, "--practice", "codeowners"]);
    expect(none.code).toBe(2);
    expect(none.text).toContain("needs your input: --notes");
    const vague = await cli(["propose", checkout, "--practice", "codeowners", "--notes", "the platform team"]);
    expect(vague.code).toBe(2);
    expect(vague.text).toContain("must name the default owner");
    expect(turns).toHaveLength(0);
  });

  test("a CODEOWNERS with owners not from --notes is not committed", async () => {
    const r = await cli(
      ["propose", checkout, "--practice", "codeowners", ...notes, "--out", out],
      (t) => {
        mkdirSync(join(t.cwd, "repo", ".github"), { recursive: true });
        writeFileSync(join(t.cwd, "repo", ".github", "CODEOWNERS"), "* @contoso/platform\n/docs/ @someone-else\n");
        return { title: "Proposal", explanation: "Explained.", files: [{ path: ".github/CODEOWNERS", reason: "r" }] };
      },
      "own001",
    );
    expect(r.code).toBe(1);
    expect(r.text).toContain("rejected: CODEOWNERS: @someone-else not in --notes or the CODEOWNERS at HEAD");
    expect(git("branch", "--list", "footing/codeowners-own001")).toBe("");
  });

  // Each case is one full `footing propose` (about a second here), so each has its own test and its own 5 s budget.
  test("text checks: a file without a final new line is not committed", async () => {
    const suffix = "txt001";
    const r = await cli(
      ["propose", checkout, "--practice", "agents-md", "--force", "--out", out],
      (t) => {
        writeFileSync(join(t.cwd, "repo", "AGENTS.md"), "# Agents\n\nBuild: `bun install`.");
        return { title: "Proposal", explanation: "Explained.", files: [{ path: "AGENTS.md", reason: "r" }] };
      },
      suffix,
    );
    expect(r.code).toBe(1);
    expect(r.text).toContain("rejected: AGENTS.md: no new line at the end");
    expect(git("branch", "--list", `footing/agents-md-${suffix}`)).toBe("");
  });

  test("text checks: a file with control characters is not committed", async () => {
    const suffix = "txt002";
    const r = await cli(
      ["propose", checkout, "--practice", "agents-md", "--force", "--out", out],
      (t) => {
        writeFileSync(join(t.cwd, "repo", "AGENTS.md"), "# Agents\u0007\n");
        return { title: "Proposal", explanation: "Explained.", files: [{ path: "AGENTS.md", reason: "r" }] };
      },
      suffix,
    );
    expect(r.code).toBe(1);
    expect(r.text).toContain("rejected: AGENTS.md: control characters");
    expect(git("branch", "--list", `footing/agents-md-${suffix}`)).toBe("");
  });

  test("--runner docker: the copy is read-only, the agent gives the text and Footing writes it", async () => {
    turns.length = 0;
    const r = await cli(
      ["propose", checkout, "--practice", "agents-md", "--force", "--runner", "docker", "--out", out],
      (t) => {
        expect(t.prompt).toContain("Your copy is read-only");
        return {
          title: "Name the lint command",
          explanation: "AGENTS.md now names the lint command.",
          files: [
            {
              path: "./AGENTS.md",
              reason: "the lint command",
              content: "# Agents\n\nBuild: `bun install`. Test: `bun test`. Lint: `bun run lint`.\n",
            },
            { path: "evil.sh", reason: "not allowed", content: "rm -rf /\n" },
          ],
        };
      },
      "dock01",
    );
    expect(r.text).toContain("branch: footing/agents-md-dock01");
    expect(r.code).toBe(0);
    expect(turns[0]?.permissions.write).toBe(false);
    expect(git("show", "--name-only", "--format=%s", "footing/agents-md-dock01")).toBe(
      "Name the lint command\n\nAGENTS.md",
    );
    expect(git("show", "footing/agents-md-dock01:AGENTS.md")).toContain("Lint: `bun run lint`.");
  });

  test("a practice without proposalPaths is refused before any run", async () => {
    turns.length = 0;
    const r = await cli(["propose", checkout, "--practice", "automated-gates"]);
    expect(r.code).toBe(2);
    expect(r.text).toContain("has no proposalPaths");
    expect(turns).toHaveLength(0);
  });

  test("no change: no branch", async () => {
    const r = await cli(
      ["propose", checkout, "--practice", "codeowners", ...notes, "--force", "--out", out],
      () => ({ title: "Nothing to do", explanation: "Already fine.", files: [] }),
      "def456",
    );
    expect(r.code).toBe(0);
    expect(r.text).toContain("no change");
    expect(git("branch", "--list", "footing/codeowners-def456")).toBe("");
  });

  test("a run that does not finish leaves no branch", async () => {
    const r = await cli(
      ["propose", checkout, "--practice", "codeowners", ...notes, "--out", out],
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

describe("footing doctor and login: both runners", () => {
  const fakeExec = async (cmd: string[]) =>
    cmd[0] === "git"
      ? { code: 0, stdout: "git version 2.47.0\n", stderr: "" }
      : cmd[0] === "fake-copilot"
        ? { code: 0, stdout: "GitHub Copilot CLI 1.0.125\n", stderr: "" }
        : { code: 1, stdout: "", stderr: "not signed in" };
  const fakeDocker =
    (volume: boolean, calls: string[][] = []) =>
    async (args: string[]) => {
      calls.push(args);
      if (args[0] === "version") return { code: 0, stdout: "29.1.0 linux/amd64\n", stderr: "" };
      if (args[0] === "volume") return { code: volume ? 0 : 1, stdout: "", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };

  async function doctor(args: string[], env: Record<string, string>, volume: boolean) {
    const lines: string[] = [];
    const code = await main(["doctor", "--copilot", "fake-copilot", ...args], undefined, {
      home,
      env,
      exec: fakeExec,
      docker: fakeDocker(volume),
      out: (l) => lines.push(l),
    });
    return { code, text: lines.join("\n") };
  }

  test("the worktree runner is ready; the docker runner is checked too and suggested", async () => {
    const r = await doctor([], {}, true);
    expect(r.text).toContain("ok    copilot");
    expect(r.text).toContain("ok    docker         engine 29.1.0 linux/amd64");
    expect(r.text).toContain("footing-copilot-auth");
    expect(r.text).toContain("ready (runner worktree)");
    expect(r.text).toContain("tip: --runner docker");
    expect(r.code).toBe(0);
  });

  test("--runner docker without a login is not ready; a token in the environment is, and is never shown", async () => {
    const none = await doctor(["--runner", "docker"], {}, false);
    expect(none.code).toBe(1);
    expect(none.text).toContain("footing login --runner docker");
    const token = "ghu_doctorTokenValue000000000000000000";
    const withToken = await doctor(["--runner", "docker"], { COPILOT_GITHUB_TOKEN: token }, false);
    expect(withToken.code).toBe(0);
    expect(withToken.text).toContain("COPILOT_GITHUB_TOKEN is set");
    expect(withToken.text).not.toContain(token);
  });

  test("login --runner docker: the device-code login in the container, into the volume", async () => {
    const calls: string[][] = [];
    const lines: string[] = [];
    const code = await main(["login", "--runner", "docker", "--host", "https://github.com"], undefined, {
      home,
      env: {},
      docker: fakeDocker(false, calls),
      out: (l) => lines.push(l),
    });
    expect(code).toBe(0);
    const run = calls.find((c) => c[0] === "run") ?? [];
    expect(run).toContain("--read-only");
    expect(run.join(" ")).toContain("type=volume,source=footing-copilot-auth");
    expect(run.join(" ")).toContain("copilot login --device-code");
    expect(run).toContain("--host=https://github.com");
  });
});
