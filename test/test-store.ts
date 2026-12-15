// The store of a test: an in-memory SQLite store (the default), or the sqliteless store when
// FOOTING_TEST_SQLITELESS_URL names a database (the CI job test-sqliteless, docs/specs/storage.md#the-sqliteless-store).
// The tests of the store and of the server then run unchanged on both.
//
// sqliteless serves one database to the whole run, so each openTestStore() starts from an empty schema: it drops every
// table, then migrates; every call on the store waits for that. Tests run one after the other (bun test runs the files
// in one process, in turn), so the work of a test is done before the next test opens its store; resets are serialized.
import type { Store } from "@footing/ports";
import { libsqlStore, migrateLibsql, openLibsqlClient } from "@footing/store-libsql";
import { MIGRATIONS, openSqliteStore } from "@footing/store-sqlite";

const url = process.env.FOOTING_TEST_SQLITELESS_URL?.trim() || undefined;
const authToken = process.env.FOOTING_TEST_SQLITELESS_TOKEN?.trim() || undefined;

let resets: Promise<void> = Promise.resolve();

/**
 * Waits for the resets of the stores opened so far. A test that opens the sqliteless database by another way (the
 * server's openServerDatabase) waits for it first: the reset of a store that a test opened and never used runs on.
 */
export function afterResets(): Promise<void> {
  return resets;
}

/** An empty store, migrated: SQLite in memory, or the sqliteless database of FOOTING_TEST_SQLITELESS_URL. */
export function openTestStore(): Store {
  if (!url) return openSqliteStore(":memory:");
  const client = openLibsqlClient({ url, ...(authToken ? { authToken } : {}) });
  const ready = resets.then(async () => {
    const tables = await client.execute(
      "SELECT type, name FROM sqlite_schema WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_litestream_%' ORDER BY rowid DESC",
    );
    // Foreign keys are on: the newest tables (the children) go first.
    const drops = tables.rows.map((row) => `DROP ${row.type === "view" ? "VIEW" : "TABLE"} IF EXISTS "${row.name}"`);
    if (drops.length > 0) await client.batch(drops, "write");
    await migrateLibsql(client, MIGRATIONS);
  });
  resets = ready.catch(() => {});
  const store = libsqlStore(client);
  const after =
    <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      await ready;
      return fn(...args);
    };
  return {
    tx: after(store.tx.bind(store)) as Store["tx"],
    read: {
      inventory: after(store.read.inventory),
      assessmentHistory: after(store.read.assessmentHistory),
      assessmentDetail: after(store.read.assessmentDetail),
    },
    httpCache: { get: after(store.httpCache.get), put: after(store.httpCache.put) },
    close: () => store.close(),
  };
}
