import type { CloneSpec } from "./connector.ts";
import type { TreeEntry } from "./files.ts";

// Git port (ADR-0019): content and history come from a shallow, blob-limited clone. The adapter
// (`packages/adapters/git-cli`) spawns `git` with the safety settings of ADR-0019 decision 6.

/** The remote half of a CloneSpec: what the git client needs to reach a repo. */
export type GitRemote = Pick<CloneSpec, "url" | "headers" | "blobLimitFilter">;

export interface RemoteHead {
  /** Branch the sha belongs to (the requested one, else the remote's HEAD). null for an empty repo. */
  branch: string | null;
  /** Head commit of that branch. null for an empty repo (no commits, no default branch). */
  sha: string | null;
}

export interface CommitInfo {
  sha: string;
  committedAt: string;
  authorEmail?: string;
}

export interface ShallowClone {
  dir: string;
  branch: string;
  headSha: string;
  /** Committer date of the head commit (ISO 8601). */
  committedAt: string;
  /**
   * Every path at the head. A blob over the blob limit is listed with no size and is not checked out:
   * reading it gives null.
   */
  tree: TreeEntry[];
  /** Blobs left out by the blob limit. */
  omittedBlobs: number;
  /** Approximate bytes fetched (size of the object store after the clone). */
  bytes: number;
}

export interface GitClient {
  /** `git ls-remote`: the head of `branch` (or of the remote's HEAD when null). No API quota. */
  lsRemoteHead(remote: GitRemote, branch: string | null): Promise<RemoteHead>;
  /**
   * `git clone --depth 1 --single-branch --branch <b> --filter=blob:limit=<n> --no-tags`, then checks out
   * the files under the limit. `dir` must not exist or be empty. When `remote.blobLimitFilter` is false the
   * clone has no filter, and blobs over the limit are treated as omitted all the same.
   */
  shallowClone(remote: GitRemote, dir: string, opts: { branch: string; blobLimitBytes: number }): Promise<ShallowClone>;
  /** `git fetch --shallow-since=<since> --filter=blob:none`: commits of the window, no file contents. */
  fetchHistory(remote: GitRemote, dir: string, opts: { branch: string; since: Date }): Promise<{ bytes: number }>;
  /** `git log` of the checked-out branch, newest first. */
  log(dir: string, opts?: { since?: Date; max?: number }): Promise<CommitInfo[]>;
}
