import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { Exec, ProcResult } from "../src/local/proc.ts";

// A fake `git` for the local commands (`judge`, `propose`) behind their `Exec` seam: no process. It answers the
// commands those commands run, over one commit whose files are in a real folder (the checkout: the deterministic
// assessment reads it from disk). Worktrees are real folders with HEAD's files, so the scripted agent reads and
// writes files as with git; `add -A` stages what differs from HEAD. A command it does not know fails the test.

export interface FakeCommit {
  message: string;
  files: Map<string, string>;
}

export interface FakeGit {
  /** The checkout: the files of HEAD, no `.git`. */
  root: string;
  head: string;
  /** Branches made by `worktree add -b` (and committed to by `commit`). */
  branches: Map<string, FakeCommit>;
  /** Worktrees that exist, by folder. */
  worktrees: Map<string, { branch: string | null }>;
  /** Every git command, without `git`. */
  calls: string[][];
  /** `apply --check` fails with this message (default: it applies). */
  applyFails?: string;
  exec: Exec;
}

const ok = (stdout = ""): ProcResult => ({ code: 0, stdout, stderr: "" });
const fail = (stderr: string, code = 128): ProcResult => ({ code, stdout: "", stderr });
const NOT_A_REPO = "fatal: not a git repository (or any of the parent directories): .git";
const sha = (n: number) => n.toString(16).padStart(40, "a");

function writeFiles(dir: string, files: Map<string, string>) {
  for (const [p, text] of files) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
}

function walk(dir: string, base = dir, out = new Map<string, { text: string; mode: string }>()) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = lstatSync(full);
    if (st.isDirectory()) walk(full, base, out);
    else {
      const path = relative(base, full).replaceAll("\\", "/");
      out.set(path, {
        text: st.isSymbolicLink() ? "" : readFileSync(full, "utf8"),
        mode: st.isSymbolicLink() ? "120000" : "100644",
      });
    }
  }
  return out;
}

