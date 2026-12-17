import { describe, expect, test } from "bun:test";
import type { AgentRun } from "@footing/agent-run-contract";
import type { Topic } from "@footing/rules";
import { stagedModes } from "../src/local/commands.ts";
import { runProgress } from "../src/local/progress.ts";
import {
  allowedPaths,
  checkCodeowners,
  checkNotes,
  checkText,
  MAX_TEXT_BYTES,
  ownersIn,
  pathPolicy,
  type TreeEntry,
} from "../src/local/proposal.ts";

// The checks `footing propose` runs before its commit, and the judge's progress line: pure functions, no git.

const enc = (s: string) => new TextEncoder().encode(s);
const tree = (entries: [string, string][]) =>
  new Map<string, TreeEntry>(entries.map(([path, mode]) => [path, { path, mode }]));
const topic = (over: Partial<Topic>): Topic => ({ id: "agents-md", remedy: "draft", ...over }) as Topic;

describe("the staged change", () => {
  test("one `git diff --cached --raw -z`: each path with its new mode, a deleted file as 000000", async () => {
    const calls: string[][] = [];
    const raw = [
      ":000000 100644 0000000 1111111 A",
      ".github/CODEOWNERS",
      ":100644 000000 2222222 0000000 D",
      "README.md",
      ":100644 120000 3333333 4444444 T",
      "a path, with spaces\tand a tab",
      "",
    ].join("\0");
    const modes = await stagedModes(async (cmd) => {
      calls.push(cmd);
      return { code: 0, stdout: raw, stderr: "" };
    }, "/work/repo");
    expect(calls).toEqual([["git", "diff", "--cached", "--raw", "--no-renames", "-z"]]);
    expect([...modes]).toEqual([
      [".github/CODEOWNERS", "100644"],
      ["README.md", "000000"],
      ["a path, with spaces\tand a tab", "120000"],
    ]);
  });
});

describe("proposalPaths", () => {
  test("a topic without the list: allowedPaths has none, the path policy lets the agent choose", () => {
    expect(() => allowedPaths(topic({ proposalPaths: undefined }), tree([]))).toThrow("has no proposalPaths");
    const policy = pathPolicy(topic({ proposalPaths: undefined }), tree([]));
    expect(policy.listed).toBeNull();
    expect(policy.why("docs/setup.md")).toBeNull();
    expect(policy.why(".github/workflows/ci.yml")).toContain("a CI workflow");
  });

  test("a path that differs only in case from one at HEAD is refused (Windows, macOS)", () => {
    expect(() => allowedPaths(topic({ proposalPaths: ["AGENTS.md"] }), tree([["agents.md", "100644"]]))).toThrow(
      "differs only in case from agents.md",
    );
    expect(() => allowedPaths(topic({ proposalPaths: ["docs/CODEOWNERS"] }), tree([["Docs", "040000"]]))).toThrow(
      "differs only in case from Docs",
    );
  });

  test("only regular files: a link, a submodule or a file in the way is refused", () => {
    expect(() => allowedPaths(topic({ proposalPaths: ["AGENTS.md"] }), tree([["AGENTS.md", "120000"]]))).toThrow(
      "not a regular file",
    );
    expect(() => allowedPaths(topic({ proposalPaths: [".github/CODEOWNERS"] }), tree([[".github", "100644"]]))).toThrow(
      "not a folder",
    );
    expect(allowedPaths(topic({ proposalPaths: ["AGENTS.md"] }), tree([["AGENTS.md", "100755"]]))).toEqual([
      "AGENTS.md",
    ]);
  });

  test("codeowners: only the file GitHub reads, the first one there, else the first listed", () => {
    const co = topic({ id: "codeowners", proposalPaths: [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"] });
    expect(allowedPaths(co, tree([]))).toEqual([".github/CODEOWNERS"]);
    expect(
      allowedPaths(
        co,
        tree([
          ["docs", "040000"],
          ["docs/CODEOWNERS", "100644"],
        ]),
      ),
    ).toEqual(["docs/CODEOWNERS"]);
  });
});

describe("text checks", () => {
  test("bounded, UTF-8, no control characters, a final new line", () => {
    expect(checkText("a", enc("# ok\r\n\tindented\n"))).toBeNull();
    expect(checkText("a", enc(""))).toContain("empty");
    expect(checkText("a", enc(" \n"))).toContain("only white space");
    expect(checkText("a", enc("no newline"))).toContain("no new line");
    expect(checkText("a", enc("bell\u0007\n"))).toContain("control characters");
    expect(checkText("a", enc("lone\rcr\n"))).toContain("control characters");
    expect(checkText("a", new Uint8Array([0xc3, 0x28, 0x0a]))).toContain("not UTF-8");
    expect(checkText("a", enc(`${"x".repeat(MAX_TEXT_BYTES)}\n`))).toContain("more than");
  });
});

describe("codeowners input", () => {
  test("--notes is required and must name an owner", () => {
    const co = topic({ id: "codeowners", remedy: "draft-with-input" });
    expect(checkNotes(co, undefined)).toContain("needs your input");
    expect(checkNotes(co, "the platform people")).toContain("must name the default owner");
    expect(checkNotes(co, "Default owner: @contoso/platform")).toBeNull();
    expect(checkNotes(topic({ id: "agents-md", remedy: "draft" }), undefined)).toBeNull();
  });

  test("owners in free text: handles, teams, e-mail addresses", () => {
    expect([...ownersIn("Default @Contoso/Platform; docs: @alice, ops@example.com.")].sort()).toEqual([
      "@alice",
      "@contoso/platform",
      "ops@example.com",
    ]);
  });

  test("the * owner comes from --notes; any other owner from --notes or HEAD", () => {
    const notes = "Default owner: @contoso/platform. Docs: @alice";
    expect(checkCodeowners("* @contoso/platform\n/docs/ @alice\n", "", notes)).toBeNull();
    expect(checkCodeowners("# owners\n/docs/ @alice\n", "", notes)).toContain("`*` rule");
    expect(checkCodeowners("* @bob\n", "", notes)).toContain("`*` rule");
    expect(checkCodeowners("* @contoso/platform\n/src/ @bob\n", "", notes)).toContain("@bob not in the notes");
    expect(checkCodeowners("* @contoso/platform\n/src/ @bob\n", "/src/ @bob\n", notes)).toBeNull();
  });
});

describe("judge progress", () => {
  const run = (id: string, status: AgentRun["status"]): AgentRun =>
    ({ id, status, persona: "reader", metadata: { pack: "footing-core@1" }, error: null }) as unknown as AgentRun;

  test("a terminal: one line, redrawn; finished runs printed above it; cleared at the end", () => {
    const out: string[] = [];
    const p = runProgress({ isTTY: true, columns: 60, write: (t) => out.push(t) }, { now: () => 0, tick: false });
    p.update([run("r1", "running"), run("r2", "queued")]);
    expect(out.at(-1)).toBe("\r\x1b[2K1 active, 1 queued, 0 done (0s) | reader footing-core@1");
    p.update([run("r1", "succeeded"), run("r2", "running")]);
    expect(out).toContain("succeeded: reader footing-core@1\n");
    p.stop();
    expect(out.at(-1)).toBe("\r\x1b[2K");
  });

  test("not a terminal: a plain line per change of state", () => {
    const out: string[] = [];
    const p = runProgress({ isTTY: false, write: (t) => out.push(t) });
    p.update([run("r1", "queued")]);
    p.update([run("r1", "queued")]);
    p.update([run("r1", "running")]);
    expect(out).toEqual(["queued: reader footing-core@1 r1\n", "running: reader footing-core@1 r1\n"]);
  });
});
