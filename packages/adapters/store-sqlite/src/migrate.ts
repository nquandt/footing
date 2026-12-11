import type { Database } from "bun:sqlite";
import { MIGRATIONS } from "./migrations.generated.ts";

/**
 * Applies forward-only `NNNN_name.sql` migrations in name order, each in its own transaction. The SQL is embedded
 * (`bun run embed` from ../migrations), so a compiled binary needs no migrations folder.
 */
export function migrate(db: Database, migrations: Record<string, string> = MIGRATIONS): string[] {
  db.run("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
  const applied = new Set(
    db
      .query<{ name: string }, []>("SELECT name FROM schema_migrations")
      .all()
      .map((r) => r.name),
  );
  const ran: string[] = [];
  for (const f of Object.keys(migrations).sort()) {
    if (applied.has(f)) continue;
    const sql = migrations[f] as string;
    db.transaction(() => {
      db.run(sql);
      db.run("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)", [f, new Date().toISOString()]);
    })();
    ran.push(f);
  }
  return ran;
}