/** A checkout at `root` with `files` as HEAD's tree, on `main`. */
export function fakeGit(root: string, files: Record<string, string>): FakeGit {
  const head = sha(1);
  const atHead = new Map(Object.entries(files));
  mkdirSync(root, { recursive: true });
  writeFiles(root, atHead);
  const staged = new Map<string, Map<string, string>>(); // worktree → path → new mode
  const g: FakeGit = { root, head, branches: new Map(), worktrees: new Map(), calls: [], exec: async () => ok() };

  const changes = (wt: string, paths: string[]) => {
    const disk = walk(wt);
    return paths.map((p) => ({ path: p, before: atHead.get(p) ?? "", after: disk.get(p)?.text ?? "" }));
  };
  const patch = (wt: string, paths: string[]) =>
    changes(wt, paths)
      .map(
        (c) =>
          `diff --git a/${c.path} b/${c.path}\n${c.after
            .split("\n")
            .filter(Boolean)
            .map((l) => `+${l}`)
            .join("\n")}\n`,
      )
      .join("");

  g.exec = async (cmd, opts = {}) => {
    if (cmd[0] !== "git") return fail(`fake git: not git: ${cmd.join(" ")}`, 127);
    const args = cmd.slice(1);
    g.calls.push(args);
    const cwd = resolve(opts.cwd ?? ".");
    const inRoot = cwd === resolve(root);
    const wt = g.worktrees.has(cwd) ? cwd : null;
    if (!inRoot && !wt) return fail(NOT_A_REPO);
    const a = args.join(" ");
    if (a === "rev-parse --show-toplevel --symbolic-full-name HEAD") return ok(`${root}\nrefs/heads/main\n`);
    if (a === "log -1 --format=%H %cI") return ok(`${head} 2026-12-01T12:00:00+00:00\n`);
    if (a === "--no-optional-locks status --porcelain=v2 --branch")
      return ok(`# branch.oid ${head}\n# branch.head main\n`);
    if (a === "remote get-url origin") return fail("error: No such remote 'origin'", 2);
    if (a === `ls-tree -r -t -z --full-tree ${head}`) {
      const entries = new Map<string, string>();
      for (const p of atHead.keys()) {
        const parts = p.split("/");
        for (let i = 1; i < parts.length; i++) entries.set(parts.slice(0, i).join("/"), "040000 tree");
        entries.set(p, "100644 blob");
      }
      return ok([...entries].map(([p, m]) => `${m} ${sha(2)}\t${p}\0`).join(""));
    }
    if (args[0] === "worktree" && args[1] === "add") {
      const branch = args[2] === "-b" ? (args[3] as string) : null;
      const dir = resolve(args[branch ? 4 : 3] as string);
      if (branch && g.branches.has(branch)) return fail(`fatal: a branch named '${branch}' already exists`);
      writeFiles(dir, atHead);
      g.worktrees.set(dir, { branch });
      if (branch) g.branches.set(branch, { message: "", files: new Map(atHead) });
      return ok();
    }
    if (a.startsWith("worktree remove --force ")) {
      const dir = resolve(args[3] as string);
      if (!g.worktrees.delete(dir)) return fail(`fatal: '${dir}' is not a working tree`);
      rmSync(dir, { recursive: true, force: true });
      return ok();
    }
    if (a.startsWith("update-ref -d refs/heads/")) {
      g.branches.delete(a.slice("update-ref -d refs/heads/".length));
      return ok();
    }
    if (a.startsWith(`show ${head}:`)) {
      const text = atHead.get(a.slice(`show ${head}:`.length));
      return text === undefined ? fail("fatal: path does not exist") : ok(text);
    }
    if (a.startsWith("format-patch -1 --stdout ")) {
      const c = g.branches.get(args[3] as string);
      if (!c) return fail("fatal: bad revision");
      const paths = [...c.files.keys()].filter((p) => c.files.get(p) !== atHead.get(p));
      return ok(
        `Subject: [PATCH] ${c.message.split("\n")[0]}\n\n${paths
          .map(
            (p) =>
              `+++ b/${p}\n${(c.files.get(p) ?? "")
                .split("\n")
                .filter(Boolean)
                .map((l) => `+${l}`)
                .join("\n")}\n`,
          )
          .join("")}`,
      );
    }
    if (!wt) return fail(`fake git: unknown command in the checkout: ${a}`, 1);
    // In a worktree.
    if (a === "add -A") {
      const disk = walk(wt);
      const modes = new Map<string, string>();
      for (const [p, f] of disk) if (atHead.get(p) !== f.text || f.mode !== "100644") modes.set(p, f.mode);
      for (const p of atHead.keys()) if (!disk.has(p)) modes.set(p, "000000");
      staged.set(wt, modes);
      return ok();
    }
    const modes = staged.get(wt) ?? new Map<string, string>();
    if (a === "diff --cached --raw --no-renames -z") {
      return ok(
        [...modes]
          .map(
            ([p, m]) =>
              `:${atHead.has(p) ? "100644" : "000000"} ${m} ${sha(3)} ${sha(4)} ${m === "000000" ? "D" : atHead.has(p) ? "M" : "A"}\0${p}\0`,
          )
          .join(""),
      );
    }
    const sep = args.indexOf("--");
    const paths = sep >= 0 ? args.slice(sep + 1) : [];
    if (a.startsWith(`diff --cached --binary --no-renames ${head} -- `)) return ok(patch(wt, paths));
    if (a.startsWith(`diff --cached --stat --no-renames ${head} -- `)) {
      return ok(`${paths.map((p) => ` ${p} | 1 +`).join("\n")}\n ${paths.length} file(s) changed\n`);
    }
    if (a === `read-tree ${head}`) return ok();
    if (args[0] === "apply" && args[1] === "--check") return g.applyFails ? fail(g.applyFails, 1) : ok();
    if (args[0] === "commit" && args[1] === "-q" && args[2] === "-F" && args[4] === "--") {
      // `commit -- <paths>`: only those paths, as they are in the worktree.
      const branch = g.worktrees.get(wt)?.branch;
      if (!branch) return fail("fake git: commit on a detached worktree", 1);
      const files = new Map(atHead);
      const disk = walk(wt);
      for (const p of paths) {
        if (!modes.has(p)) return fail(`error: pathspec '${p}' did not match any file(s) known to git`, 1);
        files.set(p, disk.get(p)?.text ?? "");
      }
      g.branches.set(branch, { message: readFileSync(args[3] as string, "utf8"), files });
      staged.delete(wt);
      return ok();
    }
    return fail(`fake git: unknown command in a worktree: ${a}`, 1);
  };
  return g;
}
