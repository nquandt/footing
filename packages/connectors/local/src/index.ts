import { execFile } from "node:child_process";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type {
  Connector,
  ConnectorContext,
  ConnectorModule,
  FactInput,
  FileSource,
  NamespaceDescriptor,
  RepoDescriptor,
  RepoRef,
  TreeEntry,
} from "@footing/ports";
import { z } from "zod";

// Local connector: one checkout on disk as one repo. Lets `footing assess <path>` run with no tokens
// and backs the end-to-end test. Capabilities: `repos.list`, `content.read`.

export const VERSION = "0.1.0";
export const LOCAL_HOST = "localhost";

export const LocalConfig = z.object({ path: z.string().min(1) });
export type LocalConfig = z.infer<typeof LocalConfig>;

const SKIP_DIRS = new Set([".git", "node_modules", ".data"]);
const MAX_ENTRIES = 50_000;

/** Repo path used in the canonical key: the absolute path without its leading slash. */
export function localRepoPath(absPath: string): string {
  return absPath.split(sep).join("/").replace(/^\/+/, "");
}

/**
 * How the connector runs git in `cwd`: stdout (trimmed), or null on a failure (`notRepo`: the folder is in no work
 * tree). The CLI passes its own: one answer per question in one command, and a fake with no process in tests.
 */
export type LocalGit = (cwd: string, args: string[]) => Promise<{ out: string | null; notRepo: boolean }>;

/** git through `execFile`: no blocking call. */
export const execGit: LocalGit = (cwd, args) =>
  new Promise((done) => {
    execFile("git", args, { cwd, encoding: "utf8" }, (err, stdout, stderr) =>
      done(err ? { out: null, notRepo: /not a git repository/i.test(stderr) } : { out: stdout.trim(), notRepo: false }),
    );
  });

/** The connector's two questions about a checkout (the CLI's `localRepo` asks the same, so it answers them once). */
export const GIT_INFO_ARGS = {
  /** The top of the work tree, then HEAD's ref: refs/heads/<branch>, or HEAD when detached. */
  top: ["rev-parse", "--show-toplevel", "--symbolic-full-name", "HEAD"],
  /** HEAD's sha and commit date. */
  last: ["log", "-1", "--format=%H %cI"],
} as const;

/**
 * Git info only when the directory is itself the top of a work tree (not a folder inside another repo). Two git
 * processes at once, and no blocking call: one git process costs 100 ms or more on a busy Windows computer.
 */
async function gitInfo(
  git: LocalGit,
  root: string,
): Promise<{ branch: string | null; headSha: string | null; lastCommitAt: string | null } | null> {
  const [top, log] = await Promise.all([git(root, [...GIT_INFO_ARGS.top]), git(root, [...GIT_INFO_ARGS.last])]);
  if (top.notRepo) return null;
  // No commit yet: the top and the branch one at a time.
  const [dir, ref] = top.out ? top.out.split("\n") : [(await git(root, ["rev-parse", "--show-toplevel"])).out];
  if (!dir || (await realpath(dir)) !== (await realpath(root))) return null;
  const [sha, at] = log.out ? log.out.split(" ") : [];
  return {
    branch: ref
      ? ref.startsWith("refs/heads/")
        ? ref.slice("refs/heads/".length)
        : null
      : (await git(root, ["symbolic-ref", "--short", "HEAD"])).out,
    headSha: sha || null,
    lastCommitAt: at ? new Date(at).toISOString() : null,
  };
}

/**
 * A FileSource over a directory, with the path guard: a path that leaves `root` (`..`, an absolute path,
 * or a symlink that resolves outside) reads as null. Used by the local connector and, with the tree from
 * git, for a clone's checkout (ADR-0019 decision 6). `tree` overrides the directory walk.
 */
