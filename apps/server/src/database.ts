import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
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

  if (!account) {
    if (container || prefix || legacyPath || endpoint)
      throw new Error("replica container, path and legacy path need FOOTING_DB_REPLICA_ACCOUNT");
    const store = openSqliteStore(path);
    return { store, handoff: null, close: async () => store.close() };
  }
  if (!container || !prefix)
    throw new Error("FOOTING_DB_REPLICA_ACCOUNT needs FOOTING_DB_REPLICA_CONTAINER and FOOTING_DB_REPLICA_PATH");
  if (path === ":memory:") throw new Error("a replicated database needs a file path");

  const options: AzureReplicaOptions = { account, container, path: prefix, ...(endpoint ? { endpoint } : {}) };
  const url = replicaUrl(options);
  if (env.LITESTREAM_REPLICA_URL !== url) {
    throw new Error(`LITESTREAM_REPLICA_URL must be ${url}`);
  }

  const primary = new LitestreamReplica(options);
  const legacy = legacyPath && legacyPath !== prefix ? new LitestreamReplica({ ...options, path: legacyPath }) : null;
  const replica: Replica<Database> = {
    exists: () => primary.exists(),
    openReader: () => primary.openReader(),
    async restore(file) {
      if (await primary.exists()) {
        await primary.restore(file);
      } else if (legacy && (await legacy.exists())) {
        await legacy.restore(file);
        // Generate the new replica config without restoring over the legacy database.
        const configOnlyPath = `${file}.handoff-config`;
        await primary.restore(configOnlyPath);
        const configPath = join(dirname(file), "litestream.yml");
        const config = await Bun.file(configPath).text();
        const oldEntry = `  - path: ${configOnlyPath}`;
        if (!config.includes(oldEntry)) throw new Error("Litestream config has no database path entry");
        await Bun.write(configPath, config.replace(oldEntry, `  - path: ${file}`));
        await rm(configOnlyPath, { force: true });
        log(`restored the database from the previous replica path ${legacyPath}`);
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
