import { readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CommitInfo, GitClient, GitRemote, Logger, RemoteHead, ShallowClone, TreeEntry } from "@footing/ports";

// GitClient over the `git` command line (ADR-0019). A clone is untrusted data (decision 6): nothing in
// it runs and the credential never touches the disk, the remote URL or the process list.
//   - credential: `http.<origin>/.extraHeader` through GIT_CONFIG_COUNT/KEY/VALUE env vars;
//   - no hooks (`core.hooksPath=/dev/null`), no LFS (`GIT_LFS_SKIP_SMUDGE=1`), no submodules, no symlinks
//     (`core.symlinks=false`; symlinks and gitlinks are not checked out at all), no credential helper,
//     no prompts (`GIT_TERMINAL_PROMPT=0`), https only (`protocol.allow=never`, `protocol.file.allow=never`);
//   - no background maintenance or gc (`maintenance.auto=false`, `gc.auto=0`): no process outlives a command;
//   - every command has a timeout.

export interface GitCliOptions {
  /** The git executable (default `git` on PATH). */
  git?: string;
  /** Per-command timeout (default 10 minutes). */
  timeoutMs?: number;
  /** TEST ONLY: allow `file://` remotes so tests can clone a local bare repo. Real runs keep it off. */
  allowFileProtocolForTests?: boolean;
  log?: Logger;
}

export class GitError extends Error {
  constructor(
    message: string,
    readonly exitCode: number | null,
  ) {
    super(message);
    this.name = "GitError";
  }
}

const REGULAR_FILE = new Set(["100644", "100755"]);

/** Safety settings for every git command (ADR-0019 decision 6). */
export function safetyConfig(opts: { allowFile?: boolean } = {}): string[] {
  const pairs: Array<[string, string]> = [
    ["core.symlinks", "false"],
    ["core.hooksPath", "/dev/null"],
    ["core.fsmonitor", "false"],
    ["core.protectNTFS", "true"],
    ["core.protectHFS", "true"],
    ["submodule.recurse", "false"],
    ["credential.helper", ""],
    ["protocol.allow", "never"],
    ["protocol.https.allow", "always"],
    ["protocol.file.allow", opts.allowFile ? "always" : "never"],
    ["advice.detachedHead", "false"],
    // No background work: after a fetch git starts `git maintenance run --auto --detach` in the clone. On Linux it
    // outlives the command and works in the dir collect deletes next; on Windows it is one more process per fetch.
    ["maintenance.auto", "false"],
    ["gc.auto", "0"],
  ];
  return pairs.flatMap(([k, v]) => ["-c", `${k}=${v}`]);
}

/** The env of a git command: safety switches plus the remote's headers as `http.<origin>/.extraHeader`. */
export function gitEnv(remote: GitRemote | null, base: Record<string, string | undefined> = process.env) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    // Drop inherited GIT_CONFIG_* so only the headers set here are injected.
    if (v !== undefined && !/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/.test(k)) env[k] = v;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_LFS_SKIP_SMUDGE = "1";
  env.GIT_NO_LAZY_FETCH = "1";
  env.GCM_INTERACTIVE = "never";
  const headers = Object.entries(remote?.headers ?? {});
  // Scoped to the remote's origin: sent to that host only (also after a same-host redirect of a renamed repo).
  const scope = headers.length > 0 && remote ? `${new URL(remote.url).origin}/` : "";
  env.GIT_CONFIG_COUNT = String(headers.length);
  headers.forEach(([name, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = `http.${scope}.extraHeader`;
    env[`GIT_CONFIG_VALUE_${i}`] = `${name}: ${value}`;
  });
  return env;
}

async function dirBytes(dir: string): Promise<number> {
  let total = 0;
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) total += await dirBytes(full);
    else if (e.isFile()) total += (await stat(full)).size;
  }
  return total;
}

