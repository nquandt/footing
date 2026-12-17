import type {
  AgentRunRecord,
  Assessment,
  AuditEvent,
  CheckResult,
  Connection,
  Fact,
  Judgment,
  Namespace,
  Proposal,
  ProposalStatus,
  RepoClaim,
  Repository,
  RulePackVersion,
  Snapshot,
  Suggestion,
  SuggestionState,
} from "@footing/domain";
import type { HttpCache } from "./runtime.ts";

// Store port, docs/specs/storage.md. Repository-style interfaces per aggregate with a unit of
// work. Phase 0.5 has the inventory and assessment aggregates only.

export interface Store {
  tx<T>(fn: (uow: UnitOfWork) => Promise<T>): Promise<T>;
  read: ReadModels;
  /** ETag cache for ctx.http (outside units of work: a lost entry only costs a full response). */
  httpCache: HttpCache;
  close(): void;
}

export interface UnitOfWork {
  connections: ConnectionRepo;
  namespaces: NamespaceRepo;
  repos: RepositoryRepo;
  snapshots: SnapshotRepo;
  assessments: AssessmentRepo;
  rulepacks: RulePackRepo;
  collectJobs: CollectJobRepo;
  pins: PinRepo;
  judgments: JudgmentCacheRepo;
  usage: UsageRepo;
  runSignals: RunSignalRepo;
  suggestions: SuggestionRepo;
  proposals: ProposalRepo;
  agentRuns: AgentRunRepo;
  audit: AuditRepo;
  claims: ClaimRepo;
  handles: HandleRepo;
}

/**
 * Claims of the `manual` ownership source (docs/specs/ownership.md): at most one active claim per repo (the store
 * refuses a second); ended claims stay as history.
 */
export interface ClaimRepo {
  /** Insert, or replace the stored one with the same id. Throws when a second active claim would exist for a repo. */
  put(c: RepoClaim): Promise<void>;
  /** The repo's active claim, or null. */
  active(repoId: string): Promise<RepoClaim | null>;
  /** Every active claim. */
  listActive(): Promise<RepoClaim[]>;
  /** Every claim of a repo, active and ended, newest first. */
  history(repoId: string): Promise<RepoClaim[]>;
}

/** The CODEOWNERS handle a person typed last, per platform (`github`, `azure-devops`), for the next form. */
export interface HandleRepo {
  get(userId: string, platform: string): Promise<string | null>;
  set(userId: string, platform: string, handle: string, at: string): Promise<void>;
}

/**
 * The judgment cache (docs/specs/agent-tasks.md#judge-footing-judge): a judgment per key, where the key digests the
 * task, the rubric and skill versions, the agent and persona, the graded files' hashes and the fact values. A
 * repo whose graded files did not change is not graded again.
 */
export interface JudgmentCacheRepo {
  /** The cached judgment, and marks the hit (retention counts from the last hit). */
  get(key: string, at: string): Promise<Judgment | null>;
  put(key: string, judgment: Judgment, at: string): Promise<void>;
}

/**
 * One agent run Footing owns (Judge now; service-owned runs later). A row per run submitted, whatever its end, so
 * the daily run cap counts every run. Tokens, provider and model come from the run's `result.usage` when the host
 * reports it (null tokens otherwise); a GitHub Copilot run has no USD price, so cost is null unless the host gives one.
 */
export interface UsageRecord {
  id: string;
  at: string;
  /** `judge`. */
  purpose: string;
  /** `footing-judge@<skill version>`. */
  definition: string;
  /** From the run's usage; else `agent`. */
  provider: string;
  /** From the run's usage; else `<agent>/<persona>`. */
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  /** The host's run id; null when the submit itself was refused. */
  runId: string | null;
  repoId: string | null;
  checkId: string | null;
  correlationId: string | null;
}

