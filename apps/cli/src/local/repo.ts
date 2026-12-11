import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { type Exec, git } from "./proc.ts";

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

export async function localRepo(run: Exec, path: string): Promise<LocalRepo> {
  const abs = resolve(path);
  const root = await git(run, abs, ["rev-parse", "--show-toplevel"]).catch(() => {
    throw new Error(`${abs} is not in a git repository (judge and propose need a commit to work from)`);
  });
  const head = await git(run, root, ["rev-parse", "HEAD"]).catch(() => {
    throw new Error(`${root} has no commit yet`);
  });
  const branch = (await git(run, root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "")) || null;
  const remote = (await git(run, root, ["remote", "get-url", "origin"]).catch(() => "")) || null;
  const dirty = (await git(run, root, ["status", "--porcelain"])).length > 0;
  const url = remote && !/^(file:|\/|[A-Za-z]:)/.test(remote) ? httpsUrl(remote) : pathToFileURL(root).href;
  return { root, head, branch, url, remote, dirty };
}
