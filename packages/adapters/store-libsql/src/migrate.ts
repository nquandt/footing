import type { Client, InStatement } from "@libsql/client/web";

/**
 * Splits a migration file into its statements. A Hrana batch step is one statement, and a Hrana `sequence` (the
 * client's executeMultiple) is not used: quicSQL 0.6.0 answers a failing sequence with "internal error" and no SQLite
 * message (found in Orchestra). Comments are dropped; a `;` in a string, a quoted name or a comment does not split.
 * A trigger body (BEGIN ... END with `;` inside) is refused: no migration has one, and this splitter would cut it.
 */
export function splitSql(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let i = 0;
  const flush = () => {
    const text = current.trim();
    if (text) {
      if (/^CREATE\s+(TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i.test(text))
        throw new Error("a migration with a trigger cannot be split into statements; give it in its own form");
      statements.push(text);
    }
    current = "";
  };
  while (i < sql.length) {
    const c = sql[i] as string;
    const next = sql[i + 1];
    if (c === "-" && next === "-") {
      const end = sql.indexOf("\n", i);
      i = end === -1 ? sql.length : end;
      continue;
    }
    if (c === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end === -1) throw new Error("an unterminated /* comment in a migration");
      i = end + 2;
      current += " ";
      continue;
    }
    if (c === "'" || c === '"' || c === "`" || c === "[") {
      const close = c === "[" ? "]" : c;
      let j = i + 1;
      for (;;) {
        if (j >= sql.length) throw new Error("an unterminated quote in a migration");
        if (sql[j] === close) {
          // A doubled quote is an escaped quote ('it''s'); a ] has no escape.
          if (close !== "]" && sql[j + 1] === close) {
            j += 2;
            continue;
          }
          break;
        }
        j++;
      }
      current += sql.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === ";") {
      flush();
      i++;
      continue;
    }
    current += c;
    i++;
  }
  flush();
  return statements;
}

/**
 * Applies the forward-only migrations of the file store (the same `NNNN_name.sql` set, given by the caller) in name
 * order. Two round trips: one reads what is applied; one batch runs every pending migration and its
 * `schema_migrations` row in one write transaction (all or nothing).
 */
export async function migrateLibsql(client: Client, migrations: Record<string, string>): Promise<string[]> {
  const [, appliedRows] = await client.batch(
    [
      "CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)",
      "SELECT name FROM schema_migrations",
    ],
    "write",
  );
  const applied = new Set((appliedRows?.rows ?? []).map((r) => String(r.name)));
  const pending = Object.keys(migrations)
    .sort()
    .filter((name) => !applied.has(name));
  if (pending.length === 0) return [];
  const at = new Date().toISOString();
  const statements: InStatement[] = [];
  for (const name of pending) {
    for (const sql of splitSql(migrations[name] as string)) statements.push(sql);
    statements.push({ sql: "INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)", args: [name, at] });
  }
  await client.batch(statements, "write");
  return pending;
}
