# ADR-0003: SQLite as the only store, single writer, replicated with Litestream

- Status: Proposed
- Date: 2026-12-07

## Context

The requester chose SQLite for everything. Expected size is small: ~1–5k repos, a few hundred facts
per snapshot, assessments retained over time for trends. That fits SQLite comfortably.

The hosting target is Azure Container Apps. Its persistent volumes are Azure Files (SMB, or NFS on
supported environments). SQLite depends on POSIX byte-range locks and shared memory for WAL; on
network file systems those are unreliable, and the SQLite docs warn of corruption. Container Apps
can also run more than one replica, and replicas can be moved between hosts at any time.

## Decision

1. **One writer process.** `footing-server` is the only process that opens the database for writing.
   It runs with `minReplicas = maxReplicas = 1`. Runners and the CLI never open the server database;
   runners return results through the server's internal API.
2. **Database on local disk.** The database lives on the replica's ephemeral storage (an `EmptyDir`
   volume), in WAL mode, never on Azure Files.
3. **Litestream for durability.** A Litestream sidecar in the same container app streams WAL frames to
   an Azure Blob container. On start, an init container runs `litestream restore` if the local file
   is missing. Recovery point target: seconds; recovery time: the restore duration.
4. **Behind a port.** All access goes through the `Store` port (`packages/ports`), implemented by
   `adapters/store-sqlite` with Drizzle ORM on `bun:sqlite`. Migrations are Drizzle-generated SQL files,
   applied at server start.
5. **Big blobs are not rows.** Proposal patches, judgment transcripts and raw API payloads over a
   size threshold (64 KB) go to the `BlobStore` port (local dir in dev, Azure Blob in prod); rows
   keep a reference and a hash.

## Consequences

- Simple operations: one file, no database server, cheap.
- The server is a single point of failure. A restart means seconds to minutes of downtime while the
  replica restores. Acceptable for an internal read-mostly dashboard; revisit if it isn't.
- Revisions overlap during deploys. The deploy must use single-revision mode and accept a short
  outage, or two writers could briefly replicate to the same Litestream path. The infra spec sets
  `activeRevisionsMode: Single` and the server takes a Blob lease at start as a writer lock.
- Litestream's Azure Blob auth with managed identity must be confirmed in the first infra spike;
  the fallback is a storage account key from Key Vault (see
  [open questions](../open-questions.md)).
- If load or HA needs grow, the `Store` port allows a move to Postgres (Azure Database for
  PostgreSQL) without touching domain, rules or connectors. Drizzle supports both.

## Alternatives considered

- **SQLite on Azure Files:** rejected, locking and corruption risk.
- **Postgres now:** more robust HA, but against the requested direction and more moving parts for a POC.
- **Each runner writes its own SQLite and the server merges:** more complex, no real gain.