export function directoryFileSource(rootDir: string, opts: { tree?: TreeEntry[] } = {}): FileSource {
  const root = resolve(rootDir);
  let realRoot: Promise<string> | undefined;

  async function safePath(path: string): Promise<string | null> {
    const full = resolve(root, path);
    if (full !== root && !full.startsWith(root + sep)) return null;
    realRoot ??= realpath(root);
    const rr = await realRoot;
    let real: string;
    try {
      real = await realpath(full);
    } catch {
      return null;
    }
    return real === rr || real.startsWith(rr + sep) ? real : null;
  }

  return {
    async tree(): Promise<TreeEntry[]> {
      if (opts.tree) return opts.tree;
      const out: TreeEntry[] = [];
      const walk = async (dir: string) => {
        const entries = await readdir(dir, { withFileTypes: true });
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const e of entries) {
          if (out.length >= MAX_ENTRIES) throw new Error(`more than ${MAX_ENTRIES} files under ${root}`);
          const full = join(dir, e.name);
          const path = relative(root, full).split(sep).join("/");
          if (e.isDirectory()) {
            if (SKIP_DIRS.has(e.name)) continue;
            out.push({ path, type: "tree" });
            await walk(full);
          } else if (e.isFile()) {
            out.push({ path, type: "blob", size: (await stat(full)).size });
          }
        }
      };
      await walk(root);
      return out;
    },
    async read(path: string): Promise<Uint8Array | null> {
      const full = await safePath(path);
      if (!full) return null;
      try {
        return new Uint8Array(await readFile(full));
      } catch {
        return null;
      }
    },
  };
}

export function createLocalConnector(config: LocalConfig, ctx: ConnectorContext, git: LocalGit = execGit): Connector {
  const root = resolve(config.path);
  const files = directoryFileSource(root);

  return {
    connectionId: ctx.connectionId,

    async *discoverNamespaces(): AsyncIterable<NamespaceDescriptor> {
      const parent = dirname(root);
      yield { kind: "group", path: localRepoPath(parent) || "/", externalId: parent };
    },

    async *listRepositories(): AsyncIterable<RepoDescriptor> {
      const s = await stat(root);
      if (!s.isDirectory()) throw new Error(`not a directory: ${root}`);
      const info = await gitInfo(git, root);
      yield {
        externalId: root,
        name: basename(root),
        path: localRepoPath(root),
        url: `file://${root.split(sep).join("/")}`,
        defaultBranch: info?.branch ?? null,
        archived: false,
        disabled: false,
        fork: false,
        visibility: null,
        createdAt: null,
        pushedAt: info?.lastCommitAt ?? null,
        sizeKb: null,
      };
    },

    content: {
      // The working tree as it is on disk; `ref` is ignored.
      tree: () => files.tree(),
      read: (_repo: RepoRef, _ref: string, path: string) => files.read(path),
    },

    async collectPlatformFacts(): Promise<FactInput[]> {
      const info = await gitInfo(git, root);
      const facts: FactInput[] = [
        { key: "repo.archived", value: false, confidence: "derived" },
        { key: "repo.disabled", value: false, confidence: "derived" },
        { key: "repo.fork", value: false, confidence: "derived" },
      ];
      if (info?.branch) facts.push({ key: "git.default_branch", value: info.branch, confidence: "exact" });
      if (info?.headSha) facts.push({ key: "git.default_branch.head_sha", value: info.headSha, confidence: "exact" });
      facts.push(
        info?.lastCommitAt
          ? { key: "git.default_branch.last_commit_at", value: info.lastCommitAt, confidence: "exact" }
          : { key: "git.default_branch.last_commit_at", value: null, confidence: "unavailable" },
      );
      return facts;
    },
  };
}

/** The connector module, with `git` as its git (default: `execGit`). */
export function localConnectorModule(git: LocalGit = execGit): ConnectorModule<LocalConfig> {
  return {
    kind: "local",
    version: VERSION,
    displayName: "Local checkout",
    configSchema: LocalConfig,
    capabilities: ["repos.list", "content.read"],
    hostOf: () => LOCAL_HOST,
    create: (config, ctx) => createLocalConnector(config, ctx, git),
  };
}

export const localConnector: ConnectorModule<LocalConfig> = localConnectorModule();