export function gitCliClient(opts: GitCliOptions = {}): GitClient {
  const gitBin = opts.git ?? "git";
  const timeoutMs = opts.timeoutMs ?? 10 * 60_000;
  const safety = safetyConfig({ allowFile: opts.allowFileProtocolForTests });

  async function run(
    args: string[],
    o: { cwd: string; remote?: GitRemote | null; stdin?: string; allowFail?: boolean },
  ): Promise<{ stdout: string; stderr: string; code: number }> {
    const proc = Bun.spawn([gitBin, ...safety, ...args], {
      cwd: o.cwd,
      env: gitEnv(o.remote ?? null),
      stdin: o.stdin === undefined ? "ignore" : new Blob([o.stdin]),
      stdout: "pipe",
      stderr: "pipe",
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, timeoutMs);
    try {
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (timedOut) throw new GitError(`git ${args[0]} timed out after ${timeoutMs} ms`, null);
      if (code !== 0 && !o.allowFail) {
        throw new GitError(`git ${args[0]} failed (${code}): ${redact(stderr, o.remote).trim().slice(0, 500)}`, code);
      }
      return { stdout, stderr, code };
    } finally {
      clearTimeout(timer);
    }
  }

  const objectsBytes = (dir: string) => dirBytes(join(dir, ".git", "objects"));

  return {
    async lsRemoteHead(remote, branch): Promise<RemoteHead> {
      const patterns = branch ? ["HEAD", `refs/heads/${branch}`] : ["HEAD"];
      const { stdout } = await run(["ls-remote", "--symref", remote.url, ...patterns], { cwd: tmpdir(), remote });
      let headBranch: string | null = null;
      const shas = new Map<string, string>();
      for (const line of stdout.split("\n")) {
        const sym = /^ref: refs\/heads\/(.+)\tHEAD$/.exec(line);
        if (sym) headBranch = sym[1] as string;
        const ref = /^([0-9a-f]{40,64})\t(.+)$/.exec(line);
        if (ref) shas.set(ref[2] as string, ref[1] as string);
      }
      if (branch && shas.has(`refs/heads/${branch}`)) return { branch, sha: shas.get(`refs/heads/${branch}`) ?? null };
      return { branch: headBranch, sha: shas.get("HEAD") ?? null };
    },

    async shallowClone(remote, dir, { branch, blobLimitBytes }): Promise<ShallowClone> {
      await run(
        [
          "clone",
          "--no-checkout",
          "--depth",
          "1",
          "--single-branch",
          "--branch",
          branch,
          // Azure DevOps refuses blob:limit (HTTP 400): clone the head unfiltered and apply the limit below.
          ...(remote.blobLimitFilter === false ? [] : [`--filter=blob:limit=${blobLimitBytes}`]),
          "--no-tags",
          "--",
          remote.url,
          dir,
        ],
        { cwd: dirname(dir), remote },
      );
      // The remote URL in .git/config carries no credential; drop the promisor's lazy fetches anyway.
      const head = (await run(["log", "-1", "--format=%H%x00%cI"], { cwd: dir })).stdout.trim();
      const [headSha, committedAtRaw] = head.split("\0");
      const listing = (await run(["ls-tree", "-r", "-t", "-z", "--full-tree", "HEAD"], { cwd: dir })).stdout;
      const missing = new Set(
        (await run(["rev-list", "--objects", "--missing=print", "HEAD"], { cwd: dir })).stdout
          .split("\n")
          .filter((l) => l.startsWith("?"))
          .map((l) => l.slice(1).trim()),
      );

      const items: Array<{ mode: string; type: string; oid: string; path: string }> = [];
      for (const rec of listing.split("\0")) {
        const m = /^(\d+) (\w+) ([0-9a-f]+)\t(.+)$/s.exec(rec);
        if (m) items.push({ mode: m[1] as string, type: m[2] as string, oid: m[3] as string, path: m[4] as string });
      }
      const fetched = items.filter((i) => i.type === "blob" && !missing.has(i.oid));
      const sizes = new Map<string, number>();
      if (fetched.length > 0) {
        const out = (
          await run(["cat-file", "--batch-check=%(objectname) %(objectsize)"], {
            cwd: dir,
            stdin: `${[...new Set(fetched.map((i) => i.oid))].join("\n")}\n`,
          })
        ).stdout;
        for (const line of out.split("\n")) {
          const [oid, size] = line.split(" ");
          if (oid && size && Number.isFinite(Number(size))) sizes.set(oid, Number(size));
        }
      }
      // Without the server-side filter a blob over the limit was fetched: omit it as if it had not been.
      for (const [oid, size] of sizes) {
        if (size > blobLimitBytes) {
          missing.add(oid);
          sizes.delete(oid);
        }
      }
      const present = fetched.filter((i) => !missing.has(i.oid));

      const tree: TreeEntry[] = [];
      for (const i of items) {
        if (i.type === "tree") tree.push({ path: i.path, type: "tree", sha: i.oid, mode: i.mode });
        else if (i.type === "blob")
          tree.push({ path: i.path, type: "blob", sha: i.oid, size: sizes.get(i.oid), mode: i.mode });
        // commit (a submodule gitlink) is skipped: submodules are not followed.
      }

      // Check out the present regular files only: no symlinks, no gitlinks, nothing over the blob limit.
      const checkout = present.filter((i) => REGULAR_FILE.has(i.mode)).map((i) => i.path);
      await run(["read-tree", "HEAD"], { cwd: dir });
      if (checkout.length > 0) {
        const r = await run(["checkout-index", "-z", "--stdin"], {
          cwd: dir,
          stdin: `${checkout.join("\0")}\0`,
          allowFail: true,
        });
        if (r.code !== 0) opts.log?.warn("some files could not be checked out", { stderr: r.stderr.slice(0, 500) });
      }

      return {
        dir,
        branch,
        headSha: headSha ?? "",
        committedAt: committedAtRaw ? new Date(committedAtRaw).toISOString() : new Date(0).toISOString(),
        tree,
        omittedBlobs: items.filter((i) => i.type === "blob" && missing.has(i.oid)).length,
        bytes: await objectsBytes(dir),
      };
    },

    async fetchHistory(remote, dir, { branch, since }) {
      const before = await objectsBytes(dir);
      await run(
        [
          "fetch",
          `--shallow-since=${since.toISOString()}`,
          "--filter=blob:none",
          "--no-tags",
          "--",
          remote.url,
          `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
        ],
        { cwd: dir, remote },
      );
      return { bytes: Math.max(0, (await objectsBytes(dir)) - before) };
    },

    async log(dir, o = {}): Promise<CommitInfo[]> {
      const args = ["log", "--format=%H%x00%cI%x00%ae"];
      if (o.since) args.push(`--since=${o.since.toISOString()}`);
      if (o.max) args.push("-n", String(o.max));
      args.push("HEAD");
      const { stdout } = await run(args, { cwd: dir });
      return stdout
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [sha, at, email] = line.split("\0");
          return { sha: sha ?? "", committedAt: new Date(at ?? 0).toISOString(), authorEmail: email || undefined };
        });
    },
  };
}

/** Removes header values (credentials) from git's messages, in case a server echoes them. */
function redact(text: string, remote: GitRemote | null | undefined): string {
  let out = text;
  for (const v of Object.values(remote?.headers ?? {})) {
    for (const part of [v, ...v.split(" ")]) if (part.length >= 8) out = out.split(part).join("[redacted]");
  }
  return out;
}