export interface UsageRepo {
  record(u: UsageRecord): Promise<void>;
  /** Records with `at >= since` (ISO), for a purpose or all: the runs of the daily run cap. */
  count(since: string, purpose?: string): Promise<number>;
  list(filter?: { since?: string; limit?: number }): Promise<UsageRecord[]>;
}

/**
 * A verified run webhook (docs/specs/agent-tasks.md#webhooks): the run's status and `updatedAt` as Footing read them
 * from Agent Plane after the webhook came. One per `webhook-id`.
 */
export interface RunSignal {
  webhookId: string;
  runId: string;
  status: string;
  updatedAt: string;
  receivedAt: string;
}

export interface RunSignalRepo {
  /** Has a delivery with this `webhook-id` been handled? (A retry repeats the id.) */
  seen(webhookId: string): Promise<boolean>;
  /** Keeps the signal; false when its `webhook-id` was already kept. */
  record(s: RunSignal): Promise<boolean>;
  /** The newest signal of a run (by the run's `updatedAt`), or null. */
  latest(runId: string): Promise<RunSignal | null>;
  /** Drops signals received before `before` (ISO); returns how many. Retries end ~28 h after a change. */
  prune(before: string): Promise<number>;
}

/** Opportunities, one per (repo, topic) (domain-model.md#suggestionstate). */
export interface SuggestionRepo {
  /** Insert, or replace the stored one with the same id. */
  put(s: Suggestion): Promise<void>;
  get(id: string): Promise<Suggestion | null>;
  /** Stored states: a snooze past its date reads `snoozed` here; callers apply `wake`. */
  list(filter?: { repoId?: string; topicId?: string; states?: SuggestionState[] }): Promise<Suggestion[]>;
}

/** Proposals (Phase 3): drafted changes, their checks and their pull requests. */
export interface ProposalRepo {
  /** Insert, or replace the stored one with the same id. */
  put(p: Proposal): Promise<void>;
  get(id: string): Promise<Proposal | null>;
  /** Newest first. */
  list(filter?: {
    repoId?: string;
    topicId?: string;
    requestedBy?: string;
    statuses?: readonly ProposalStatus[];
    limit?: number;
  }): Promise<Proposal[]>;
  /** Proposals of a repo created at or after `since` (ISO): the per-repo daily limit. */
  countSince(repoId: string, since: string): Promise<number>;
}

/** Propose runs Footing submitted (the `agent_runs` table). */
export interface AgentRunRepo {
  put(r: AgentRunRecord): Promise<void>;
  get(id: string): Promise<AgentRunRecord | null>;
  /** The runs of a proposal, oldest first. */
  ofProposal(proposalId: string): Promise<AgentRunRecord[]>;
  /** The runs of many proposals in one query, by proposal id, then oldest first (a list page reads them at once). */
  ofProposals(proposalIds: readonly string[]): Promise<AgentRunRecord[]>;
  /** Runs not done (pending, queued, running, resuming), oldest first. */
  active(): Promise<AgentRunRecord[]>;
}

/** Every write action by a person or the platform (api.md: every mutating endpoint writes one). */
export interface AuditRepo {
  record(e: AuditEvent): Promise<void>;
  list(filter?: { target?: string; limit?: number }): Promise<AuditEvent[]>;
}

/** Repos a person pinned in the web app: their own short list, nothing else depends on it. */
export interface PinRepo {
  list(userId: string): Promise<string[]>;
  add(userId: string, repoId: string, at: string): Promise<void>;
  remove(userId: string, repoId: string): Promise<void>;
}

/** One collect job and its counts (ADR-0019 decision 7). */
export interface CollectJobRecord {
  id: string;
  repoId: string;
  connectionId: string;
  startedAt: string;
  finishedAt: string;
  /** collected: new snapshot; skipped: unchanged, no snapshot; deferred: budget spent; failed. */
  status: "collected" | "skipped" | "deferred" | "failed";
  /** Why it was collected (new, pushed, head_changed, missing_facts, refresh, forced) or skipped. */
  reason: string;
  /** clone | api | none (skipped before choosing). */
  mode: "clone" | "api" | "none";
  apiCalls: number;
  apiNotModified: number;
  gitRequests: number;
  bytesFetched: number;
  durationMs: number;
  /** pushedAt from discovery when the job ran: the next job compares against it. */
  pushedAt: string | null;
  headSha: string | null;
  notBefore: string | null;
  error: string | null;
}

