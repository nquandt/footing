import { Database, type Statement } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  type AgentRunRecord,
  type Assessment,
  type AuditEvent,
  type CheckResult,
  type Connection,
  type Fact,
  type Namespace,
  newId,
  type Proposal,
  type RepoClaim,
  type Repository,
  type RulePackVersion,
  type Snapshot,
  type Suggestion,
} from "@footing/domain";
import type { CollectJobRecord, InventoryRow, RepositoryUpsert, Store, UnitOfWork, UsageRecord } from "@footing/ports";
import { migrate } from "./migrate.ts";

/** The newest assessment of each pack for one repo and evaluation (AssessmentRepo.latestByPack). */
const LATEST_BY_PACK = `SELECT a.* FROM assessments a WHERE a.repo_id = ? AND a.evaluation = ? AND a.id = (
    SELECT b.id FROM assessments b WHERE b.repo_id = a.repo_id AND b.evaluation = a.evaluation AND b.pack_id = a.pack_id
    ORDER BY b.created_at DESC, b.id DESC LIMIT 1) ORDER BY a.pack_id`;

export { migrate } from "./migrate.ts";
export { MIGRATIONS } from "./migrations.generated.ts";

type Row = Record<string, unknown>;
const json = (v: unknown) => JSON.stringify(v ?? null);
const parse = <T>(v: unknown): T => JSON.parse(String(v)) as T;
const bool = (v: unknown) => v === 1 || v === true;

/** Facts copied into inventory rows (cheap to read, used by the inventory table). */
export const INVENTORY_FACTS = [
  "git.default_branch.last_commit_at",
  "tech.languages",
  "tech.frameworks",
  "tech.build_tools",
  "codeowners.path",
  "codeowners.default_owners",
];

function toConnection(r: Row): Connection {
  return {
    id: String(r.id),
    kind: String(r.kind),
    displayName: String(r.display_name),
    host: String(r.host),
    scope: String(r.scope),
    config: parse(r.config),
    credentialRef: (r.credential_ref as string | null) ?? null,
    role: r.role as Connection["role"],
    enabled: bool(r.enabled),
  };
}

function toRepo(r: Row): Repository {
  return {
    id: String(r.id),
    key: String(r.key),
    externalId: String(r.external_id),
    connectionId: String(r.connection_id),
    namespaceId: String(r.namespace_id),
    name: String(r.name),
    path: String(r.path),
    url: String(r.url),
    defaultBranch: (r.default_branch as string | null) ?? null,
    archived: bool(r.archived),
    disabled: bool(r.disabled),
    fork: bool(r.fork),
    visibility: (r.visibility as Repository["visibility"]) ?? null,
    createdAt: (r.created_at as string | null) ?? null,
    pushedAt: (r.pushed_at as string | null) ?? null,
    sizeKb: r.size_kb === null || r.size_kb === undefined ? null : Number(r.size_kb),
    firstSeenAt: String(r.first_seen_at),
    lastSeenAt: String(r.last_seen_at),
    deletedAt: (r.deleted_at as string | null) ?? null,
  };
}

