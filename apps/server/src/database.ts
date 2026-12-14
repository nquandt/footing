import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { BlobServiceClient, StorageSharedKeyCredential } from "@azure/storage-blob";
import {
  type AzureReplicaOptions,
  BlobLock,
  Handoff,
  LitestreamReplica,
  type Replica,
  replicaUrl,
  UnavailableError,
} from "@footing/handoff";
import type { Store } from "@footing/ports";
import { migrate, openSqliteStore } from "@footing/store-sqlite";

export interface ServerDatabase {
  store: Store;
  handoff: Handoff<Database> | null;
  close(): Promise<void>;
}

function sqliteWriter(path: string): Database {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA synchronous = NORMAL");
  db.run("PRAGMA foreign_keys = ON");
  db.run("PRAGMA busy_timeout = 5000");
  migrate(db);
  return db;
}

export type ReplicaRestoreSource = "current" | "legacy-v3" | "fresh";

export function chooseReplicaRestoreSource(current: boolean, legacyV3: boolean): ReplicaRestoreSource {
  return current ? "current" : legacyV3 ? "legacy-v3" : "fresh";
}

async function hasLegacyGeneration(options: AzureReplicaOptions, key: string | undefined): Promise<boolean> {
  if (!key) throw new Error("LITESTREAM_AZURE_ACCOUNT_KEY is required to inspect the legacy replica");
  const credential = new StorageSharedKeyCredential(options.account, key);
  const service = new BlobServiceClient(
    options.endpoint ?? `https://${options.account}.blob.core.windows.net`,
    credential,
  );
  const container = service.getContainerClient(options.container);
  for await (const blob of container.listBlobsFlat({ prefix: `${options.path}/generations/` })) {
    if (blob.name) return true;
  }
  return false;
}

async function removeLocalReplicaFiles(path: string): Promise<void> {
  const files = [
    path,
    `${path}-wal`,
    `${path}-shm`,
    `${path}-journal`,
    join(dirname(path), `.${basename(path)}-litestream`),
  ];
  await Promise.all(files.map((file) => rm(file, { force: true, recursive: true })));
}

async function importLegacyReplica(
  path: string,
  primary: LitestreamReplica,
  options: AzureReplicaOptions,
): Promise<void> {
  const binary = process.env.LITESTREAM_V3_BIN ?? "/opt/litestream-0.3/litestream";
  try {
    await primary.restore(path);
    const child = Bun.spawn([binary, "restore", "-o", path, replicaUrl(options)], {
      stdout: "inherit",
      stderr: "inherit",
    });
    const exitCode = await child.exited;
    if (exitCode !== 0) throw new Error(`Litestream 0.3 restore failed with exit code ${exitCode}`);

    const db = new Database(path, { readonly: true });
    let integrity: string[];
    try {
      integrity = db
        .query<{ integrity_check: string }, []>("PRAGMA integrity_check")
        .all()
        .map((row) => row.integrity_check);
    } finally {
      db.close();
    }
    if (integrity.length !== 1 || integrity[0] !== "ok") {
      throw new Error(`Legacy replica integrity check failed: ${integrity.join("; ") || "no result"}`);
    }
  } catch (error) {
    await removeLocalReplicaFiles(path);
    throw error;
  }
}

