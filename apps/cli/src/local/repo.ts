import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { GIT_INFO_ARGS, type LocalGit } from "@footing/connector-local";
import type { Exec } from "./proc.ts";

// A local checkout as the local commands see it: no Footing catalog, no connection config. Its identity comes from
// the path and the git remote only.

export interface LocalRepo {
  /** The top of the working tree. */
  root: string;
  head: string;
  /** The current branch; null when detached. */
  branch: string | null;
  /** `origin`'s URL as https when it can be (GitHub, Azure DevOps, others), else the `file://` URL of `root`. */
  url: string;
  /** `origin`'s URL as configured, or null. */
  remote: string | null;
  /** Uncommitted changes to tracked or new files. */
  dirty: boolean;
}

/** `git@github.com:o/r.git`, `ssh://git@ssh.dev.azure.com/v3/o/p/r` → https; others unchanged. */
export function httpsUrl(remote: string): string {
  const scp = remote.match(/^[\w.-]+@([\w.-]+):(.+)$/);
  if (scp) {
    const [, host, path] = scp;
    if (host === "ssh.dev.azure.com" && path?.startsWith("v3/")) {
      const [org, project, repo] = path.slice(3).split("/");
      return `https://dev.azure.com/${org}/${project}/_git/${repo}`;
    }
    return `https://${host}/${path}`;
  }
  const ssh = remote.match(/^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/);
  if (ssh) {
    const [, host, path] = ssh;
    if (host === "ssh.dev.azure.com" && path?.startsWith("v3/")) {
      const [org, project, repo] = path.slice(3).split("/");
      return `https://dev.azure.com/${org}/${project}/_git/${repo}`;
    }
    return `https://${host}/${path}`;
  }
  // Drop credentials from an https URL.
  return remote.replace(/^(https?:\/\/)[^@/]+@/, "$1");
}

/** git through `run`, in the form the local connector asks it. */
export const localGitOf =
  (run: Exec): LocalGit =>
  async (cwd, args) => {
    const r = await run(["git", ...args], { cwd });
    return r.code === 0
      ? { out: r.stdout.trim(), notRepo: false }
      : { out: null, notRepo: /not a git repository/i.test(r.stderr) };
  };

/**
 * The checkout at `path`. Four git processes at once (one git process costs 100 ms or more on a busy Windows
 * computer): the local connector's two questions through `git` (so that the assessment that follows, given the same
 * `git`, starts no git process of its own), the status and the remote. `status` takes no optional lock: a judge's
 * worktree in the same repository never waits for it.
 */
export async function localRepo(run: Exec, path: string, git: LocalGit = localGitOf(run)): Promise<LocalRepo> {
  const abs = resolve(path);
  const [top, , status, origin] = await Promise.all([
    git(abs, [...GIT_INFO_ARGS.top]),
    git(abs, [...GIT_INFO_ARGS.last]),
    run(["git", "--no-optional-locks", "status", "--porcelain=v2", "--branch"], { cwd: abs }),
    run(["git", "remote", "get-url", "origin"], { cwd: abs }),
  ]);
  if (top.notRepo) {
    throw new Error(`${abs} is not in a git repository (judge and propose need a commit to work from)`);
  }
  if (status.code !== 0) throw new Error(`git status: ${status.stderr.trim().split("\n").slice(-1)[0] ?? ""}`);
  const lines = status.stdout.split("\n").filter(Boolean);
  const header = (key: string) => lines.find((l) => l.startsWith(`# branch.${key} `))?.slice(`# branch.${key} `.length);
  const head = header("oid");
  // No commit yet: HEAD names nothing, so the question of the top fails too.
  const root = top.out?.split("\n")[0];
  if (!head || head === "(initial)" || !root) throw new Error(`${root ?? abs} has no commit yet`);
  const name = header("head");
  const branch = name && name !== "(detached)" ? name : null;
  const remote = (origin.code === 0 && origin.stdout.trim()) || null;
  const dirty = lines.some((l) => !l.startsWith("#"));
  const url = remote && !/^(file:|\/|[A-Za-z]:)/.test(remote) ? httpsUrl(remote) : pathToFileURL(root).href;
  return { root, head, branch, url, remote, dirty };
}
