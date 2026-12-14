import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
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

/**
 * The checkout at `path`. Three git processes at once (one git process costs 100 ms or more on a busy Windows
 * computer). `status` takes no optional lock: a judge's worktree in the same repository never waits for it.
 */
export async function localRepo(run: Exec, path: string): Promise<LocalRepo> {
  const abs = resolve(path);
  const [top, status, origin] = await Promise.all([
    run(["git", "rev-parse", "--show-toplevel"], { cwd: abs }),
    run(["git", "--no-optional-locks", "status", "--porcelain=v2", "--branch"], { cwd: abs }),
    run(["git", "remote", "get-url", "origin"], { cwd: abs }),
  ]);
  if (top.code !== 0) {
    throw new Error(`${abs} is not in a git repository (judge and propose need a commit to work from)`);
  }
  const root = top.stdout.trim();
  if (status.code !== 0) throw new Error(`git status: ${status.stderr.trim().split("\n").slice(-1)[0] ?? ""}`);
  const lines = status.stdout.split("\n").filter(Boolean);
  const header = (key: string) => lines.find((l) => l.startsWith(`# branch.${key} `))?.slice(`# branch.${key} `.length);
  const head = header("oid");
  if (!head || head === "(initial)") throw new Error(`${root} has no commit yet`);
  const name = header("head");
  const branch = name && name !== "(detached)" ? name : null;
  const remote = (origin.code === 0 && origin.stdout.trim()) || null;
  const dirty = lines.some((l) => !l.startsWith("#"));
  const url = remote && !/^(file:|\/|[A-Za-z]:)/.test(remote) ? httpsUrl(remote) : pathToFileURL(root).href;
  return { root, head, branch, url, remote, dirty };
}
