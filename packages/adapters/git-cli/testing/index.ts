import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Test helpers: real git repos in a temporary directory (no network). Tests clone them through
// `file://` URLs with `allowFileProtocolForTests`; real runs keep `protocol.file.allow=never`.
//
// Commits are written straight into the bare repo with one `git fast-import` (no work tree, no push, no
// fetch). Git's local transports start several processes per command (`sh`, `upload-pack`, `receive-pack`,
// `index-pack`, `git maintenance`), which takes seconds on Windows; one fast-import is one process.

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Footing Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Footing Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_CONFIG_NOSYSTEM: "1",
};

export function git(cwd: string, args: string[], env: Record<string, string> = {}, stdin?: Uint8Array): string {
  const r = Bun.spawnSync(["git", "-c", "maintenance.auto=false", "-c", "gc.auto=0", ...args], {
    cwd,
    env: { ...GIT_ENV, ...env },
    stdin,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

export type FileSpec = string | Uint8Array | { symlink: string };

/** A bare repo at `<root>/<name>.git` that serves partial clones; returns its file:// URL. */
export function bareRepo(root: string, name: string): { dir: string; url: string } {
  const dir = join(root, `${name}.git`);
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "--bare", "-q", "-b", "main"]);
  appendFileSync(
    join(dir, "config"),
    "[uploadpack]\n\tallowFilter = true\n\tallowAnySHA1InWant = true\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n",
  );
  return { dir, url: pathToFileURL(dir).href };
}

const enc = new TextEncoder();

/**
 * Commits `files` on top of `main` (or as its first commit) in the bare repo and returns the commit sha.
 * `date` (ISO) is the author and committer date; without it, the current time. `root` is kept for callers.
 */
export function pushCommit(
  _root: string,
  bare: string,
  files: Record<string, FileSpec>,
  opts: { message?: string; date?: string } = {},
): string {
  const parent = Bun.spawnSync(["git", "rev-parse", "-q", "--verify", "refs/heads/main^{commit}"], {
    cwd: bare,
    env: GIT_ENV,
    stdout: "pipe",
  });
  const when = `${Math.floor((opts.date ? Date.parse(opts.date) : Date.now()) / 1000)} +0000`;
  const who = "Footing Test <test@example.com>";
  const message = enc.encode(`${opts.message ?? "change"}\n`);
  const parts: Uint8Array[] = [
    enc.encode(`commit refs/heads/main\nmark :1\nauthor ${who} ${when}\ncommitter ${who} ${when}\n`),
    enc.encode(`data ${message.length}\n`),
    message,
    enc.encode(parent.exitCode === 0 ? `from ${parent.stdout.toString().trim()}\n` : ""),
  ];
  for (const [path, spec] of Object.entries(files)) {
    const symlink = typeof spec === "object" && "symlink" in spec;
    const data = symlink ? enc.encode(spec.symlink) : typeof spec === "string" ? enc.encode(spec) : spec;
    parts.push(
      enc.encode(`M ${symlink ? "120000" : "100644"} inline ${path}\ndata ${data.length}\n`),
      data,
      enc.encode("\n"),
    );
  }
  parts.push(enc.encode("get-mark :1\ndone\n"));
  const input = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    input.set(p, at);
    at += p.length;
  }
  // get-mark prints the new commit's sha on --cat-blob-fd (stdout).
  return git(bare, ["fast-import", "--quiet", "--done", "--cat-blob-fd=1"], {}, input).split("\n").at(-1) ?? "";
}
