import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

// Test helpers: real git repos in a temporary directory (no network). Tests clone them through
// `file://` URLs with `allowFileProtocolForTests`; real runs keep `protocol.file.allow=never`.

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Footing Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Footing Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_CONFIG_NOSYSTEM: "1",
};

export function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: { ...GIT_ENV, ...env }, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

export type FileSpec = string | Uint8Array | { symlink: string };

/** A bare repo at `<root>/<name>.git` that serves partial clones; returns its file:// URL. */
export function bareRepo(root: string, name: string): { dir: string; url: string } {
  const dir = join(root, `${name}.git`);
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "--bare", "-q", "-b", "main"]);
  git(dir, ["config", "uploadpack.allowFilter", "true"]);
  git(dir, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
  return { dir, url: pathToFileURL(dir).href };
}

/** Commits `files` on `main` in a scratch work tree and pushes to the bare repo. Returns the commit sha. */
export function pushCommit(
  root: string,
  bare: string,
  files: Record<string, FileSpec>,
  opts: { message?: string; date?: string } = {},
): string {
  const work = join(root, `work-${Math.random().toString(36).slice(2)}`);
  mkdirSync(work, { recursive: true });
  git(work, ["init", "-q", "-b", "main"]);
  git(work, ["remote", "add", "origin", bare]);
  const fetched = Bun.spawnSync(["git", "fetch", "-q", "origin", "main"], { cwd: work, env: GIT_ENV });
  if (fetched.exitCode === 0) git(work, ["reset", "-q", "--hard", "FETCH_HEAD"]);
  for (const [path, spec] of Object.entries(files)) {
    const full = join(work, path);
    mkdirSync(dirname(full), { recursive: true });
    if (typeof spec === "object" && "symlink" in spec) symlinkSync(spec.symlink, full);
    else writeFileSync(full, spec);
  }
  git(work, ["add", "-A"]);
  const dateEnv: Record<string, string> = opts.date
    ? { GIT_AUTHOR_DATE: opts.date, GIT_COMMITTER_DATE: opts.date }
    : {};
  git(work, ["-c", "core.symlinks=true", "commit", "-q", "--allow-empty", "-m", opts.message ?? "change"], dateEnv);
  git(work, ["push", "-q", "origin", "HEAD:main"]);
  return git(work, ["rev-parse", "HEAD"]);
}