function toSuggestion(r: Row): Suggestion {
  return {
    id: String(r.id),
    repoId: String(r.repo_id),
    topicId: String(r.topic_id),
    checkIds: parse(r.check_ids),
    state: r.state as Suggestion["state"],
    stateReason: (r.state_reason as string | null) ?? null,
    snoozedUntil: (r.snoozed_until as string | null) ?? null,
    assigneeId: (r.assignee_id as string | null) ?? null,
    firstSeenAssessmentId: String(r.first_seen_assessment_id),
    lastSeenAssessmentId: String(r.last_seen_assessment_id),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function toProposal(r: Row): Proposal {
  return parse<Proposal>(r.doc);
}

function toAgentRun(r: Row): AgentRunRecord {
  return {
    id: String(r.id),
    proposalId: String(r.proposal_id),
    purpose: r.purpose as AgentRunRecord["purpose"],
    owner: { mode: String(r.owner_mode), subject: (r.owner_subject as string | null) ?? null },
    agent: String(r.agent),
    persona: String(r.persona),
    definition: String(r.definition),
    request: parse(r.request),
    externalRunId: (r.external_run_id as string | null) ?? null,
    status: r.status as AgentRunRecord["status"],
    pollCount: Number(r.poll_count),
    nextPollAt: String(r.next_poll_at),
    deadlineAt: (r.deadline_at as string | null) ?? null,
    output: r.output == null ? null : parse(r.output),
    errorCode: (r.error_code as string | null) ?? null,
    errorMessage: (r.error_message as string | null) ?? null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function toAuditEvent(r: Row): AuditEvent {
  return {
    id: String(r.id),
    actor: String(r.actor),
    action: String(r.action),
    target: String(r.target),
    data: parse(r.data),
    at: String(r.at),
  };
}

function toClaim(r: Row): RepoClaim {
  return {
    id: String(r.id),
    repoId: String(r.repo_id),
    owner: { kind: r.owner_kind as RepoClaim["owner"]["kind"], id: String(r.owner_id), name: String(r.owner_name) },
    claimedBy: String(r.claimed_by),
    claimedByName: String(r.claimed_by_name),
    claimedAt: String(r.claimed_at),
    endedAt: (r.ended_at as string | null) ?? null,
    endedBy: (r.ended_by as string | null) ?? null,
    endReason: (r.end_reason as RepoClaim["endReason"]) ?? null,
  };
}

function toCollectJob(r: Row): CollectJobRecord {
  return {
    id: String(r.id),
    repoId: String(r.repo_id),
    connectionId: String(r.connection_id),
    startedAt: String(r.started_at),
    finishedAt: String(r.finished_at),
    status: r.status as CollectJobRecord["status"],
    reason: String(r.reason),
    mode: r.mode as CollectJobRecord["mode"],
    apiCalls: Number(r.api_calls),
    apiNotModified: Number(r.api_not_modified),
    gitRequests: Number(r.git_requests),
    bytesFetched: Number(r.bytes_fetched),
    durationMs: Number(r.duration_ms),
    pushedAt: (r.pushed_at as string | null) ?? null,
    headSha: (r.head_sha as string | null) ?? null,
    notBefore: (r.not_before as string | null) ?? null,
    error: (r.error as string | null) ?? null,
  };
}

function toUsage(r: Row): UsageRecord {
  return {
    id: String(r.id),
    at: String(r.at),
    purpose: String(r.purpose),
    definition: String(r.definition),
    provider: String(r.provider),
    model: String(r.model),
    inputTokens: r.input_tokens === null || r.input_tokens === undefined ? null : Number(r.input_tokens),
    outputTokens: r.output_tokens === null || r.output_tokens === undefined ? null : Number(r.output_tokens),
    costUsd: r.cost_usd === null || r.cost_usd === undefined ? null : Number(r.cost_usd),
    runId: (r.run_id as string | null) ?? null,
    repoId: (r.repo_id as string | null) ?? null,
    checkId: (r.check_id as string | null) ?? null,
    correlationId: (r.correlation_id as string | null) ?? null,
  };
}

function toSnapshot(r: Row): Snapshot {
  return {
    id: String(r.id),
    repoId: String(r.repo_id),
    commitSha: (r.commit_sha as string | null) ?? null,
    collectedAt: String(r.collected_at),
    factCatalogVersion: String(r.fact_catalog_version),
    collectorVersions: parse(r.collector_versions),
    status: r.status as Snapshot["status"],
  };
}

function toFact(r: Row): Fact {
  const f: Fact = {
    key: String(r.key),
    value: parse(r.value),
    source: String(r.source),
    observedAt: String(r.observed_at),
  };
  if (r.confidence) f.confidence = r.confidence as Fact["confidence"];
  return f;
}

function toAssessment(r: Row): Assessment {
  return {
    id: String(r.id),
    repoId: String(r.repo_id),
    snapshotId: String(r.snapshot_id),
    packId: String(r.pack_id),
    packVersion: String(r.pack_version),
    engineVersion: String(r.engine_version),
    evaluation: r.evaluation as Assessment["evaluation"],
    policyDigest: (r.policy_digest as string | null) ?? null,
    level: Number(r.level),
    levelState: r.level_state as Assessment["levelState"],
    summary: parse(r.summary),
    createdAt: String(r.created_at),
  };
}

function toResult(r: Row): CheckResult {
  return {
    assessmentId: String(r.assessment_id),
    checkId: String(r.check_id),
    status: r.status as CheckResult["status"],
    reason: String(r.reason),
    evidence: parse(r.evidence),
  };
}

/**
 * Store on bun:sqlite (ADR-0003). One connection; writes are serialized through `tx`.
 * `path` = ":memory:" for tests.
 */
export function openSqliteStore(path: string | Database, opts: { readonly?: boolean } = {}): Store {
  const ownsDatabase = typeof path === "string";
  if (ownsDatabase && path !== ":memory:") mkdirSync(dirname(path as string), { recursive: true });
  const db = ownsDatabase
    ? new Database(path as string, opts.readonly ? { readonly: true } : { create: true })
    : (path as Database);
  db.run("PRAGMA busy_timeout = 5000");
  if (ownsDatabase && !opts.readonly) {
    db.run("PRAGMA journal_mode = WAL");
    db.run("PRAGMA synchronous = NORMAL");
  }
  db.run("PRAGMA foreign_keys = ON");
  if (ownsDatabase && !opts.readonly) migrate(db);

  // Own statement cache (not db.query's): close() finalizes every statement it made, so the file is
  // released at once. Statements left to GC keep the -wal/-shm files open, which locks the directory on
  // Windows and makes close(true) fail with "database is locked".
  const statements = new Map<string, Statement>();
  const stmt = (sql: string) => {
    let s = statements.get(sql);
    if (!s) {
      s = db.prepare(sql);
      statements.set(sql, s);
    }
    return s;
  };
  const all = (sql: string, ...params: unknown[]) => stmt(sql).all(...(params as never[])) as Row[];
  const one = (sql: string, ...params: unknown[]) => (stmt(sql).get(...(params as never[])) as Row | null) ?? null;
  const run = (sql: string, ...params: unknown[]) => stmt(sql).run(...(params as never[]));

  const latestAssessment = (repoId: string, evaluation = "canonical") =>
    one(
      "SELECT * FROM assessments WHERE repo_id = ? AND evaluation = ? ORDER BY created_at DESC, id DESC LIMIT 1",
      repoId,
      evaluation,
    );
  const latestSnapshot = (repoId: string) =>
    one(
      "SELECT * FROM snapshots WHERE repo_id = ? AND status = 'complete' ORDER BY collected_at DESC, id DESC LIMIT 1",
      repoId,
    );

  const uow: UnitOfWork = {
    connections: {
      async upsert(c) {
        run(
          `INSERT INTO connections (id, kind, display_name, host, scope, config, credential_ref, role, enabled)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, display_name = excluded.display_name, host = excluded.host,
             scope = excluded.scope, config = excluded.config, credential_ref = excluded.credential_ref,
             role = excluded.role, enabled = excluded.enabled`,
          c.id,
          c.kind,
          c.displayName,
          c.host,
          c.scope,
          json(c.config),
          c.credentialRef,
          c.role,
          c.enabled ? 1 : 0,
        );
      },
      async get(id) {
        const r = one("SELECT * FROM connections WHERE id = ?", id);
        return r ? toConnection(r) : null;
      },
      async list() {
        return all("SELECT * FROM connections ORDER BY id").map(toConnection);
      },
    },
    namespaces: {
      async upsert(ns) {
        const existing = one(
          "SELECT id FROM namespaces WHERE connection_id = ? AND path = ?",
          ns.connectionId,
          ns.path,
        );
        const id = existing ? String(existing.id) : newId("ns");
        run(
          `INSERT INTO namespaces (id, connection_id, kind, path, external_id) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, external_id = excluded.external_id`,
          id,
          ns.connectionId,
          ns.kind,
          ns.path,
          ns.externalId,
        );
        return { id, ...ns } satisfies Namespace;
      },
      async get(id) {
        const r = one("SELECT * FROM namespaces WHERE id = ?", id);
        return r
          ? {
              id: String(r.id),
              connectionId: String(r.connection_id),
              kind: r.kind as Namespace["kind"],
              path: String(r.path),
              externalId: String(r.external_id),
            }
          : null;
      },
    },
    repos: {
      async upsert(repo: RepositoryUpsert, seenAt: string) {
        const existing = one("SELECT id FROM repositories WHERE key = ?", repo.key);
        const id = existing ? String(existing.id) : newId("repo");
        run(
          `INSERT INTO repositories (id, key, external_id, connection_id, namespace_id, name, path, url, default_branch,
             archived, disabled, fork, visibility, created_at, pushed_at, size_kb, first_seen_at, last_seen_at, deleted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
           ON CONFLICT (id) DO UPDATE SET external_id = excluded.external_id, connection_id = excluded.connection_id,
             namespace_id = excluded.namespace_id, name = excluded.name, path = excluded.path, url = excluded.url,
             default_branch = excluded.default_branch, archived = excluded.archived, disabled = excluded.disabled,
             fork = excluded.fork, visibility = excluded.visibility, created_at = excluded.created_at,
             pushed_at = excluded.pushed_at, size_kb = excluded.size_kb, last_seen_at = excluded.last_seen_at, deleted_at = NULL`,
          id,
          repo.key,
          repo.externalId,
          repo.connectionId,
          repo.namespaceId,
          repo.name,
          repo.path,
          repo.url,
          repo.defaultBranch,
          repo.archived ? 1 : 0,
          repo.disabled ? 1 : 0,
          repo.fork ? 1 : 0,
          repo.visibility,
          repo.createdAt,
          repo.pushedAt,
          repo.sizeKb ?? null,
          seenAt,
          seenAt,
        );
        return toRepo(one("SELECT * FROM repositories WHERE id = ?", id) as Row);
      },
      async get(id) {
        const r = one("SELECT * FROM repositories WHERE id = ?", id);
        return r ? toRepo(r) : null;
      },
      async getByKey(key) {
        const r = one("SELECT * FROM repositories WHERE key = ?", key);
        return r ? toRepo(r) : null;
      },
      async list(filter = {}) {
        const where: string[] = [];
        const params: unknown[] = [];
        if (filter.connectionId) {
          where.push("connection_id = ?");
          params.push(filter.connectionId);
        }
        if (!filter.includeDeleted) where.push("deleted_at IS NULL");
        const sql = `SELECT * FROM repositories ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY key`;
        return all(sql, ...params).map(toRepo);
      },
      async markMissing(connectionId, seenIds, at) {
        const seen = new Set(seenIds);
        const missing = all("SELECT id FROM repositories WHERE connection_id = ? AND deleted_at IS NULL", connectionId)
          .map((r) => String(r.id))
          .filter((id) => !seen.has(id));
        for (const id of missing) run("UPDATE repositories SET deleted_at = ? WHERE id = ?", at, id);
        return missing.length;
      },
    },
    snapshots: {
      async create(s, facts) {
        run(
          `INSERT INTO snapshots (id, repo_id, commit_sha, collected_at, fact_catalog_version, collector_versions, status)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          s.id,
          s.repoId,
          s.commitSha,
          s.collectedAt,
          s.factCatalogVersion,
          json(s.collectorVersions),
          s.status,
        );
        for (const f of facts) {
          run(
            "INSERT INTO facts (snapshot_id, key, value, source, observed_at, confidence) VALUES (?, ?, ?, ?, ?, ?)",
            s.id,
            f.key,
            json(f.value),
            f.source,
            f.observedAt,
            f.confidence ?? null,
          );
        }
      },
      async latestForRepo(repoId) {
        const r = latestSnapshot(repoId);
        return r ? toSnapshot(r) : null;
      },
      async facts(snapshotId) {
        return all("SELECT * FROM facts WHERE snapshot_id = ? ORDER BY key", snapshotId).map(toFact);
      },
    },
    assessments: {
      async create(a, results) {
        run(
          `INSERT INTO assessments (id, repo_id, snapshot_id, pack_id, pack_version, engine_version, evaluation,
             policy_digest, level, level_state, summary, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          a.id,
          a.repoId,
          a.snapshotId,
          a.packId,
          a.packVersion,
          a.engineVersion,
          a.evaluation,
          a.policyDigest,
          a.level,
          a.levelState,
          json(a.summary),
          a.createdAt,
        );
        for (const r of results) {
          run(
            "INSERT INTO check_results (assessment_id, check_id, status, reason, evidence) VALUES (?, ?, ?, ?, ?)",
            a.id,
            r.checkId,
            r.status,
            r.reason,
            json(r.evidence),
          );
        }
      },
      async latestForRepo(repoId, evaluation = "canonical") {
        const r = latestAssessment(repoId, evaluation);
        return r ? toAssessment(r) : null;
      },
      async latestByPack(repoId, evaluation) {
        return all(LATEST_BY_PACK, repoId, evaluation).map(toAssessment);
      },
      async results(assessmentId) {
        return all("SELECT * FROM check_results WHERE assessment_id = ? ORDER BY check_id", assessmentId).map(toResult);
      },
    },
    rulepacks: {
      async register(v: RulePackVersion) {
        const existing = one(
          "SELECT digest FROM rulepack_versions WHERE pack_id = ? AND version = ?",
          v.packId,
          v.version,
        );
        // Published versions are immutable. Prerelease versions (e.g. 0.1.0-draft.1) are local drafts
        // and may change while they are edited.
        if (existing && existing.digest !== v.digest && !v.version.includes("-")) {
          throw new Error(`${v.packId}@${v.version} is already registered with a different digest`);
        }
        if (v.active) run("UPDATE rulepack_versions SET active = 0 WHERE pack_id = ?", v.packId);
        run(
          `INSERT INTO rulepack_versions (pack_id, version, digest, published_at, published_by, active) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (pack_id, version) DO UPDATE SET digest = excluded.digest, active = excluded.active`,
          v.packId,
          v.version,
          v.digest,
          v.publishedAt,
          v.publishedBy,
          v.active ? 1 : 0,
        );
      },
      async active(packId) {
        const r = one("SELECT * FROM rulepack_versions WHERE pack_id = ? AND active = 1", packId);
        return r
          ? {
              packId: String(r.pack_id),
              version: String(r.version),
              digest: String(r.digest),
              publishedAt: String(r.published_at),
              publishedBy: String(r.published_by),
              active: true,
            }
          : null;
      },
    },
    pins: {
      async list(userId) {
        return all("SELECT repo_id FROM pins WHERE user_id = ? ORDER BY created_at, repo_id", userId).map((r) =>
          String(r.repo_id),
        );
      },
      async add(userId, repoId, at) {
        run("INSERT OR IGNORE INTO pins (user_id, repo_id, created_at) VALUES (?, ?, ?)", userId, repoId, at);
      },
      async remove(userId, repoId) {
        run("DELETE FROM pins WHERE user_id = ? AND repo_id = ?", userId, repoId);
      },
    },
    judgments: {
      async get(key, at) {
        const r = one("SELECT judgment FROM judgment_cache WHERE key = ?", key);
        if (!r) return null;
        run("UPDATE judgment_cache SET last_hit_at = ?, hits = hits + 1 WHERE key = ?", at, key);
        return parse(r.judgment);
      },
      async put(key, judgment, at) {
        run(
          `INSERT INTO judgment_cache (key, rubric, skill, provider, model, judgment, created_at, last_hit_at, hits)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
           ON CONFLICT (key) DO UPDATE SET judgment = excluded.judgment, created_at = excluded.created_at,
             last_hit_at = excluded.last_hit_at`,
          key,
          judgment.rubric,
          judgment.skill,
          judgment.model.provider,
          judgment.model.name,
          json(judgment),
          at,
          at,
        );
      },
    },
    usage: {
      async record(u) {
        run(
          `INSERT INTO usage_records (id, at, purpose, definition, provider, model, input_tokens, output_tokens, cost_usd,
             run_id, repo_id, check_id, correlation_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          u.id,
          u.at,
          u.purpose,
          u.definition,
          u.provider,
          u.model,
          u.inputTokens,
          u.outputTokens,
          u.costUsd,
          u.runId,
          u.repoId,
          u.checkId,
          u.correlationId,
        );
      },
      async count(since, purpose) {
        const r = purpose
          ? one("SELECT COUNT(*) AS n FROM usage_records WHERE at >= ? AND purpose = ?", since, purpose)
          : one("SELECT COUNT(*) AS n FROM usage_records WHERE at >= ?", since);
        return Number(r?.n ?? 0);
      },
      async list(filter = {}) {
        return all(
          "SELECT * FROM usage_records WHERE at >= ? ORDER BY at DESC, id DESC LIMIT ?",
          filter.since ?? "",
          filter.limit ?? 1000,
        ).map(toUsage);
      },
    },
    runSignals: {
      async seen(webhookId) {
        return one("SELECT 1 AS n FROM agent_run_signals WHERE webhook_id = ?", webhookId) !== null;
      },
      async record(x) {
        const r = stmt(
          `INSERT INTO agent_run_signals (webhook_id, run_id, status, updated_at, received_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (webhook_id) DO NOTHING`,
        ).run(x.webhookId, x.runId, x.status, x.updatedAt, x.receivedAt);
        return r.changes > 0;
      },
      async latest(runId) {
        const r = one(
          `SELECT * FROM agent_run_signals WHERE run_id = ? ORDER BY updated_at DESC, received_at DESC LIMIT 1`,
          runId,
        );
        return r
          ? {
              webhookId: String(r.webhook_id),
              runId: String(r.run_id),
              status: String(r.status),
              updatedAt: String(r.updated_at),
              receivedAt: String(r.received_at),
            }
          : null;
      },
      async prune(before) {
        return stmt("DELETE FROM agent_run_signals WHERE received_at < ?").run(before).changes;
      },
    },
    suggestions: {
      async put(x) {
        run(
          `INSERT INTO suggestions (id, repo_id, topic_id, check_ids, state, state_reason, snoozed_until, assignee_id,
             first_seen_assessment_id, last_seen_assessment_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET check_ids = excluded.check_ids, state = excluded.state,
             state_reason = excluded.state_reason, snoozed_until = excluded.snoozed_until,
             assignee_id = excluded.assignee_id, last_seen_assessment_id = excluded.last_seen_assessment_id,
             updated_at = excluded.updated_at`,
          x.id,
          x.repoId,
          x.topicId,
          json(x.checkIds),
          x.state,
          x.stateReason,
          x.snoozedUntil,
          x.assigneeId,
          x.firstSeenAssessmentId,
          x.lastSeenAssessmentId,
          x.createdAt,
          x.updatedAt,
        );
      },
      async get(id) {
        const r = one("SELECT * FROM suggestions WHERE id = ?", id);
        return r ? toSuggestion(r) : null;
      },
      async list(filter = {}) {
        const where: string[] = [];
        const params: unknown[] = [];
        if (filter.repoId) {
          where.push("repo_id = ?");
          params.push(filter.repoId);
        }
        if (filter.topicId) {
          where.push("topic_id = ?");
          params.push(filter.topicId);
        }
        if (filter.states) {
          if (filter.states.length === 0) return [];
          where.push(`state IN (${filter.states.map(() => "?").join(", ")})`);
          params.push(...filter.states);
        }
        const sql = `SELECT * FROM suggestions ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY repo_id, topic_id`;
        // Cached like the rest (close() finalizes them): one statement per filter shape, a handful at most.
        return all(sql, ...params).map(toSuggestion);
      },
    },
    proposals: {
      async put(p) {
        run(
          `INSERT INTO proposals (id, repo_id, topic_id, suggestion_id, requested_by, owner_mode, owner_subject, status,
             created_at, updated_at, expires_at, doc)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at,
             expires_at = excluded.expires_at, doc = excluded.doc`,
          p.id,
          p.repoId,
          p.topicId,
          p.suggestionId,
          p.requestedBy,
          p.owner.mode,
          p.owner.subject,
          p.status,
          p.createdAt,
          p.updatedAt,
          p.expiresAt,
          json(p),
        );
      },
      async get(id) {
        const r = one("SELECT doc FROM proposals WHERE id = ?", id);
        return r ? toProposal(r) : null;
      },
      async list(filter = {}) {
        const where: string[] = [];
        const params: unknown[] = [];
        for (const [col, v] of [
          ["repo_id", filter.repoId],
          ["topic_id", filter.topicId],
          ["requested_by", filter.requestedBy],
        ] as const) {
          if (v) {
            where.push(`${col} = ?`);
            params.push(v);
          }
        }
        if (filter.statuses) {
          if (filter.statuses.length === 0) return [];
          where.push(`status IN (${filter.statuses.map(() => "?").join(", ")})`);
          params.push(...filter.statuses);
        }
        const sql = `SELECT doc FROM proposals ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
          ORDER BY created_at DESC, id DESC LIMIT ?`;
        return all(sql, ...params, filter.limit ?? 500).map(toProposal);
      },
      async countSince(repoId, since) {
        const r = one("SELECT COUNT(*) AS n FROM proposals WHERE repo_id = ? AND created_at >= ?", repoId, since);
        return Number(r?.n ?? 0);
      },
    },
    agentRuns: {
      async put(x) {
        run(
          `INSERT INTO agent_runs (id, proposal_id, purpose, owner_mode, owner_subject, agent, persona, definition,
             request, external_run_id, status, poll_count, next_poll_at, deadline_at, output, error_code, error_message,
             created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET external_run_id = excluded.external_run_id, status = excluded.status,
             poll_count = excluded.poll_count, next_poll_at = excluded.next_poll_at, deadline_at = excluded.deadline_at,
             output = excluded.output, error_code = excluded.error_code, error_message = excluded.error_message,
             updated_at = excluded.updated_at`,
          x.id,
          x.proposalId,
          x.purpose,
          x.owner.mode,
          x.owner.subject,
          x.agent,
          x.persona,
          x.definition,
          json(x.request),
          x.externalRunId,
          x.status,
          x.pollCount,
          x.nextPollAt,
          x.deadlineAt,
          x.output === null ? null : json(x.output),
          x.errorCode,
          x.errorMessage,
          x.createdAt,
          x.updatedAt,
        );
      },
      async get(id) {
        const r = one("SELECT * FROM agent_runs WHERE id = ?", id);
        return r ? toAgentRun(r) : null;
      },
      async ofProposal(proposalId) {
        return all("SELECT * FROM agent_runs WHERE proposal_id = ? ORDER BY created_at, id", proposalId).map(
          toAgentRun,
        );
      },
      async ofProposals(proposalIds) {
        if (proposalIds.length === 0) return [];
        return all(
          `SELECT * FROM agent_runs WHERE proposal_id IN (SELECT value FROM json_each(?))
           ORDER BY proposal_id, created_at, id`,
          JSON.stringify(proposalIds),
        ).map(toAgentRun);
      },
      async active() {
        return all(
          `SELECT * FROM agent_runs WHERE status IN ('pending', 'queued', 'running', 'resuming')
           ORDER BY created_at, id`,
        ).map(toAgentRun);
      },
    },
    audit: {
      async record(e) {
        run(
          "INSERT INTO audit_events (id, actor, action, target, data, at) VALUES (?, ?, ?, ?, ?, ?)",
          e.id,
          e.actor,
          e.action,
          e.target,
          json(e.data),
          e.at,
        );
      },
      async list(filter = {}) {
        const rows = filter.target
          ? all(
              "SELECT * FROM audit_events WHERE target = ? ORDER BY at DESC, rowid DESC LIMIT ?",
              filter.target,
              filter.limit ?? 100,
            )
          : all("SELECT * FROM audit_events ORDER BY at DESC, rowid DESC LIMIT ?", filter.limit ?? 100);
        return rows.map(toAuditEvent);
      },
    },
    claims: {
      async put(c) {
        run(
          `INSERT INTO repo_claims (id, repo_id, owner_kind, owner_id, owner_name, claimed_by, claimed_by_name,
             claimed_at, ended_at, ended_by, end_reason)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET ended_at = excluded.ended_at, ended_by = excluded.ended_by,
             end_reason = excluded.end_reason`,
          c.id,
          c.repoId,
          c.owner.kind,
          c.owner.id,
          c.owner.name,
          c.claimedBy,
          c.claimedByName,
          c.claimedAt,
          c.endedAt,
          c.endedBy,
          c.endReason,
        );
      },
      async active(repoId) {
        const r = one("SELECT * FROM repo_claims WHERE repo_id = ? AND ended_at IS NULL", repoId);
        return r ? toClaim(r) : null;
      },
      async listActive() {
        return all("SELECT * FROM repo_claims WHERE ended_at IS NULL ORDER BY repo_id").map(toClaim);
      },
      async history(repoId) {
        return all("SELECT * FROM repo_claims WHERE repo_id = ? ORDER BY claimed_at DESC, id DESC", repoId).map(
          toClaim,
        );
      },
    },
    handles: {
      async get(userId, platform) {
        const r = one("SELECT handle FROM user_handles WHERE user_id = ? AND platform = ?", userId, platform);
        return r ? String(r.handle) : null;
      },
      async set(userId, platform, handle, at) {
        run(
          `INSERT INTO user_handles (user_id, platform, handle, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (user_id, platform) DO UPDATE SET handle = excluded.handle, updated_at = excluded.updated_at`,
          userId,
          platform,
          handle,
          at,
        );
      },
    },
    collectJobs: {
      async create(j) {
        run(
          `INSERT INTO collect_jobs (id, repo_id, connection_id, started_at, finished_at, status, reason, mode, api_calls,
             api_not_modified, git_requests, bytes_fetched, duration_ms, pushed_at, head_sha, not_before, error)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          j.id,
          j.repoId,
          j.connectionId,
          j.startedAt,
          j.finishedAt,
          j.status,
          j.reason,
          j.mode,
          j.apiCalls,
          j.apiNotModified,
          j.gitRequests,
          j.bytesFetched,
          j.durationMs,
          j.pushedAt,
          j.headSha,
          j.notBefore,
          j.error,
        );
      },
      async lastCollected(repoId) {
        const r = one(
          "SELECT * FROM collect_jobs WHERE repo_id = ? AND status = 'collected' ORDER BY started_at DESC, id DESC LIMIT 1",
          repoId,
        );
        return r ? toCollectJob(r) : null;
      },
      async list(filter = {}) {
        const rows = filter.repoId
          ? all(
              "SELECT * FROM collect_jobs WHERE repo_id = ? ORDER BY started_at DESC, id DESC LIMIT ?",
              filter.repoId,
              filter.limit ?? 100,
            )
          : all("SELECT * FROM collect_jobs ORDER BY started_at DESC, id DESC LIMIT ?", filter.limit ?? 100);
        return rows.map(toCollectJob);
      },
    },
  };

  let queue: Promise<unknown> = Promise.resolve();

  return {
    tx<T>(fn: (u: UnitOfWork) => Promise<T>): Promise<T> {
      const next = queue.then(async () => {
        db.run("BEGIN IMMEDIATE");
        try {
          const out = await fn(uow);
          db.run("COMMIT");
          return out;
        } catch (err) {
          db.run("ROLLBACK");
          throw err;
        }
      });
      queue = next.catch(() => undefined);
      return next;
    },
    httpCache: {
      async get(key) {
        const r = one("SELECT * FROM http_cache WHERE key = ?", key);
        return r
          ? {
              etag: String(r.etag),
              status: Number(r.status),
              headers: parse<Record<string, string>>(r.headers),
              body: new Uint8Array(r.body as Uint8Array),
              storedAt: String(r.stored_at),
            }
          : null;
      },
      async put(key, e) {
        run(
          `INSERT INTO http_cache (key, etag, status, headers, body, stored_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (key) DO UPDATE SET etag = excluded.etag, status = excluded.status, headers = excluded.headers,
             body = excluded.body, stored_at = excluded.stored_at`,
          key,
          e.etag,
          e.status,
          json(e.headers),
          e.body,
          e.storedAt,
        );
      },
    },
    read: {
      async assessmentHistory(filter = {}) {
        const rows = filter.repoId
          ? all(
              "SELECT * FROM assessments WHERE evaluation = 'canonical' AND repo_id = ? ORDER BY created_at, id",
              filter.repoId,
            )
          : all("SELECT * FROM assessments WHERE evaluation = 'canonical' ORDER BY created_at, id");
        return rows.map((r) => {
          const a = toAssessment(r);
          return {
            id: a.id,
            repoId: a.repoId,
            packId: a.packId,
            packVersion: a.packVersion,
            level: a.level,
            levelState: a.levelState,
            counts: a.summary.counts,
            createdAt: a.createdAt,
          };
        });
      },
      async assessmentDetail(assessmentId) {
        const r = one("SELECT * FROM assessments WHERE id = ?", assessmentId);
        if (!r) return null;
        return {
          assessment: toAssessment(r),
          results: all("SELECT * FROM check_results WHERE assessment_id = ? ORDER BY check_id", assessmentId).map(
            toResult,
          ),
        };
      },
      async inventory(filter = {}) {
        const where = ["r.deleted_at IS NULL"];
        const params: unknown[] = [];
        if (filter.connectionId) {
          where.push("r.connection_id = ?");
          params.push(filter.connectionId);
        }
        if (filter.archived !== undefined) {
          where.push("r.archived = ?");
          params.push(filter.archived ? 1 : 0);
        }
        if (filter.q) {
          where.push("(r.name LIKE ? OR r.key LIKE ?)");
          params.push(`%${filter.q}%`, `%${filter.q}%`);
        }
        const rows = all(
          `SELECT r.*, c.kind AS c_kind, c.display_name AS c_display_name, n.path AS ns_path
           FROM repositories r JOIN connections c ON c.id = r.connection_id JOIN namespaces n ON n.id = r.namespace_id
           WHERE ${where.join(" AND ")} ORDER BY r.key`,
          ...params,
        );
        const placeholders = INVENTORY_FACTS.map(() => "?").join(", ");
        return rows.map((r): InventoryRow => {
          const repo = toRepo(r);
          const a = latestAssessment(repo.id);
          const snap = latestSnapshot(repo.id);
          const facts: Record<string, unknown> = {};
          if (snap) {
            for (const f of all(
              `SELECT key, value FROM facts WHERE snapshot_id = ? AND key IN (${placeholders})`,
              snap.id,
              ...INVENTORY_FACTS,
            )) {
              facts[String(f.key)] = parse(f.value);
            }
          }
          return {
            repo,
            connection: { id: repo.connectionId, kind: String(r.c_kind), displayName: String(r.c_display_name) },
            namespacePath: String(r.ns_path),
            assessment: a
              ? {
                  ...toAssessment(a),
                  results: all("SELECT * FROM check_results WHERE assessment_id = ? ORDER BY check_id", a.id).map(
                    toResult,
                  ),
                }
              : null,
            facts,
          };
        });
      },
    },
    close() {
      for (const s of statements.values()) {
        if (ownsDatabase) s.finalize();
        else {
          try {
            s.finalize();
          } catch {
            // The handoff owns and may already have closed this database.
          }
        }
      }
      statements.clear();
      if (ownsDatabase) db.close(true);
    },
  };
}
