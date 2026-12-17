import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentHarness, callRunTool, type HarnessTurn } from "@footing/agent-run-local";
import { ASSETS_FILE, renderAssets } from "../../../scripts/embed-cli-assets.ts";
import { httpsUrl } from "../src/local/repo.ts";
import { main, VERSION } from "../src/main.ts";
import { type FakeGit, fakeGit } from "./fake-git.ts";

// `footing judge` and `footing propose` on a git checkout that no config knows, with a scripted harness in place of the
// Copilot CLI: no network, no Copilot, no timers. The harness sets the outputs through the same tools the MCP server
// serves, and the author writes its change in the worktree the command made.
//
// One git process costs 0.1 to 1.5 s on a busy Windows computer, and a test has 5 s. So most tests run the commands
// over a fake git (fake-git.ts, behind the `exec` seam): no process at all. Three commands run real git end to end,
// each in a copy of its own of a repository made once below. They run when the file loads, at once and outside any
// test's time, and their tests check what they left: how fast the computer is decides nothing.

const root = mkdtempSync(join(tmpdir(), "footing-local-cli-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let folders = 0;
/** A new folder of the test's own. */
const fresh = (name: string) => join(root, `${name}-${++folders}`);

const FILES = {
  "AGENTS.md": "# Agents\n\nBuild: `bun install`. Test: `bun test`.\n",
  "package.json": JSON.stringify({ name: "sample", scripts: { test: "bun test" } }),
};

// The real repository: three git processes, once, when the file loads.
const template = join(root, "template");
mkdirSync(template);
for (const [p, text] of Object.entries(FILES)) writeFileSync(join(template, p), text);
const gitIn = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
gitIn(template, "init", "-q", "-b", "main");
// The config as text (no process): a commit starts no `git maintenance` process.
appendFileSync(
  join(template, ".git", "config"),
  "[user]\n\tname = t\n\temail = t@example.com\n[commit]\n\tgpgsign = false\n[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n",
);
gitIn(template, "add", ".");
gitIn(template, "commit", "-q", "-m", "init");
const realHead = readFileSync(join(template, ".git", "refs", "heads", "main"), "utf8").trim();

/** A copy of the real repository, with a Footing home, for one test. */
function realCheckout() {
  const dir = fresh("real");
  const checkout = join(dir, "sample");
  cpSync(template, checkout, { recursive: true });
  return { checkout, home: join(dir, "home"), dir };
}
/** git in `cwd`, without blocking: the checks of one test run at once. */
async function gitAsync(cwd: string, ...args: string[]): Promise<string> {
  const p = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  if (code !== 0) throw new Error(`git ${args.join(" ")}: exit ${code}`);
  return out.trim();
}
/** The worktrees git keeps for the checkout, read from disk (no process). */
const worktreesOf = (checkout: string) => {
  const dir = join(checkout, ".git", "worktrees");
  return existsSync(dir) ? readdirSync(dir) : [];
};

/** A checkout over the fake git, with a Footing home, for one test. */
function fakeCheckout(): { git: FakeGit; checkout: string; home: string; dir: string } {
  const dir = fresh("fake");
  const checkout = join(dir, "sample");
  return { git: fakeGit(checkout, FILES), checkout, home: join(dir, "home"), dir };
}

const inputOf = (t: HarnessTurn): Record<string, unknown> => {
  const m = t.prompt.match(/checked against the input schema\):\n\n([\s\S]*?)\n\nDo the task now\./);
  if (!m?.[1]) throw new Error("no input in the prompt");
  return JSON.parse(m[1]);
};

type Turn = (t: HarnessTurn, input: Record<string, unknown>) => Record<string, unknown>;
function harness(turns: HarnessTurn[], script: Turn): AgentHarness {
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

interface CliOptions {
  home: string;
  /** The fake git; none: real git. */
  git?: FakeGit;
  script?: Turn;
  suffix?: string;
  cwd?: string;
}
async function cli(args: string[], o: CliOptions) {
  const cwd = o.cwd ?? fresh("cwd");
  mkdirSync(cwd, { recursive: true });
  const lines: string[] = [];
  const stderr: string[] = [];
  const turns: HarnessTurn[] = [];
  let n = 0;
  const code = await main(args, undefined, {
    home: o.home,
    cwd,
    harness: harness(turns, o.script ?? reader),
    env: {},
    stderr: { isTTY: false, write: (t: string) => stderr.push(t) },
    out: (l) => lines.push(l),
    log: { debug() {}, info() {}, warn: (m) => lines.push(`warn ${m}`), error: (m) => lines.push(`error ${m}`) },
    newRunId: () => `run_t${++n}`,
    newSuffix: () => o.suffix ?? "abc123",
    ...(o.git ? { exec: o.git.exec } : {}),
  });
  return { code, text: lines.join("\n"), stderr: stderr.join(""), turns };
}

const notes = ["--notes", "Default owner: @contoso/platform"];

/** What one of the real-git runs below gave, or how it failed: its test reports it. */
async function settle<T>(run: () => Promise<T>): Promise<() => T> {
  try {
    const value = await run();
    return () => value;
  } catch (err) {
    return () => {
      throw err;
    };
  }
}

/** footing judge on real git, and the checkout after it. */
async function realJudge() {
  const { checkout, home, dir } = realCheckout();
  const out = join(dir, "judge-out");
  const r = await cli(["judge", checkout, "--out", out], { home });
  const status = await gitAsync(checkout, "status", "--porcelain");
  return { ...r, out, worktrees: worktreesOf(checkout), status };
}

/** footing propose on real git (the author changes three files and lists two), and the checkout after it. */
async function realPropose() {
  const { checkout, home, dir } = realCheckout();
  const out = join(dir, "propose-out");
  let seen: { input: Record<string, unknown>; prompt: string } | undefined;
  const author: Turn = (t, input) => {
    seen = { input, prompt: t.prompt };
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
  const patch = join(dir, "codeowners.patch");
  const r = await cli(["propose", checkout, "--practice", "codeowners", ...notes, "--out", out, "--patch", patch], {
    home,
    script: author,
  });
  const [status, commits] = await Promise.all([
    // The checkout: still at HEAD on main, nothing changed.
    gitAsync(checkout, "status", "--porcelain=v2", "--branch"),
    // The commits on the branch: subject, trailer, files.
    gitAsync(checkout, "log", "--format=commit%n%s%n%b", "--name-only", `${realHead}..footing/codeowners-abc123`),
  ]);
  return { ...r, seen, out, patch, worktrees: worktreesOf(checkout), status, commits };
}

/** footing propose on real git, refused at the CODEOWNERS check, and the branches after it. */
async function realRefusal() {
  const { checkout, home, dir } = realCheckout();
  const r = await cli(["propose", checkout, "--practice", "codeowners", ...notes, "--out", join(dir, "out")], {
    home,
    suffix: "own001",
    script: (t) => {
      mkdirSync(join(t.cwd, "repo", ".github"), { recursive: true });
      writeFileSync(join(t.cwd, "repo", ".github", "CODEOWNERS"), "* @contoso/platform\n/docs/ @someone-else\n");
      return { title: "Proposal", explanation: "Explained.", files: [{ path: ".github/CODEOWNERS", reason: "r" }] };
    },
  });
  const branches = await gitAsync(checkout, "for-each-ref", "--format=%(refname)", "refs/heads/");
  return { ...r, worktrees: worktreesOf(checkout), branches };
}

const [realJudged, realProposed, realRefused] = await Promise.all([
  settle(realJudge),
  settle(realPropose),
  settle(realRefusal),
]);

describe("footing --version and the embedded assets", () => {
  test("--version prints the package version", async () => {
    const { code, text } = await cli(["--version"], { home: fresh("home") });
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
  test("ignores a config in process.cwd() and stores the database in the test home", async () => {
    const { git, checkout, home } = fakeCheckout();
    const processCwd = process.cwd();
    const configCwd = fresh("config-cwd");
    const otherDb = join(configCwd, "other.db");
    mkdirSync(configCwd, { recursive: true });
    writeFileSync(join(configCwd, "footing.config.yaml"), `store:\n  path: ${JSON.stringify(otherDb)}\n`);
    process.chdir(configCwd);
    try {
      const result = await cli(["judge", checkout], { home, git });
      expect(result.code).toBe(0);
      expect(existsSync(join(home, "footing.db"))).toBe(true);
      expect(existsSync(otherDb)).toBe(false);
    } finally {
      process.chdir(processCwd);
    }
  });

  test("real git: grades the last commit with one reader run, saves the results, leaves the checkout as it was", () => {
    const { code, text, stderr, turns, out, worktrees, status } = realJudged();
    expect(text).toContain("pass    agents-md.accurate  score 1");
    expect(text).toContain("- Name the lint command.");
    expect(text).toContain("run_t1 succeeded github-copilot/fake-1");
    expect(text).toContain("agents-md.present"); // the report: the deterministic checks too
    expect(stderr).toContain("succeeded: reader");
    expect(code).toBe(0);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.permissions).toEqual({ write: false, shell: false });
    const input = inputOf(turns[0] as HarnessTurn);
    expect(input.ref).toBe(realHead);
    expect(String(input.repoUrl)).toStartWith("file://");
    const saved = JSON.parse(readFileSync(join(out, "judgments.json"), "utf8"));
    expect(saved.repo.commit).toBe(realHead);
    expect(saved.judged[0]).toMatchObject({ checkId: "agents-md.accurate", status: "pass" });
    expect(readFileSync(join(out, "judge.md"), "utf8")).toContain("## agents-md.accurate: pass (score 1)");
    // The detached worktree is gone; the checkout is untouched.
    expect(worktrees).toEqual([]);
    expect(status).toBe("");
  });

  test("the report folds the judged check in; progress goes to stderr as plain lines", async () => {
    const { git, checkout, home, dir } = fakeCheckout();
    const out = join(dir, "judge-out");
    expect((await cli(["judge", checkout, "--out", out], { home, git })).code).toBe(0);
    const { code, text, stderr, turns } = await cli(["judge", checkout, "--rejudge", "--out", out], { home, git });
    expect(code).toBe(0);
    expect(turns).toHaveLength(1); // --rejudge: a run again
    // The deterministic and the judged checks in one report, with the level.
    expect(text).toMatch(/level/i);
    expect(text).toContain("agents-md.accurate");
    expect(text).toContain("agents-md.present");
    expect(stderr).toContain("running: reader");
    expect(stderr).toContain("succeeded: reader");
    expect(stderr).not.toContain("\x1b[");
  });

  test("Ctrl-C cancels the runs: no worktree is left, the check stays unknown, exit 130", async () => {
    const { git, checkout, home, dir } = fakeCheckout();
    const ctrlC = new AbortController();
    const lines: string[] = [];
    const cwd = fresh("cwd");
    mkdirSync(cwd, { recursive: true });
    const code = await main(["judge", checkout, "--rejudge", "--out", join(dir, "judge-cancel")], undefined, {
      home,
      cwd,
      env: {},
      exec: git.exec,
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
    expect(git.calls.filter((c) => c[0] === "worktree").map((c) => c[1])).toEqual(["add", "remove"]);
    expect(git.worktrees.size).toBe(0);
  });

  test("the same commit again comes from the cache: no run", async () => {
    const { git, checkout, home, dir } = fakeCheckout();
    const out = join(dir, "judge-out");
    expect((await cli(["judge", checkout, "--out", out], { home, git })).turns).toHaveLength(1);
    const { code, text, turns } = await cli(["judge", checkout, "--out", out], { home, git });
    expect(code).toBe(0);
    expect(text).toContain("(cached)");
    expect(turns).toHaveLength(0);
  });

  test("--practice limits the judge to one practice; an unknown one is refused", async () => {
    const { git, checkout, home, dir } = fakeCheckout();
    const r = await cli(["judge", checkout, "--practice", "codeowners", "--out", join(dir, "out")], { home, git });
    expect(r.text).toContain("practice codeowners has no judged check");
    const bad = await cli(["judge", checkout, "--practice", "nope"], { home, git });
    expect(bad.code).toBe(2);
    expect(bad.text).toContain("unknown practice");
  });

  test("--runner sand is not there yet", async () => {
    const { git, checkout, home } = fakeCheckout();
    const r = await cli(["judge", checkout, "--runner", "sand"], { home, git });
    expect(r.code).toBe(1);
    expect(r.text).toContain("not available yet");
    expect(git.calls).toEqual([]);
  });

  test("a folder that is not a git repository", async () => {
    const { git, home } = fakeCheckout();
    mkdirSync(home, { recursive: true });
    const r = await cli(["judge", home], { home, git });
    expect(r.code).toBe(1);
    expect(r.text).toContain("not in a git repository");
  });
});

describe("footing propose <path> --practice", () => {
  test("real git: the author's change becomes one commit on footing/<practice>-<id>; the checkout is not touched", () => {
    const { code, text, turns, seen, out, patch, worktrees, status, commits } = realProposed();
    expect(seen?.input).toMatchObject({
      topic: "codeowners",
      ref: realHead,
      notes: "Default owner: @contoso/platform",
    });
    expect((seen?.input.checks as { checkId: string }[] | undefined)?.length).toBeGreaterThan(0);
    expect(seen?.prompt).toContain("The only files this change may create or replace: `.github/CODEOWNERS`.");
    expect(text).toContain("branch: footing/codeowners-abc123");
    expect(text).toContain(
      "left out: scratch.tmp (not one of the files this practice may change (.github/CODEOWNERS))",
    );
    expect(text).toContain("left out: README.md (not one of the files this practice may change (.github/CODEOWNERS))");
    expect(text).toMatch(/\.github\/CODEOWNERS \| 1 \+/); // the diff's stat
    expect(code).toBe(0);
    expect(turns[0]?.permissions.write).toBe(true);
    expect(worktrees).toEqual([]);
    expect(status).toBe(`# branch.oid ${realHead}\n# branch.head main`);
    // One commit on the branch: its subject, its trailer, its one file.
    expect(commits.match(/^commit$/gm)).toHaveLength(1);
    expect(commits).toStartWith("commit\nAdd a CODEOWNERS file\n");
    expect(commits).toContain("Generated-by: footing-proposer");
    expect(commits.split(/\n{2,}/).at(-1)).toBe(".github/CODEOWNERS");
    expect(readFileSync(join(out, "proposal.md"), "utf8")).toContain("- [ ] Name owners for the docs.");
    // --patch: the commit as `git format-patch`.
    expect(readFileSync(patch, "utf8")).toContain("+* @contoso/platform");
  });

  test("real git: a CODEOWNERS with owners not from --notes is not committed; no branch, no worktree is left", () => {
    const r = realRefused();
    expect(r.code).toBe(1);
    expect(r.text).toContain(
      "rejected: CODEOWNERS: @someone-else not in the notes, the answers or the CODEOWNERS at HEAD",
    );
    expect(r.worktrees).toEqual([]);
    expect(r.branches).toBe("refs/heads/main");
  });

  test("a CODEOWNERS with owners not from --notes or HEAD is not committed (fake git)", async () => {
    const { git, checkout, home, dir } = fakeCheckout();
    const r = await cli(["propose", checkout, "--practice", "codeowners", ...notes, "--out", join(dir, "out")], {
      home,
      git,
      suffix: "own002",
      script: (t) => {
        mkdirSync(join(t.cwd, "repo", ".github"), { recursive: true });
        writeFileSync(join(t.cwd, "repo", ".github", "CODEOWNERS"), "* @contoso/platform\n/docs/ @someone-else\n");
        return { title: "Proposal", explanation: "Explained.", files: [{ path: ".github/CODEOWNERS", reason: "r" }] };
      },
    });
    expect(r.code).toBe(1);
    expect(r.text).toContain(
      "rejected: CODEOWNERS: @someone-else not in the notes, the answers or the CODEOWNERS at HEAD",
    );
    expect(git.branches.has("footing/codeowners-own002")).toBe(false);
    expect(git.calls.some((c) => c[0] === "commit")).toBe(false);
  });

  test("--patch: an existing file is not overwritten", async () => {
    const { git, checkout, home, dir } = fakeCheckout();
    const patch = join(dir, "existing.patch");
    writeFileSync(patch, "keep me\n");
    const again = await cli(["propose", checkout, "--practice", "codeowners", ...notes, "--patch", patch], {
      home,
      git,
      suffix: "x1",
    });
    expect(again.code).toBe(2);
    expect(again.text).toContain("the file exists");
    expect(readFileSync(patch, "utf8")).toBe("keep me\n");
    expect(git.worktrees.size + git.branches.size).toBe(0);
  });

  test("codeowners needs --notes that name the default owner", async () => {
    const { git, checkout, home } = fakeCheckout();
    const none = await cli(["propose", checkout, "--practice", "codeowners"], { home, git });
    expect(none.code).toBe(2);
    expect(none.text).toContain("needs your input: --notes");
    const vague = await cli(["propose", checkout, "--practice", "codeowners", "--notes", "the platform team"], {
      home,
      git,
    });
    expect(vague.code).toBe(2);
    expect(vague.text).toContain("must name the default owner");
    expect(none.turns.length + vague.turns.length).toBe(0);
  });

  /** `propose agents-md --force` over the fake git, where the author writes `text` to AGENTS.md. */
  async function agentsMd(text: string, suffix: string) {
    const { git, checkout, home, dir } = fakeCheckout();
    const r = await cli(["propose", checkout, "--practice", "agents-md", "--force", "--out", join(dir, "out")], {
      home,
      git,
      suffix,
      script: (t) => {
        writeFileSync(join(t.cwd, "repo", "AGENTS.md"), text);
        return { title: "Proposal", explanation: "Explained.", files: [{ path: "AGENTS.md", reason: "r" }] };
      },
    });
    return { ...r, git };
  }

  test("text checks: a file without a final new line is not committed", async () => {
    const r = await agentsMd("# Agents\n\nBuild: `bun install`.", "txt001");
    expect(r.code).toBe(1);
    expect(r.text).toContain("rejected: AGENTS.md: no new line at the end");
    expect(r.git.branches.has("footing/agents-md-txt001")).toBe(false);
  });

  test("text checks: a file with control characters is not committed", async () => {
    const r = await agentsMd("# Agents\u0007\n", "txt002");
    expect(r.code).toBe(1);
    expect(r.text).toContain("rejected: AGENTS.md: control characters");
    expect(r.git.branches.has("footing/agents-md-txt002")).toBe(false);
  });

  test("a diff that does not apply to HEAD is not committed", async () => {
    const { git, checkout, home, dir } = fakeCheckout();
    git.applyFails = "error: patch failed: AGENTS.md:1";
    const r = await cli(["propose", checkout, "--practice", "agents-md", "--force", "--out", join(dir, "out")], {
      home,
      git,
      suffix: "apl001",
      script: (t) => {
        writeFileSync(join(t.cwd, "repo", "AGENTS.md"), "# Agents\n\nLint: `bun run lint`.\n");
        return { title: "Proposal", explanation: "Explained.", files: [{ path: "AGENTS.md", reason: "r" }] };
      },
    });
    expect(r.code).toBe(1);
    expect(r.text).toContain("the diff does not apply to");
    expect(git.branches.has("footing/agents-md-apl001")).toBe(false);
  });

  test("changed files that are not both listed and in proposalPaths: no commit", async () => {
    const { git, checkout, home, dir } = fakeCheckout();
    const r = await cli(["propose", checkout, "--practice", "agents-md", "--force", "--out", join(dir, "out")], {
      home,
      git,
      suffix: "lst001",
      script: (t) => {
        writeFileSync(join(t.cwd, "repo", "AGENTS.md"), "# Agents\n\nLint: `bun run lint`.\n");
        writeFileSync(join(t.cwd, "repo", "notes.md"), "mine\n");
        return { title: "Proposal", explanation: "Explained.", files: [{ path: "notes.md", reason: "r" }] };
      },
    });
    expect(r.code).toBe(1);
    expect(r.text).toContain("left out: AGENTS.md (changed, but not in the agent's files)");
    expect(r.text).toContain("left out: notes.md (not one of the files this practice may change (AGENTS.md))");
    expect(r.text).toContain("no commit: none of the changed files is both listed by the agent and allowed");
    expect(git.branches.has("footing/agents-md-lst001")).toBe(false);
  });

  test("--runner docker: the copy is read-only, the agent gives the text and Footing writes it", async () => {
    const { git, checkout, home, dir } = fakeCheckout();
    const r = await cli(
      ["propose", checkout, "--practice", "agents-md", "--force", "--runner", "docker", "--out", join(dir, "out")],
      {
        home,
        git,
        suffix: "dock01",
        script: (t) => {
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
      },
    );
    expect(r.text).toContain("branch: footing/agents-md-dock01");
    expect(r.code).toBe(0);
    expect(r.turns[0]?.permissions.write).toBe(false);
    const commit = git.branches.get("footing/agents-md-dock01");
    expect(commit?.message.split("\n")[0]).toBe("Name the lint command");
    const changed = [...(commit?.files ?? [])].filter(([p, text]) => text !== FILES[p as keyof typeof FILES]);
    expect(changed.map(([p]) => p)).toEqual(["AGENTS.md"]);
    expect(changed[0]?.[1]).toContain("Lint: `bun run lint`.");
  });

  test("a guided practice is refused before any run", async () => {
    const { git, checkout, home } = fakeCheckout();
    const r = await cli(["propose", checkout, "--practice", "automated-gates"], { home, git });
    expect(r.code).toBe(2);
    expect(r.text).toContain("is a guided practice: follow its steps, there is no proposal");
    expect(r.turns).toHaveLength(0);
  });

  test("no change: no branch", async () => {
    const { git, checkout, home, dir } = fakeCheckout();
    const r = await cli(
      ["propose", checkout, "--practice", "codeowners", ...notes, "--force", "--out", join(dir, "out")],
      {
        home,
        git,
        suffix: "def456",
        script: () => ({ title: "Nothing to do", explanation: "Already fine.", files: [] }),
      },
    );
    expect(r.code).toBe(0);
    expect(r.text).toContain("no change");
    expect(git.branches.has("footing/codeowners-def456")).toBe(false);
    expect(git.worktrees.size).toBe(0);
  });

  test("a run that does not finish leaves no branch", async () => {
    const { git, checkout, home, dir } = fakeCheckout();
    const r = await cli(["propose", checkout, "--practice", "codeowners", ...notes, "--out", join(dir, "out")], {
      home,
      git,
      suffix: "0dd000",
      script: (t) => {
        writeFileSync(join(t.cwd, "repo", "half.txt"), "x");
        return {};
      },
    });
    expect(r.code).toBe(1);
    expect(r.text).toContain("did not finish");
    expect(git.branches.has("footing/codeowners-0dd000")).toBe(false);
    expect(git.worktrees.size).toBe(0);
    expect(git.calls.some((c) => c[0] === "add" || c[0] === "commit")).toBe(false);
  });

  test("--practice is required", async () => {
    const { git, checkout, home } = fakeCheckout();
    const r = await cli(["propose", checkout], { home, git });
    expect(r.code).toBe(2);
    expect(r.text).toContain("propose needs --practice");
  });
});

/** Footing's folder of the doctor and login tests (they run no git). */
const home = join(root, "home");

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
