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
import { openLibsqlStore } from "@footing/store-libsql";
import { MIGRATIONS, migrate, openSqliteStore } from "@footing/store-sqlite";

export interface ServerDatabase {
  store: Store;
  handoff: Handoff<Database> | null;
  /** For the start line: the file path, or the sqliteless database URL. Never the token. */
  description: string;
  close(): Promise<void>;
}

/** The settings of the file store that FOOTING_DB_URL replaces: a server with both set does not start. */
export const FILE_STORE_ENV = [
  "FOOTING_STORE__PATH",
  "FOOTING_DB_REPLICA_ACCOUNT",
  "FOOTING_DB_REPLICA_CONTAINER",
  "FOOTING_DB_REPLICA_PATH",
  "FOOTING_DB_REPLICA_LEGACY_PATH",
  "FOOTING_DB_REPLICA_ENDPOINT",
  "FOOTING_DB_REPLICA_SYNC_INTERVAL",
  "LITESTREAM_REPLICA_URL",
] as const;

export interface RemoteStoreSettings {
  url: string;
  authToken?: string;
}

/**
 * The sqliteless store (platform ADR 0017), from FOOTING_DB_URL (http(s)://host/<db>/) and FOOTING_DB_TOKEN (its
 * bearer token). Null without FOOTING_DB_URL: the file store. Throws when a file-store setting is set too, or when the
 * URL is not valid. In production (NODE_ENV=production) the token is required and the URL must be HTTPS; an open
 * local server (SQLITELESS_OPEN=true) needs neither.
 */
export function remoteStoreSettings(env: Record<string, string | undefined>): RemoteStoreSettings | null {
  const url = env.FOOTING_DB_URL?.trim();
  const token = env.FOOTING_DB_TOKEN?.trim();
  if (!url) {
    if (token) throw new Error("FOOTING_DB_TOKEN is set without FOOTING_DB_URL: set both, or neither (the file store)");
    return null;
  }
  const both = FILE_STORE_ENV.filter((name) => env[name]?.trim());
  if (both.length > 0) {
    throw new Error(
      `FOOTING_DB_URL (the sqliteless store) replaces the file store: unset ${both.join(", ")}, or unset FOOTING_DB_URL`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("FOOTING_DB_URL must be the http(s) URL of the database, for example https://<host>/footing/");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
    throw new Error("FOOTING_DB_URL must be an http(s) URL");
  if (parsed.username || parsed.password || parsed.search || parsed.hash)
    throw new Error("FOOTING_DB_URL must have no credentials, query or fragment (the token is FOOTING_DB_TOKEN)");
  if (!parsed.pathname.endsWith("/") || parsed.pathname === "/")
    throw new Error('FOOTING_DB_URL must name the database with a path that ends with "/", for example /footing/');
  if (env.NODE_ENV === "production") {
    if (parsed.protocol !== "https:") throw new Error("FOOTING_DB_URL must be https in production");
    if (!token) throw new Error("a production server needs FOOTING_DB_TOKEN with FOOTING_DB_URL");
  }
  return { url, ...(token ? { authToken: token } : {}) };
}

function sqliteWriter(path: string): Database {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  db.run("PRAGMA busy_timeout = 5000");
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA synchronous = NORMAL");
  db.run("PRAGMA foreign_keys = ON");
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

/**
 * Open the store: the sqliteless database when FOOTING_DB_URL is set (no handoff, no Litestream, no local file),
 * else a local SQLite store, or a leased Litestream writer when replica settings are present.
 */
export async function openServerDatabase(
  path: string,
  env: Record<string, string | undefined> = process.env,
  log: (message: string) => void = (message) => console.log(`handoff: ${message}`),
): Promise<ServerDatabase> {
  const remote = remoteStoreSettings(env);
  if (remote) {
    // The database service owns durability (the lease, the restore and Litestream run there); the schema runs here.
    const store = await openLibsqlStore(remote, MIGRATIONS);
    return { store, handoff: null, description: `sqliteless ${remote.url}`, close: async () => store.close() };
  }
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
    return { store, handoff: null, description: path, close: async () => store.close() };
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
    description: `${path} (copy in Blob Storage)`,
    async close() {
      await handoff.close();
      store.close();
    },
  };
}
