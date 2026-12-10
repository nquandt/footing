import type { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const MIGRATIONS_DIR = join(import.meta.dir, "..", "migrations");

/** Applies forward-only `NNNN_name.sql` migrations in order, each in its own transaction. */
export function migrate(db: Database, dir: string = MIGRATIONS_DIR): string[] {
  db.run("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
  const applied = new Set(
    db
      .query<{ name: string }, []>("SELECT name FROM schema_migrations")
      .all()
      .map((r) => r.name),
  );
  const files = readdirSync(dir)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort();
  const ran: string[] = [];
  for (const f of files) {
    if (applied.has(f)) continue;
    const sql = readFileSync(join(dir, f), "utf8");
    db.transaction(() => {
      db.run(sql);
      db.run("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)", [f, new Date().toISOString()]);
    })();
    ran.push(f);
  }
  return ran;
}
