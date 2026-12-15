import { afterAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { openLibsqlStore, StoreUnavailableError, splitSql, unavailable } from "../src/index.ts";

// The migrations of the file store, which this store applies too (the server passes MIGRATIONS of store-sqlite).
const migrationsDir = join(import.meta.dir, "../../store-sqlite/migrations");
const MIGRATIONS: Record<string, string> = Object.fromEntries(
  readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((f) => [f.replace(/\.sql$/, ""), readFileSync(join(migrationsDir, f), "utf8")]),
);

describe("splitSql", () => {
  test("one statement each; no comment or empty statement left", () => {
    expect(
      splitSql("CREATE TABLE a (x TEXT); -- a; comment\n/* b; */ INSERT INTO a VALUES ('x;y', \"q;\");\n;"),
    ).toEqual(["CREATE TABLE a (x TEXT)", "INSERT INTO a VALUES ('x;y', \"q;\")"]);
    expect(splitSql("INSERT INTO a VALUES ('it''s; here')")).toEqual(["INSERT INTO a VALUES ('it''s; here')"]);
  });

  test("every migration splits, and no part is only a comment", () => {
    for (const [name, sql] of Object.entries(MIGRATIONS)) {
      const parts = splitSql(sql);
      expect(parts.length, name).toBeGreaterThan(0);
      for (const part of parts) expect(part, name).toMatch(/^(CREATE|ALTER|INSERT|UPDATE|DELETE|DROP|PRAGMA)\b/i);
    }
  });

  test("a trigger (statements inside BEGIN … END) is refused, not split wrong", () => {
    expect(() => splitSql("CREATE TRIGGER t AFTER INSERT ON a BEGIN DELETE FROM b; END;")).toThrow(/trigger/i);
  });
});

describe("unavailable", () => {
  test("gateway statuses, resets and refused connections become StoreUnavailableError; the cause is walked", () => {
    for (const error of [
      Object.assign(new Error("reset"), { code: "ECONNRESET" }),
      Object.assign(new Error("Unable to connect"), { code: "ConnectionRefused" }),
      new Error("outer", { cause: Object.assign(new Error("Server returned HTTP status 503"), { status: 503 }) }),
      new Error("The socket connection was closed unexpectedly"),
    ]) {
      expect(unavailable(error)).toBeInstanceOf(StoreUnavailableError);
    }
  });

  test("other errors stay as they are", () => {
    const unique = new Error("SQLITE_CONSTRAINT: UNIQUE constraint failed: suggestions.repo_id");
    expect(unavailable(unique)).toBe(unique);
    const notFound = Object.assign(new Error("Server returned HTTP status 404"), { status: 404 });
    expect(unavailable(notFound)).toBe(notFound);
  });
});

describe("openLibsqlStore against a server that is not there", () => {
  const down = Bun.serve({ port: 0, fetch: () => new Response("starting", { status: 503 }) });
  afterAll(() => down.stop(true));

  test("503 from the ingress: StoreUnavailableError (the server answers 503 with Retry-After)", async () => {
    await expect(openLibsqlStore({ url: `http://127.0.0.1:${down.port}/app/` }, MIGRATIONS)).rejects.toBeInstanceOf(
      StoreUnavailableError,
    );
  });

  test("a refused connection: StoreUnavailableError", async () => {
    // A port that was listening and is closed now: nothing answers on it.
    const once = Bun.serve({ port: 0, fetch: () => new Response("") });
    const port = once.port;
    await once.stop(true);
    await expect(openLibsqlStore({ url: `http://127.0.0.1:${port}/app/` }, MIGRATIONS)).rejects.toBeInstanceOf(
      StoreUnavailableError,
    );
  });
});