function handoffStore(handoff: Handoff<Database>): Store {
  const stores = new Map<Database, Store>();
  const forDatabase = (db: Database): Store => {
    const existing = stores.get(db);
    if (existing) return existing;
    for (const [oldDb, oldStore] of stores) {
      if (oldDb === db) continue;
      try {
        oldStore.close();
      } catch {
        // Handoff may already have closed the old database during demotion.
      }
      stores.delete(oldDb);
    }
    const store = openSqliteStore(db);
    stores.set(db, store);
    return store;
  };
  const write = async <T>(run: (store: Store) => Promise<T>): Promise<T> => {
    try {
      return await run(forDatabase(await handoff.write()));
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "SQLITE_READONLY") {
        throw new UnavailableError("this instance is not the writer now");
      }
      throw error;
    }
  };

  return {
    tx: (fn) => write((store) => store.tx(fn)),
    read: {
      inventory: (filter) => forDatabase(handoff.read()).read.inventory(filter),
      assessmentHistory: (filter) => forDatabase(handoff.read()).read.assessmentHistory(filter),
      assessmentDetail: (id) => forDatabase(handoff.read()).read.assessmentDetail(id),
    },
    httpCache: {
      get: (key) => forDatabase(handoff.read()).httpCache.get(key),
      put: (key, entry) => write((store) => store.httpCache.put(key, entry)),
    },
    close() {
      for (const store of stores.values()) {
        try {
          store.close();
        } catch {
          // Handoff owns the SQLite connections and may already have closed them.
        }
      }
      stores.clear();
    },
  };
}

/** Open a local SQLite store, or a leased Litestream writer when replica settings are present. */
export async function openServerDatabase(
  path: string,
  env: Record<string, string | undefined> = process.env,
  log: (message: string) => void = (message) => console.log(`handoff: ${message}`),
): Promise<ServerDatabase> {
  const account = env.FOOTING_DB_REPLICA_ACCOUNT?.trim();
  const container = env.FOOTING_DB_REPLICA_CONTAINER?.trim();
  const prefix = env.FOOTING_DB_REPLICA_PATH?.trim();
  const legacyPath = env.FOOTING_DB_REPLICA_LEGACY_PATH?.trim();
  const endpoint = env.FOOTING_DB_REPLICA_ENDPOINT?.trim();
  const syncInterval = env.FOOTING_DB_REPLICA_SYNC_INTERVAL?.trim();

  if (!account) {
    if (container || prefix || legacyPath || endpoint || syncInterval)
      throw new Error("replica container, path and legacy path need FOOTING_DB_REPLICA_ACCOUNT");
    const store = openSqliteStore(path);
    return { store, handoff: null, close: async () => store.close() };
  }
  if (!container || !prefix)
    throw new Error("FOOTING_DB_REPLICA_ACCOUNT needs FOOTING_DB_REPLICA_CONTAINER and FOOTING_DB_REPLICA_PATH");
  if (path === ":memory:") throw new Error("a replicated database needs a file path");

  const options: AzureReplicaOptions = {
    account,
    container,
    path: prefix,
    ...(endpoint ? { endpoint } : {}),
    ...(syncInterval ? { syncInterval } : {}),
  };
  const url = replicaUrl(options);
  if (env.LITESTREAM_REPLICA_URL !== url) {
    throw new Error(`LITESTREAM_REPLICA_URL must be ${url}`);
  }

  const primary = new LitestreamReplica(options);
  const replica: Replica<Database> = {
    exists: () => primary.exists(),
    openReader: () => primary.openReader(),
    async restore(file) {
      const currentExists = await primary.exists();
      const legacyReplicaPath = legacyPath && legacyPath !== prefix ? legacyPath : undefined;
      const legacyExists =
        !currentExists && legacyReplicaPath !== undefined
          ? await hasLegacyGeneration({ ...options, path: legacyReplicaPath }, env.LITESTREAM_AZURE_ACCOUNT_KEY)
          : false;
      const source = chooseReplicaRestoreSource(currentExists, legacyExists);
      if (source === "legacy-v3") {
        if (!legacyReplicaPath) throw new Error("legacy replica path is missing");
        await importLegacyReplica(file, primary, { ...options, path: legacyReplicaPath });
        log(`imported the database from Litestream 0.3 path ${legacyReplicaPath}`);
      } else {
        await primary.restore(file);
      }
    },
    replicate: (file) => primary.replicate(file),
  };
  const handoff = new Handoff({
    path,
    lock: new BlobLock(options),
    replica,
    openWriter: sqliteWriter,
    log,
  });
  await handoff.start();
  const store = handoffStore(handoff);
  return {
    store,
    handoff,
    async close() {
      await handoff.close();
      store.close();
    },
  };
}
