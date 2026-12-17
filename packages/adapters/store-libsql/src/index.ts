/**
 * The Store (docs/specs/storage.md) on a remote SQLite database served over Hrana, the libSQL protocol: sqliteless
 * (github.com/nquandt/sqliteless). The lease, the restore and Litestream run inside the database service, not in this
 * process (platform ADR 0017). The server selects it with FOOTING_DB_URL (apps/server/src/database.ts); the local file
 * (store-sqlite) stays the default.
 *
 * - The client is `@libsql/client/web` (HTTP only): no native module in the image.
 * - The schema is the file store's: the same migrations, given by the caller (`migrations`), applied in one batch.
 * - `tx` is a Hrana interactive transaction (BEGIN IMMEDIATE on the server, sent with the first statement; COMMIT is
 *   one more round trip). A mutex keeps the transactions of this process one at a time, as the file store's queue
 *   does, so the server sees no busy wait from us.
 * - Each call is a network round trip, so a write of many rows is one batch and the read models read in one batch:
 *   `read.inventory` is 4 queries in one request whatever the number of repos (the file store runs 4 per repo).
 * - Values: integers come back as JS numbers (`intMode: "number"`), a blob as an ArrayBuffer (copied to a Uint8Array).
 *   Rows are copied to plain objects (libSQL rows are array-like with the columns as extra properties).
 * - A reset or refused connection, or a 502/503/504 of the gateway, is a StoreUnavailableError (HTTP 503).
 */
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
import {
  type Client,
  createClient,
  type InStatement,
  type InValue,
  type ResultSet,
  type Transaction,
} from "@libsql/client/web";
import { migrateLibsql } from "./migrate.ts";
import { guard } from "./unavailable.ts";

/** The newest assessment of each pack for one repo and evaluation (AssessmentRepo.latestByPack). */
const LATEST_BY_PACK = `SELECT a.* FROM assessments a WHERE a.repo_id = ? AND a.evaluation = ? AND a.id = (
    SELECT b.id FROM assessments b WHERE b.repo_id = a.repo_id AND b.evaluation = a.evaluation AND b.pack_id = a.pack_id
    ORDER BY b.created_at DESC, b.id DESC LIMIT 1) ORDER BY a.pack_id`;

export { migrateLibsql, splitSql } from "./migrate.ts";
export { StoreUnavailableError, unavailable } from "./unavailable.ts";

export interface LibsqlSettings {
  /** http(s)://host/<db>/ (sqliteless: the database URL, ending in "/"). */
  url: string;
  /** The bearer token of the database (sqliteless token mode); unset for an open local server. */
  authToken?: string;
}

type Row = Record<string, unknown>;
const json = (v: unknown) => JSON.stringify(v ?? null);
const parse = <T>(v: unknown): T => JSON.parse(String(v)) as T;
const bool = (v: unknown) => v === 1 || v === true;
const str = (v: unknown) => (v === null || v === undefined ? null : String(v));
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

/** Facts copied into inventory rows (the same list as the file store's INVENTORY_FACTS). */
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
    credentialRef: str(r.credential_ref),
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
    defaultBranch: str(r.default_branch),
    archived: bool(r.archived),
    disabled: bool(r.disabled),
    fork: bool(r.fork),
    visibility: (r.visibility as Repository["visibility"]) ?? null,
    createdAt: str(r.created_at),
    pushedAt: str(r.pushed_at),
    sizeKb: num(r.size_kb),
    firstSeenAt: String(r.first_seen_at),
    lastSeenAt: String(r.last_seen_at),
    deletedAt: str(r.deleted_at),
  };
}

