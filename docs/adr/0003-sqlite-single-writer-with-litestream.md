# ADR-0003: SQLite as the only store, single writer, replicated with Litestream

- Status: Accepted
- Date: 2026-12-07

## Context

The requester chose SQLite for everything. Expected size is small: ~1–5k repos, a few hundred facts
per snapshot, assessments retained over time for trends. That fits SQLite comfortably.

The hosting target is Azure Container Apps. Its persistent volumes are Azure Files (SMB, or NFS on
supported environments). SQLite depends on POSIX byte-range locks and shared memory for WAL; on
network file systems those are unreliable, and the SQLite docs warn of corruption. Container Apps
can also run more than one replica, and replicas can be moved between hosts at any time.

## Decision

1. **One writer process.** `footing-server` is the only process that opens the database for writing. The scheduled
   discover and assess steps run inside that process against its store. Local CLI commands use their own local database.
   Container Apps runs one replica and one active revision; a Blob lease selects the writer during a revision change.
2. **Database on local disk.** The database lives on the replica's ephemeral storage (an `EmptyDir` volume), in WAL
   mode, never on Azure Files.
3. **Handoff and durability.** The shared handoff library leases a Blob at the replica path. Before stop or a role
   change, it closes the write gate, waits for an open transaction, writes a handover mark, runs `litestream sync -wait`,
   records the handover and releases the lease. Litestream 0.5.18 restarts if the platform ends it first. Readers use
   Litestream's read-only VFS.
4. **Behind a port.** All access goes through the `Store` port (`packages/ports`), implemented by
   `adapters/store-sqlite` with Drizzle ORM on `bun:sqlite`. Migrations run when the lease holder opens the writer.
5. **Big blobs are not rows.** Proposal patches, judgment transcripts and raw API payloads over a
   size threshold (64 KB) go to the `BlobStore` port (local dir in dev, Azure Blob in prod); rows
   keep a reference and a hash.

## Consequences

- Simple operations: one file, no database server, cheap.
- The server is a single point of failure. A restart means seconds to minutes of downtime while the
  replica restores. Acceptable for an internal read-mostly dashboard; revisit if it isn't.
- Revisions use `activeRevisionsMode: Single`, one replica, and a Blob lease. The lease serializes handoff-aware writers;
  the old sidecar is not lease-aware during the first upgrade.
- On the first deployment from the sidecar, if the new path is empty, the server imports the old 0.3 `generations/` replica
  with the pinned Litestream 0.3.13 binary and checks SQLite integrity before opening the writer. New Litestream 0.5.18
  replication writes only to `footing-handoff`; the old path stays until an operator removes it after verification.
- The server uses the storage account key as Litestream's credential. It needs no new storage role.
- If load or HA needs grow, the `Store` port allows a move to Postgres (Azure Database for
  PostgreSQL) without touching domain, rules or connectors. Drizzle supports both.

## Alternatives considered

- **SQLite on Azure Files:** rejected, locking and corruption risk.
- **Postgres now:** more robust HA, but against the requested direction and more moving parts for a POC.
- **Each runner writes its own SQLite and the server merges:** more complex, no real gain.
