import type { Database } from "bun:sqlite";
import { MIGRATIONS } from "./migrations.generated.ts";

/**
 * Applies forward-only `NNNN_name.sql` migrations in name order in one immediate transaction. The SQL is embedded
 * (`bun run embed` from ../migrations), so a compiled binary needs no migrations folder. The applied list is read
 * after the transaction takes the write lock.
 */
export function migrate(db: Database, migrations: Record<string, string> = MIGRATIONS): string[] {
  const transaction = db.transaction(() => {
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
      db.run(migrations[f] as string);
      db.run("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)", [f, new Date().toISOString()]);
      ran.push(f);
    }
    return ran;
  });
  return transaction.immediate();
}