export interface CollectJobRepo {
  create(job: CollectJobRecord): Promise<void>;
  /** Latest job with status `collected` for the repo. */
  lastCollected(repoId: string): Promise<CollectJobRecord | null>;
  list(filter?: { repoId?: string; limit?: number }): Promise<CollectJobRecord[]>;
}

export interface ConnectionRepo {
  upsert(c: Connection): Promise<void>;
  get(id: string): Promise<Connection | null>;
  list(): Promise<Connection[]>;
}

export interface NamespaceRepo {
  /** Upsert by (connectionId, path); returns the stored namespace with its id. */
  upsert(ns: Omit<Namespace, "id">): Promise<Namespace>;
  get(id: string): Promise<Namespace | null>;
}

export type RepositoryUpsert = Omit<Repository, "id" | "firstSeenAt" | "lastSeenAt" | "deletedAt">;

export interface RepositoryRepo {
  /** Upsert by key; keeps id and firstSeenAt, sets lastSeenAt, clears deletedAt. */
  upsert(repo: RepositoryUpsert, seenAt: string): Promise<Repository>;
  get(id: string): Promise<Repository | null>;
  getByKey(key: string): Promise<Repository | null>;
  list(filter?: { connectionId?: string; includeDeleted?: boolean }): Promise<Repository[]>;
  /** Soft-delete repos of a connection that weren't seen in the latest discovery. */
  markMissing(connectionId: string, seenIds: string[], at: string): Promise<number>;
}

export interface SnapshotRepo {
  create(snapshot: Snapshot, facts: Fact[]): Promise<void>;
  latestForRepo(repoId: string): Promise<Snapshot | null>;
  facts(snapshotId: string): Promise<Fact[]>;
}

export interface AssessmentRepo {
  create(assessment: Assessment, results: CheckResult[]): Promise<void>;
  latestForRepo(repoId: string, evaluation?: "canonical" | "policy"): Promise<Assessment | null>;
  /** The newest assessment of each pack for a repo and evaluation, by pack id (team views: `policy`). */
  latestByPack(repoId: string, evaluation: "canonical" | "policy"): Promise<Assessment[]>;
  results(assessmentId: string): Promise<CheckResult[]>;
}

export interface RulePackRepo {
  /** Register a version; no-op when (packId, version) exists with the same digest. Throws on a digest change. */
  register(v: RulePackVersion): Promise<void>;
  active(packId: string): Promise<RulePackVersion | null>;
}

/** Query-optimized reads for the API. */
export interface ReadModels {
  inventory(filter?: { connectionId?: string; q?: string; archived?: boolean }): Promise<InventoryRow[]>;
  /** Canonical assessments, oldest first, without results: level history and trends. */
  assessmentHistory(filter?: { repoId?: string }): Promise<AssessmentPoint[]>;
  /** Check results with evidence for one assessment, and the facts of its snapshot. */
  assessmentDetail(assessmentId: string): Promise<{ assessment: Assessment; results: CheckResult[] } | null>;
}

export interface AssessmentPoint {
  id: string;
  repoId: string;
  packId: string;
  packVersion: string;
  level: number;
  levelState: Assessment["levelState"];
  counts: Assessment["summary"]["counts"];
  createdAt: string;
}

export interface InventoryRow {
  repo: Repository;
  connection: { id: string; kind: string; displayName: string };
  namespacePath: string;
  assessment: (Assessment & { results: CheckResult[] }) | null;
  /** Selected facts from the latest snapshot (tech, codeowners, last change). */
  facts: Record<string, unknown>;
}