function toSuggestion(r: Row): Suggestion {
  return {
    id: String(r.id),
    repoId: String(r.repo_id),
    topicId: String(r.topic_id),
    checkIds: parse(r.check_ids),
    state: r.state as Suggestion["state"],
    stateReason: str(r.state_reason),
    snoozedUntil: str(r.snoozed_until),
    assigneeId: str(r.assignee_id),
    firstSeenAssessmentId: String(r.first_seen_assessment_id),
    lastSeenAssessmentId: String(r.last_seen_assessment_id),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

const toProposal = (r: Row): Proposal => parse<Proposal>(r.doc);

function toAgentRun(r: Row): AgentRunRecord {
  return {
    id: String(r.id),
    proposalId: String(r.proposal_id),
    purpose: r.purpose as AgentRunRecord["purpose"],
    owner: { mode: String(r.owner_mode), subject: str(r.owner_subject) },
    agent: String(r.agent),
    persona: String(r.persona),
    definition: String(r.definition),
    request: parse(r.request),
    externalRunId: str(r.external_run_id),
    status: r.status as AgentRunRecord["status"],
    pollCount: Number(r.poll_count),
    nextPollAt: String(r.next_poll_at),
    deadlineAt: str(r.deadline_at),
    output: r.output == null ? null : parse(r.output),
    errorCode: str(r.error_code),
    errorMessage: str(r.error_message),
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
    endedAt: str(r.ended_at),
    endedBy: str(r.ended_by),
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
    pushedAt: str(r.pushed_at),
    headSha: str(r.head_sha),
    notBefore: str(r.not_before),
    error: str(r.error),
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
    inputTokens: num(r.input_tokens),
    outputTokens: num(r.output_tokens),
    costUsd: num(r.cost_usd),
    runId: str(r.run_id),
    repoId: str(r.repo_id),
    checkId: str(r.check_id),
    correlationId: str(r.correlation_id),
  };
}

function toSnapshot(r: Row): Snapshot {
  return {
    id: String(r.id),
    repoId: String(r.repo_id),
    commitSha: str(r.commit_sha),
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
    policyDigest: str(r.policy_digest),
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

class Mutex {
  private tail: Promise<void> = Promise.resolve();
  async run<T>(work: () => Promise<T>): Promise<T> {
    const before = this.tail;
    let release!: () => void;
    this.tail = new Promise((resolve) => {
      release = resolve;
    });
    await before;
    try {
      return await work();
    } finally {
      release();
    }
  }
}

const value = (v: unknown): InValue => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : (v as InValue));
const statement = (sql: string, params: unknown[]): InStatement => ({ sql, args: params.map(value) });

function rows(result: ResultSet): Row[] {
  const { columns } = result;
  return result.rows.map((row) => {
    const plain: Row = {};
    for (let i = 0; i < columns.length; i++) plain[columns[i] as string] = row[i];
    return plain;
  });
}

/** Where the statements go: the client (each call its own request) or an open transaction. */
interface Sql {
  all(sql: string, ...params: unknown[]): Promise<Row[]>;
  one(sql: string, ...params: unknown[]): Promise<Row | null>;
  run(sql: string, ...params: unknown[]): Promise<void>;
  /** The statements in one request, in order; in a transaction they are part of it. */
  batch(statements: InStatement[]): Promise<Row[][]>;
}

function sqlOn(execute: (s: InStatement) => Promise<ResultSet>, batch: (s: InStatement[]) => Promise<ResultSet[]>) {
  const sql: Sql = {
    all: async (text, ...params) => rows(await execute(statement(text, params))),
    one: async (text, ...params) => rows(await execute(statement(text, params)))[0] ?? null,
    run: async (text, ...params) => {
      await execute(statement(text, params));
    },
    batch: async (statements) => (statements.length === 0 ? [] : (await batch(statements)).map(rows)),
  };
  return sql;
}

const placeholders = (n: number) => Array.from({ length: n }, () => "?").join(", ");

function unitOfWork(q: Sql): UnitOfWork {
  return {
    connections: {
      async upsert(c) {
        await q.run(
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
        const r = await q.one("SELECT * FROM connections WHERE id = ?", id);
        return r ? toConnection(r) : null;
      },
      async list() {
        return (await q.all("SELECT * FROM connections ORDER BY id")).map(toConnection);
      },
    },
    namespaces: {
      // One statement: the unique (connection_id, path) keeps the stored id; RETURNING gives it back.
      async upsert(ns) {
        const r = await q.one(
          `INSERT INTO namespaces (id, connection_id, kind, path, external_id) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (connection_id, path) DO UPDATE SET kind = excluded.kind, external_id = excluded.external_id
           RETURNING id`,
          newId("ns"),
          ns.connectionId,
          ns.kind,
          ns.path,
          ns.externalId,
        );
        return { id: String(r?.id), ...ns } satisfies Namespace;
      },
      async get(id) {
        const r = await q.one("SELECT * FROM namespaces WHERE id = ?", id);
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
      // One statement: the unique key keeps the stored id and first_seen_at; RETURNING gives the stored row.
      async upsert(repo: RepositoryUpsert, seenAt: string) {
        const r = await q.one(
          `INSERT INTO repositories (id, key, external_id, connection_id, namespace_id, name, path, url, default_branch,
             archived, disabled, fork, visibility, created_at, pushed_at, size_kb, first_seen_at, last_seen_at, deleted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
           ON CONFLICT (key) DO UPDATE SET external_id = excluded.external_id, connection_id = excluded.connection_id,
             namespace_id = excluded.namespace_id, name = excluded.name, path = excluded.path, url = excluded.url,
             default_branch = excluded.default_branch, archived = excluded.archived, disabled = excluded.disabled,
             fork = excluded.fork, visibility = excluded.visibility, created_at = excluded.created_at,
             pushed_at = excluded.pushed_at, size_kb = excluded.size_kb, last_seen_at = excluded.last_seen_at, deleted_at = NULL
           RETURNING *`,
          newId("repo"),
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
        if (!r) throw new Error(`the upsert of ${repo.key} returned no row`);
        return toRepo(r);
      },
      async get(id) {
        const r = await q.one("SELECT * FROM repositories WHERE id = ?", id);
        return r ? toRepo(r) : null;
      },
      async getByKey(key) {
        const r = await q.one("SELECT * FROM repositories WHERE key = ?", key);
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
        return (await q.all(sql, ...params)).map(toRepo);
      },
      // One statement for every missing repo (the file store updates them one at a time).
      async markMissing(connectionId, seenIds, at) {
        const changed = await q.all(
          `UPDATE repositories SET deleted_at = ?
           WHERE connection_id = ? AND deleted_at IS NULL AND id NOT IN (SELECT value FROM json_each(?))
           RETURNING id`,
          at,
          connectionId,
          JSON.stringify(seenIds),
        );
        return changed.length;
      },
    },
    snapshots: {
      async create(s, facts) {
        await q.batch([
          statement(
            `INSERT INTO snapshots (id, repo_id, commit_sha, collected_at, fact_catalog_version, collector_versions, status)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [s.id, s.repoId, s.commitSha, s.collectedAt, s.factCatalogVersion, json(s.collectorVersions), s.status],
          ),
          ...facts.map((f) =>
            statement(
              "INSERT INTO facts (snapshot_id, key, value, source, observed_at, confidence) VALUES (?, ?, ?, ?, ?, ?)",
              [s.id, f.key, json(f.value), f.source, f.observedAt, f.confidence ?? null],
            ),
          ),
        ]);
      },
      async latestForRepo(repoId) {
        const r = await q.one(
          "SELECT * FROM snapshots WHERE repo_id = ? AND status = 'complete' ORDER BY collected_at DESC, id DESC LIMIT 1",
          repoId,
        );
        return r ? toSnapshot(r) : null;
      },
      async facts(snapshotId) {
        return (await q.all("SELECT * FROM facts WHERE snapshot_id = ? ORDER BY key", snapshotId)).map(toFact);
      },
    },
    assessments: {
      async create(a, results) {
        await q.batch([
          statement(
            `INSERT INTO assessments (id, repo_id, snapshot_id, pack_id, pack_version, engine_version, evaluation,
               policy_digest, level, level_state, summary, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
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
            ],
          ),
          ...results.map((r) =>
            statement(
              "INSERT INTO check_results (assessment_id, check_id, status, reason, evidence) VALUES (?, ?, ?, ?, ?)",
              [a.id, r.checkId, r.status, r.reason, json(r.evidence)],
            ),
          ),
        ]);
      },
      async latestForRepo(repoId, evaluation = "canonical") {
        const r = await q.one(
          "SELECT * FROM assessments WHERE repo_id = ? AND evaluation = ? ORDER BY created_at DESC, id DESC LIMIT 1",
          repoId,
          evaluation,
        );
        return r ? toAssessment(r) : null;
      },
      async latestByPack(repoId, evaluation) {
        return (await q.all(LATEST_BY_PACK, repoId, evaluation)).map(toAssessment);
      },
      async results(assessmentId) {
        return (await q.all("SELECT * FROM check_results WHERE assessment_id = ? ORDER BY check_id", assessmentId)).map(
          toResult,
        );
      },
    },
    rulepacks: {
      async register(v: RulePackVersion) {
        const existing = await q.one(
          "SELECT digest FROM rulepack_versions WHERE pack_id = ? AND version = ?",
          v.packId,
          v.version,
        );
        // Published versions are immutable. Prerelease versions (e.g. 0.1.0-draft.1) are local drafts
        // and may change while they are edited.
        if (existing && existing.digest !== v.digest && !v.version.includes("-")) {
          throw new Error(`${v.packId}@${v.version} is already registered with a different digest`);
        }
        await q.batch([
          ...(v.active ? [statement("UPDATE rulepack_versions SET active = 0 WHERE pack_id = ?", [v.packId])] : []),
          statement(
            `INSERT INTO rulepack_versions (pack_id, version, digest, published_at, published_by, active) VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (pack_id, version) DO UPDATE SET digest = excluded.digest, active = excluded.active`,
            [v.packId, v.version, v.digest, v.publishedAt, v.publishedBy, v.active ? 1 : 0],
          ),
        ]);
      },
      async active(packId) {
        const r = await q.one("SELECT * FROM rulepack_versions WHERE pack_id = ? AND active = 1", packId);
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
        return (await q.all("SELECT repo_id FROM pins WHERE user_id = ? ORDER BY created_at, repo_id", userId)).map(
          (r) => String(r.repo_id),
        );
      },
      async add(userId, repoId, at) {
        await q.run("INSERT OR IGNORE INTO pins (user_id, repo_id, created_at) VALUES (?, ?, ?)", userId, repoId, at);
      },
      async remove(userId, repoId) {
        await q.run("DELETE FROM pins WHERE user_id = ? AND repo_id = ?", userId, repoId);
      },
    },
    judgments: {
      // One statement: mark the hit and read the judgment.
      async get(key, at) {
        const r = await q.one(
          "UPDATE judgment_cache SET last_hit_at = ?, hits = hits + 1 WHERE key = ? RETURNING judgment",
          at,
          key,
        );
        return r ? parse(r.judgment) : null;
      },
      async put(key, judgment, at) {
        await q.run(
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
        await q.run(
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
          ? await q.one("SELECT COUNT(*) AS n FROM usage_records WHERE at >= ? AND purpose = ?", since, purpose)
          : await q.one("SELECT COUNT(*) AS n FROM usage_records WHERE at >= ?", since);
        return Number(r?.n ?? 0);
      },
      async list(filter = {}) {
        return (
          await q.all(
            "SELECT * FROM usage_records WHERE at >= ? ORDER BY at DESC, id DESC LIMIT ?",
            filter.since ?? "",
            filter.limit ?? 1000,
          )
        ).map(toUsage);
      },
    },
    runSignals: {
      async seen(webhookId) {
        return (await q.one("SELECT 1 AS n FROM agent_run_signals WHERE webhook_id = ?", webhookId)) !== null;
      },
      // RETURNING counts the rows: the row count is not taken from the server's affected-row number.
      async record(x) {
        const r = await q.all(
          `INSERT INTO agent_run_signals (webhook_id, run_id, status, updated_at, received_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (webhook_id) DO NOTHING RETURNING webhook_id`,
          x.webhookId,
          x.runId,
          x.status,
          x.updatedAt,
          x.receivedAt,
        );
        return r.length > 0;
      },
      async latest(runId) {
        const r = await q.one(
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
        return (await q.all("DELETE FROM agent_run_signals WHERE received_at < ? RETURNING webhook_id", before)).length;
      },
    },
    suggestions: {
      async put(x) {
        await q.run(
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
        const r = await q.one("SELECT * FROM suggestions WHERE id = ?", id);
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
          where.push(`state IN (${placeholders(filter.states.length)})`);
          params.push(...filter.states);
        }
        const sql = `SELECT * FROM suggestions ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY repo_id, topic_id`;
        return (await q.all(sql, ...params)).map(toSuggestion);
      },
    },
    proposals: {
      async put(p) {
        await q.run(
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
        const r = await q.one("SELECT doc FROM proposals WHERE id = ?", id);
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
          where.push(`status IN (${placeholders(filter.statuses.length)})`);
          params.push(...filter.statuses);
        }
        const sql = `SELECT doc FROM proposals ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
          ORDER BY created_at DESC, id DESC LIMIT ?`;
        return (await q.all(sql, ...params, filter.limit ?? 500)).map(toProposal);
      },
      async countSince(repoId, since) {
        const r = await q.one(
          "SELECT COUNT(*) AS n FROM proposals WHERE repo_id = ? AND created_at >= ?",
          repoId,
          since,
        );
        return Number(r?.n ?? 0);
      },
    },
    agentRuns: {
      async put(x) {
        await q.run(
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
        const r = await q.one("SELECT * FROM agent_runs WHERE id = ?", id);
        return r ? toAgentRun(r) : null;
      },
      async ofProposal(proposalId) {
        return (await q.all("SELECT * FROM agent_runs WHERE proposal_id = ? ORDER BY created_at, id", proposalId)).map(
          toAgentRun,
        );
      },
      async ofProposals(proposalIds) {
        if (proposalIds.length === 0) return [];
        return (
          await q.all(
            `SELECT * FROM agent_runs WHERE proposal_id IN (SELECT value FROM json_each(?))
             ORDER BY proposal_id, created_at, id`,
            JSON.stringify(proposalIds),
          )
        ).map(toAgentRun);
      },
      async active() {
        return (
          await q.all(
            `SELECT * FROM agent_runs WHERE status IN ('pending', 'queued', 'running', 'resuming')
             ORDER BY created_at, id`,
          )
        ).map(toAgentRun);
      },
    },
    audit: {
      async record(e) {
        await q.run(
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
          ? await q.all(
              "SELECT * FROM audit_events WHERE target = ? ORDER BY at DESC, rowid DESC LIMIT ?",
              filter.target,
              filter.limit ?? 100,
            )
          : await q.all("SELECT * FROM audit_events ORDER BY at DESC, rowid DESC LIMIT ?", filter.limit ?? 100);
        return rows.map(toAuditEvent);
      },
    },
    claims: {
      async put(c) {
        await q.run(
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
        const r = await q.one("SELECT * FROM repo_claims WHERE repo_id = ? AND ended_at IS NULL", repoId);
        return r ? toClaim(r) : null;
      },
      async listActive() {
        return (await q.all("SELECT * FROM repo_claims WHERE ended_at IS NULL ORDER BY repo_id")).map(toClaim);
      },
      async history(repoId) {
        return (
          await q.all("SELECT * FROM repo_claims WHERE repo_id = ? ORDER BY claimed_at DESC, id DESC", repoId)
        ).map(toClaim);
      },
    },
    handles: {
      async get(userId, platform) {
        const r = await q.one("SELECT handle FROM user_handles WHERE user_id = ? AND platform = ?", userId, platform);
        return r ? String(r.handle) : null;
      },
      async set(userId, platform, handle, at) {
        await q.run(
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
        await q.run(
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
        const r = await q.one(
          "SELECT * FROM collect_jobs WHERE repo_id = ? AND status = 'collected' ORDER BY started_at DESC, id DESC LIMIT 1",
          repoId,
        );
        return r ? toCollectJob(r) : null;
      },
      async list(filter = {}) {
        const rows = filter.repoId
          ? await q.all(
              "SELECT * FROM collect_jobs WHERE repo_id = ? ORDER BY started_at DESC, id DESC LIMIT ?",
              filter.repoId,
              filter.limit ?? 100,
            )
          : await q.all("SELECT * FROM collect_jobs ORDER BY started_at DESC, id DESC LIMIT ?", filter.limit ?? 100);
        return rows.map(toCollectJob);
      },
    },
  };
}

/**
 * The inventory in one request (a read batch: one snapshot of the database): the repos, the latest canonical
 * assessment of each, the results of those, and the inventory facts of the latest complete snapshot of each.
 * The same rows and order as the file store, which reads 4 queries per repo.
 */
async function inventory(
  q: Sql,
  filter: { connectionId?: string; q?: string; archived?: boolean } = {},
): Promise<InventoryRow[]> {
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
  const repoIds = `SELECT r.id FROM repositories r WHERE ${where.join(" AND ")}`;
  const latestAssessments = `SELECT * FROM (
      SELECT a.*, ROW_NUMBER() OVER (PARTITION BY a.repo_id ORDER BY a.created_at DESC, a.id DESC) AS rank_
      FROM assessments a WHERE a.evaluation = 'canonical' AND a.repo_id IN (${repoIds})
    ) WHERE rank_ = 1`;
  const latestSnapshots = `SELECT id, repo_id FROM (
      SELECT s.id, s.repo_id, ROW_NUMBER() OVER (PARTITION BY s.repo_id ORDER BY s.collected_at DESC, s.id DESC) AS rank_
      FROM snapshots s WHERE s.status = 'complete' AND s.repo_id IN (${repoIds})
    ) WHERE rank_ = 1`;
  const [repoRows = [], assessmentRows = [], resultRows = [], factRows = []] = await q.batch([
    statement(
      `SELECT r.*, c.kind AS c_kind, c.display_name AS c_display_name, n.path AS ns_path
       FROM repositories r JOIN connections c ON c.id = r.connection_id JOIN namespaces n ON n.id = r.namespace_id
       WHERE ${where.join(" AND ")} ORDER BY r.key`,
      params,
    ),
    statement(latestAssessments, params),
    statement(
      `SELECT cr.* FROM check_results cr WHERE cr.assessment_id IN (SELECT id FROM (${latestAssessments}))
       ORDER BY cr.assessment_id, cr.check_id`,
      params,
    ),
    statement(
      `SELECT ls.repo_id AS repo_id, f.key AS key, f.value AS value
       FROM (${latestSnapshots}) ls JOIN facts f ON f.snapshot_id = ls.id
       WHERE f.key IN (${placeholders(INVENTORY_FACTS.length)})`,
      [...params, ...INVENTORY_FACTS],
    ),
  ]);
  const results = new Map<string, CheckResult[]>();
  for (const r of resultRows) {
    const result = toResult(r);
    const list = results.get(result.assessmentId);
    if (list) list.push(result);
    else results.set(result.assessmentId, [result]);
  }
  const assessments = new Map<string, Assessment & { results: CheckResult[] }>();
  for (const r of assessmentRows) {
    const a = toAssessment(r);
    assessments.set(a.repoId, { ...a, results: results.get(a.id) ?? [] });
  }
  const facts = new Map<string, Record<string, unknown>>();
  for (const f of factRows) {
    const repoId = String(f.repo_id);
    const record = facts.get(repoId) ?? {};
    record[String(f.key)] = parse(f.value);
    facts.set(repoId, record);
  }
  return repoRows.map((r): InventoryRow => {
    const repo = toRepo(r);
    return {
      repo,
      connection: { id: repo.connectionId, kind: String(r.c_kind), displayName: String(r.c_display_name) },
      namespacePath: String(r.ns_path),
      assessment: assessments.get(repo.id) ?? null,
      facts: facts.get(repo.id) ?? {},
    };
  });
}

/** The Store over an open libSQL client; the schema must be there (openLibsqlStore migrates first). */
export function libsqlStore(client: Client): Store {
  const lock = new Mutex();
  const outside = sqlOn(
    (s) => client.execute(s),
    (s) => client.batch(s, "read"),
  );
  const write = sqlOn(
    (s) => client.execute(s),
    (s) => client.batch(s, "write"),
  );

  return {
    tx<T>(fn: (u: UnitOfWork) => Promise<T>): Promise<T> {
      return guard(
        lock.run(async () => {
          const transaction: Transaction = await client.transaction("write");
          try {
            const out = await fn(
              unitOfWork(
                sqlOn(
                  (s) => transaction.execute(s),
                  (s) => transaction.batch(s),
                ),
              ),
            );
            await transaction.commit();
            return out;
          } catch (error) {
            try {
              await transaction.rollback();
            } catch {
              // The stream may be gone (a restart of the server); the server rolls back a closed stream itself.
            }
            throw error;
          } finally {
            transaction.close();
          }
        }),
      );
    },
    httpCache: {
      async get(key) {
        const r = await guard(outside.one("SELECT * FROM http_cache WHERE key = ?", key));
        return r
          ? {
              etag: String(r.etag),
              status: Number(r.status),
              headers: parse<Record<string, string>>(r.headers),
              body: new Uint8Array(r.body as ArrayBuffer),
              storedAt: String(r.stored_at),
            }
          : null;
      },
      put(key, e) {
        // Under the lock, as a write: never next to a transaction of this process.
        return guard(
          lock.run(() =>
            write.run(
              `INSERT INTO http_cache (key, etag, status, headers, body, stored_at) VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT (key) DO UPDATE SET etag = excluded.etag, status = excluded.status, headers = excluded.headers,
                 body = excluded.body, stored_at = excluded.stored_at`,
              key,
              e.etag,
              e.status,
              json(e.headers),
              e.body,
              e.storedAt,
            ),
          ),
        );
      },
    },
    read: {
      inventory: (filter) => guard(inventory(outside, filter)),
      async assessmentHistory(filter = {}) {
        const rows = await guard(
          filter.repoId
            ? outside.all(
                "SELECT * FROM assessments WHERE evaluation = 'canonical' AND repo_id = ? ORDER BY created_at, id",
                filter.repoId,
              )
            : outside.all("SELECT * FROM assessments WHERE evaluation = 'canonical' ORDER BY created_at, id"),
        );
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
      // One request for the assessment and its results.
      async assessmentDetail(assessmentId) {
        const [found = [], results = []] = await guard(
          outside.batch([
            statement("SELECT * FROM assessments WHERE id = ?", [assessmentId]),
            statement("SELECT * FROM check_results WHERE assessment_id = ? ORDER BY check_id", [assessmentId]),
          ]),
        );
        const r = found[0];
        return r ? { assessment: toAssessment(r), results: results.map(toResult) } : null;
      },
    },
    close() {
      client.close();
    },
  };
}

/** A libSQL client for the database (HTTP; integers as numbers). */
export function openLibsqlClient(settings: LibsqlSettings): Client {
  return createClient({
    url: settings.url,
    ...(settings.authToken ? { authToken: settings.authToken } : {}),
    intMode: "number",
  });
}

/**
 * Opens the store on a sqliteless (or other libSQL) database: applies the pending migrations (the file store's set,
 * `migrations`), then returns the Store. A database that cannot be reached throws StoreUnavailableError.
 */
export async function openLibsqlStore(
  settings: LibsqlSettings,
  migrations: Record<string, string>,
): Promise<Store & { migrated: string[] }> {
  const client = openLibsqlClient(settings);
  try {
    const migrated = await guard(migrateLibsql(client, migrations));
    return Object.assign(libsqlStore(client), { migrated });
  } catch (error) {
    client.close();
    throw error;
  }
}
