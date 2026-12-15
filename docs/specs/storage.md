# Spec: Storage

Status: **Draft** · Port: `Store`, `BlobStore` · Adapters: `store-sqlite`, blob `fs` / `azure-blob`

Implements [ADR-0003](../adr/0003-sqlite-single-writer-with-litestream.md).

## Store port

Repository-style interfaces per aggregate, transactional unit of work:

```ts
export interface Store {
  tx<T>(fn: (uow: UnitOfWork) => Promise<T>): Promise<T>;
  read: ReadModels;        // query-optimized reads for the API (rollups, inventory facets)
}
export interface UnitOfWork {
  connections: ConnectionRepo; repos: RepositoryRepo; snapshots: SnapshotRepo;
  assessments: AssessmentRepo; suggestions: SuggestionRepo; proposals: ProposalRepo;
  ownership: OwnershipRepo; claims: ClaimRepo; handles: HandleRepo;
  changeRequests: ChangeRequestRepo; teams: TeamRepo; people: PersonRepo;
  rulepacks: RulePackRepo; jobs: JobRepo; audit: AuditRepo;
}
```

Domain and rules code use only these interfaces. The store is SQLite only (decided 2026-12-14);
no Postgres adapter is planned.

## SQLite settings

```
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
```

- One connection for writes (serialized through the unit of work), a small pool of read connections.
- Drizzle schema in `packages/adapters/store-sqlite/src/schema.ts`; migrations generated with
  `drizzle-kit` into `migrations/`, applied on server start inside a transaction. Forward-only.
- JSON columns (`facts.value`, `policies.settings`) stored as `TEXT` with `json_valid` checks; generated
  columns + indexes for hot paths (e.g. `facts.key`, `repositories.archived`).

## Tables (first cut)

`connections`, `namespaces`, `repositories`, `repo_links`, `migration_status`, `teams`, `team_external_refs`, `people`,
`person_identities`, `team_members`, `ownership_claims` (the broader model), `repo_claims` (the POC's manual ownership
source; one active claim per repo, released/reassigned claims retained), `user_handles` (last CODEOWNERS handle per user
and platform), `snapshots`, `facts`, `rulepack_versions`, `assessments`, `check_results`, `judgment_cache`,
`suggestions`, `proposals`, `proposal_revisions`, `change_requests`, `deployments`, `deployment_observations`,
`deployment_quarantine`, `deploy_sources`, `policies`, `jobs`, `agent_runs`, `platform_authorizations`, `audit_events`,
`usage_records`, `collect_jobs` (per collect job: status, reason, mode, API calls and 304s, git requests, bytes fetched,
duration; [ADR-0019](../adr/0019-collect-content-from-a-clone.md)), `http_cache` (ETags and bodies of GET responses,
keyed by a digest of URL + credential fingerprint; never a credential).

The POC agent host has its own database (`runs`, `run_events`, `idempotency_keys`), described in the
[agent host spec](agent-host.md#storage). Footing never reads it.

## Retention

| Data | Kept |
| --- | --- |
| Snapshots + facts | latest 3 per repo, plus one per month for 24 months |
| Assessments | all canonical ones (small); policy ones latest per repo |
| Judgment cache | 180 days since last hit |
| Collect jobs | 90 days |
| HTTP cache (ETags) | 30 days since stored |
| Proposals & patches | 1 year |
| Audit events | 2 years |
| Deployments + observations | 2 years |
| Agent runs (Footing's record) | 1 year; results needed longer live in the judgment cache or proposal |
| Platform authorizations | until revoked, or 90 days unused |

A nightly server task prunes and runs `PRAGMA optimize`; `VACUUM` weekly in the quiet hour.

## Blob store

Content-addressed (`sha256/<aa>/<hash>`): file contents captured for judgment, proposal patches,
judgment transcripts, published rule packs. `fs` adapter locally (`.data/blobs`), `azure-blob` in
Azure (container `artifacts`, managed identity).

## Backup and restore

- Litestream 0.5.18 replicates to Blob Storage through `@footing/handoff`; the VFS serves read-only copies.
- The writer holds a renewable lease at `<path>/leader.lock`. At stop or handoff, the write gate waits for open
  transactions, records a database handover mark, runs `litestream sync -wait`, writes the handover record and releases
  the lease. A failed sync does not release it.
- The first deploy from the old sidecar checks the 0.3 `generations/` layout and restores it with the pinned 0.3.13 binary
  when the new path has no replica. It runs `PRAGMA integrity_check` before opening the writer; Litestream 0.5.18 then
  replicates to the new path. The old replica remains untouched for manual cleanup after verification.
- The server authenticates with `LITESTREAM_AZURE_ACCOUNT_KEY`; no storage role is added for database replication.
