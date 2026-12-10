import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ContentProbeInput,
  contentFileSource,
  defaultAnalyzers,
  runAnalyzers,
  stampFacts,
  validateFactValue,
} from "@footing/analyzers";
import { directoryFileSource } from "@footing/connector-local";
import type { Fact, Repository, Snapshot } from "@footing/domain";
import type {
  Connector,
  FactInput,
  FileSource,
  GitClient,
  GitRemote,
  Logger,
  RemoteHead,
  RepoRef,
} from "@footing/ports";

// Collect from a clone (ADR-0019): change detection, the clone/API choice, and the clone itself.

/**
 * The platform facts that discovery already knows (ADR-0019), so a clone-mode collect needs no API call.
 * The last commit and head come from the clone, exactly. ADO has no archived flag: `derived`, as its connector says.
 */
export function discoveryFacts(repo: Repository, connectionKind: string): FactInput[] {
  const facts: FactInput[] = [
    { key: "repo.archived", value: repo.archived, confidence: connectionKind === "azure-devops" ? "derived" : "exact" },
    { key: "repo.disabled", value: repo.disabled, confidence: "exact" },
    { key: "repo.fork", value: repo.fork, confidence: "exact" },
  ];
  if (repo.sizeKb != null) facts.push({ key: "repo.size_kb", value: repo.sizeKb, confidence: "exact" });
  if (repo.visibility) facts.push({ key: "repo.visibility", value: repo.visibility, confidence: "exact" });
  if (repo.defaultBranch) facts.push({ key: "git.default_branch", value: repo.defaultBranch, confidence: "exact" });
  return facts;
}

export const GIT_COLLECTOR = "git-clone";
export const GIT_COLLECTOR_VERSION = "0.1.0";
const DAY_MS = 24 * 60 * 60 * 1000;

export type CollectReason =
  | "forced"
  | "new"
  | "missing_facts"
  | "refresh"
  | "pushed"
  | "head_changed"
  | "no_change_signal";

export interface ChangeInput {
  repoKey: string;
  now: Date;
  force: boolean;
  refreshDays: number;
  /** Latest complete snapshot, with the keys of its facts. */
  snapshot:
    | (Pick<Snapshot, "collectedAt" | "commitSha" | "factCatalogVersion"> & { factKeys: string[]; inputs?: string[] })
    | null;
  factCatalogVersion: string;
  /** Facts the active packs read. */
  requiredFacts: string[];
  /** File patterns and probes the active packs need (`path:<glob>`, `probe:<key>`); see packCollectInputs. */
  requiredInputs?: string[];
  /** pushedAt from the latest discovery. */
  pushedAt: string | null;
  /** pushedAt as seen by the last collect (null when it had none; undefined when no collect was recorded). */
  lastPushedAt: string | null | undefined;
  /** Can the head be compared with `git ls-remote` (the connection has `clone`)? */
  canCheckHead: boolean;
}

export type ChangeDecision =
  | { action: "collect"; reason: CollectReason }
  | { action: "check_head" }
  | { action: "skip"; reason: "unchanged" };

/**
 * A stable phase in [0, period) for a repo, so weekly refreshes spread over the week by repo instead of
 * all falling on one run (ADR-0019 decision 3).
 */
export function refreshPhaseMs(repoKey: string, periodMs: number): number {
  const h = createHash("sha256").update(repoKey).digest();
  return Number(h.readBigUInt64BE(0) % BigInt(Math.max(1, Math.floor(periodMs))));
}

/** True when the repo's refresh slot (phase + k × period) fell after the last collect and by `now`. */
export function refreshDue(repoKey: string, lastCollectedAt: Date, now: Date, refreshDays: number): boolean {
  const period = refreshDays * DAY_MS;
  const phase = refreshPhaseMs(repoKey, period);
  const slot = (t: number) => Math.floor((t - phase) / period);
  return slot(now.getTime()) > slot(lastCollectedAt.getTime());
}

/** Decision 3, without network: collect, skip, or compare the remote head first. */
export function decideCollect(i: ChangeInput): ChangeDecision {
  if (i.force) return { action: "collect", reason: "forced" };
  if (!i.snapshot) return { action: "collect", reason: "new" };
  const have = new Set(i.snapshot.factKeys);
  if (i.snapshot.factCatalogVersion !== i.factCatalogVersion || i.requiredFacts.some((k) => !have.has(k))) {
    return { action: "collect", reason: "missing_facts" };
  }
  const inputs = new Set(i.snapshot.inputs ?? []);
  if ((i.requiredInputs ?? []).some((k) => !inputs.has(k))) return { action: "collect", reason: "missing_facts" };
  if (refreshDue(i.repoKey, new Date(i.snapshot.collectedAt), i.now, i.refreshDays)) {
    return { action: "collect", reason: "refresh" };
  }
  if (i.pushedAt) {
    const pushed =
      i.lastPushedAt === undefined
        ? new Date(i.pushedAt).getTime() > new Date(i.snapshot.collectedAt).getTime()
        : i.lastPushedAt !== i.pushedAt;
    if (pushed) return { action: "collect", reason: "pushed" };
  }
  // pushedAt unchanged (or unknown, as on ADO): the default branch head decides, when git can tell.
  if (i.canCheckHead) return { action: "check_head" };
  return i.pushedAt ? { action: "skip", reason: "unchanged" } : { action: "collect", reason: "no_change_signal" };
}

/** The remote head against the last snapshot's commit. */
export function headDecision(snapshotSha: string | null, remote: RemoteHead): ChangeDecision {
  return (remote.sha ?? null) === (snapshotSha ?? null)
    ? { action: "skip", reason: "unchanged" }
    : { action: "collect", reason: "head_changed" };
}

