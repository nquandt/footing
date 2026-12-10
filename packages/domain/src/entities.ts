import { z } from "zod";

// Entities from docs/specs/domain-model.md. Phase 0.5 covers the inventory and assessment slice:
// Connection, Namespace, Repository, Snapshot, Fact, RulePackVersion, Assessment, CheckResult.

const isoDate = z.iso.datetime({ offset: true });

export const ConnectionRole = z.enum(["reader", "contributor"]);
export type ConnectionRole = z.infer<typeof ConnectionRole>;

export const Connection = z.object({
  id: z.string().min(1),
  kind: z.string().min(1),
  displayName: z.string(),
  host: z.string(),
  /** org / enterprise / ADO org / local path; free text for display and filtering. */
  scope: z.string(),
  /** Connector-specific config, validated by the connector module's configSchema. */
  config: z.record(z.string(), z.unknown()),
  credentialRef: z.string().nullable(),
  role: ConnectionRole,
  enabled: z.boolean(),
});
export type Connection = z.infer<typeof Connection>;

export const NamespaceKind = z.enum(["org", "project", "group", "user"]);
export type NamespaceKind = z.infer<typeof NamespaceKind>;

export const Namespace = z.object({
  id: z.string(),
  connectionId: z.string(),
  kind: NamespaceKind,
  path: z.string(),
  externalId: z.string(),
});
export type Namespace = z.infer<typeof Namespace>;

export const Visibility = z.enum(["public", "internal", "private"]);
export type Visibility = z.infer<typeof Visibility>;

export const Repository = z.object({
  id: z.string(),
  key: z.string(),
  externalId: z.string(),
  connectionId: z.string(),
  namespaceId: z.string(),
  name: z.string(),
  /** Platform-native path: org/repo, org/project/repo. */
  path: z.string(),
  url: z.string(),
  defaultBranch: z.string().nullable(),
  archived: z.boolean(),
  disabled: z.boolean(),
  fork: z.boolean(),
  visibility: Visibility.nullable(),
  createdAt: isoDate.nullable(),
  pushedAt: isoDate.nullable(),
  /** Size from discovery in KiB (GitHub `size`; ADO `size` bytes / 1024). Picks clone vs API collect. */
  sizeKb: z.number().nonnegative().nullable().optional(),
  firstSeenAt: isoDate,
  lastSeenAt: isoDate,
  deletedAt: isoDate.nullable(),
});
export type Repository = z.infer<typeof Repository>;

export const FactConfidence = z.enum(["exact", "derived", "heuristic", "unavailable"]);
export type FactConfidence = z.infer<typeof FactConfidence>;

/** docs/specs/facts.md#shape */
export const Fact = z.object({
  key: z.string().min(1),
  value: z.unknown(),
  /** "connector:github@0.1.0", "analyzer:tech-detect@0.1.0" */
  source: z.string().min(1),
  observedAt: isoDate,
  confidence: FactConfidence.optional(),
});
export type Fact = z.infer<typeof Fact>;

export const SnapshotStatus = z.enum(["collecting", "complete", "failed"]);
export const Snapshot = z.object({
  id: z.string(),
  repoId: z.string(),
  commitSha: z.string().nullable(),
  collectedAt: isoDate,
  factCatalogVersion: z.string(),
  collectorVersions: z.record(z.string(), z.string()),
  status: SnapshotStatus,
});
export type Snapshot = z.infer<typeof Snapshot>;

export const RulePackVersion = z.object({
  packId: z.string(),
  version: z.string(),
  digest: z.string(),
  publishedAt: isoDate,
  publishedBy: z.string(),
  active: z.boolean(),
});
export type RulePackVersion = z.infer<typeof RulePackVersion>;

/** docs/specs/domain-model.md#checkresultstatus */
export const CheckStatus = z.enum(["pass", "fail", "warn", "not_applicable", "unknown", "error"]);
export type CheckStatus = z.infer<typeof CheckStatus>;

export const CheckResult = z.object({
  assessmentId: z.string(),
  checkId: z.string(),
  status: CheckStatus,
  reason: z.string(),
  evidence: z.unknown(),
});
export type CheckResult = z.infer<typeof CheckResult>;

export const LevelState = z.enum(["confirmed", "unconfirmed"]);
export type LevelState = z.infer<typeof LevelState>;

export const CategoryLevel = z.object({ level: z.number().int().min(0), levelState: LevelState });
export type CategoryLevel = z.infer<typeof CategoryLevel>;

export const AssessmentSummary = z.object({
  counts: z.record(CheckStatus, z.number().int()),
  /** Level per levelled category. */
  levels: z.record(z.string(), CategoryLevel),
});
export type AssessmentSummary = z.infer<typeof AssessmentSummary>;

export const Assessment = z.object({
  id: z.string(),
  repoId: z.string(),
  snapshotId: z.string(),
  packId: z.string(),
  packVersion: z.string(),
  engineVersion: z.string(),
  evaluation: z.enum(["canonical", "policy"]),
  policyDigest: z.string().nullable(),
  /** Level of the first levelled category (agent readiness); per-category levels are in the summary. */
  level: z.number().int().min(0),
  levelState: LevelState,
  summary: AssessmentSummary,
  createdAt: isoDate,
});
export type Assessment = z.infer<typeof Assessment>;

/** Counts toward level? (domain-model.md#checkresultstatus) */
export function statusAllowsLevel(status: CheckStatus): boolean {
  return status === "pass" || status === "warn" || status === "not_applicable";
}

export function statusUnconfirms(status: CheckStatus): boolean {
  return status === "unknown" || status === "error";
}

/** Every write action by a person or the platform (domain-model.md). `actor` is a user id or `footing`. */
export const AuditEvent = z.object({
  id: z.string(),
  actor: z.string(),
  /** e.g. `suggestion.snooze`, `suggestion.state`. */
  action: z.string(),
  /** The thing acted on: an entity id. */
  target: z.string(),
  data: z.record(z.string(), z.unknown()),
  at: isoDate,
});
export type AuditEvent = z.infer<typeof AuditEvent>;