/** Clone, or the API content path: clone unless configured off, not offered, or the repo is too large. */
export function chooseMode(
  repo: Pick<Repository, "sizeKb">,
  connector: Pick<Connector, "clone" | "content">,
  cfg: { mode: "clone" | "api"; maxRepoBytes: number },
): { mode: "clone" | "api"; oversize: boolean } {
  const oversize = repo.sizeKb !== null && repo.sizeKb !== undefined && repo.sizeKb * 1024 > cfg.maxRepoBytes;
  if (cfg.mode === "clone" && connector.clone && !oversize) return { mode: "clone", oversize: false };
  return { mode: "api", oversize: cfg.mode === "clone" && Boolean(connector.clone) && oversize };
}

/** The files of a repo with no commits: none. */
const EMPTY_TREE: FileSource = { tree: async () => [], read: async () => null };

export interface CloneCounts {
  gitRequests: number;
  bytes: number;
}

/** Facts read from the clone's head commit: exact, and they replace the connector's heuristics. */
function cloneFacts(branch: string, headSha: string, committedAt: string): FactInput[] {
  return [
    { key: "git.default_branch", value: branch, confidence: "exact" },
    { key: "git.default_branch.head_sha", value: headSha, confidence: "exact" },
    { key: "git.default_branch.last_commit_at", value: committedAt, confidence: "exact" },
  ];
}

/**
 * Collect from a shallow clone: clone into a fresh temporary directory, run the analyzers through the
 * guarded directory file source, and delete the directory, also on failure (ADR-0019 decision 6).
 * An empty repo (no commits / no default branch) is not cloned: its tree is known to be empty, so file
 * facts say "absent" (as on the API path), not `unavailable`.
 */
export async function collectFromClone(opts: {
  git: GitClient;
  remote: GitRemote;
  head: RemoteHead;
  blobLimitBytes: number;
  historyWindowDays: number | null;
  baseFacts: Fact[];
  patterns: string[];
  probes?: ContentProbeInput[];
  /** File patterns whose text is captured for the judge (`files.content_ref`). */
  captures?: string[];
  clock: { now(): Date };
  counts: CloneCounts;
  log?: Logger;
}): Promise<{ facts: Fact[]; collectorVersions: Record<string, string>; problems: string[] }> {
  const { git, remote, head, counts } = opts;
  const analyzers = defaultAnalyzers({ patterns: opts.patterns, probes: opts.probes, captures: opts.captures });
  const run = (files: FileSource | null, base: Fact[]) =>
    runAnalyzers({ files, analyzers, baseFacts: base, clock: opts.clock });
  if (!head.sha || !head.branch) {
    // No commits: the last change is unknown, said explicitly so the repo isn't "missing a fact" on every run.
    const none = stampFacts(
      [{ key: "git.default_branch.last_commit_at", value: null, confidence: "unavailable" }],
      `collector:${GIT_COLLECTOR}@${GIT_COLLECTOR_VERSION}`,
      opts.clock.now().toISOString(),
    );
    const out = await run(EMPTY_TREE, [...opts.baseFacts, ...none]);
    return { ...out, problems: [...out.problems, "empty repository: no commits on the default branch"] };
  }

  const tmp = await mkdtemp(join(tmpdir(), "footing-collect-"));
  try {
    const clone = await git.shallowClone(remote, join(tmp, "repo"), {
      branch: head.branch,
      blobLimitBytes: opts.blobLimitBytes,
    });
    counts.gitRequests++;
    counts.bytes += clone.bytes;
    if (opts.historyWindowDays) {
      const since = new Date(opts.clock.now().getTime() - opts.historyWindowDays * DAY_MS);
      const fetched = await git.fetchHistory(remote, clone.dir, { branch: head.branch, since });
      counts.gitRequests++;
      counts.bytes += fetched.bytes;
      const commits = await git.log(clone.dir, { since });
      opts.log?.debug("history fetched", { commits: commits.length, days: opts.historyWindowDays });
    }
    const observedAt = opts.clock.now().toISOString();
    const source = `collector:${GIT_COLLECTOR}@${GIT_COLLECTOR_VERSION}`;
    const problems: string[] = [];
    const gitFacts = stampFacts(cloneFacts(clone.branch, clone.headSha, clone.committedAt), source, observedAt).filter(
      (f) => {
        const p = validateFactValue(f.key, f.value, f.confidence);
        if (p) problems.push(`${source}: ${p}`);
        return !p;
      },
    );
    const out = await run(directoryFileSource(clone.dir, { tree: clone.tree }), [...opts.baseFacts, ...gitFacts]);
    if (clone.omittedBlobs > 0) {
      opts.log?.debug("blobs over the limit not fetched", { count: clone.omittedBlobs, limit: opts.blobLimitBytes });
    }
    return {
      facts: out.facts,
      collectorVersions: { [`collector:${GIT_COLLECTOR}`]: GIT_COLLECTOR_VERSION, ...out.collectorVersions },
      problems: [...problems, ...out.problems],
    };
  } finally {
    await rm(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** The API content path (tree + file reads): the fallback, and the path for connectors without `clone`. */
export async function collectFromApi(opts: {
  connector: Connector;
  repo: RepoRef;
  ref: string;
  baseFacts: Fact[];
  patterns: string[];
  probes?: ContentProbeInput[];
  captures?: string[];
  clock: { now(): Date };
}) {
  const files = opts.connector.content ? contentFileSource(opts.connector.content, opts.repo, opts.ref) : null;
  return runAnalyzers({
    files,
    analyzers: defaultAnalyzers({ patterns: opts.patterns, probes: opts.probes, captures: opts.captures }),
    baseFacts: opts.baseFacts,
    clock: opts.clock,
  });
}
