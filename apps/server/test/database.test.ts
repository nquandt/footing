import { describe, expect, test } from "bun:test";
import { afterResets } from "../../../test/test-store.ts";
import { FILE_STORE_ENV, openServerDatabase, remoteStoreSettings } from "../src/database.ts";

const sqlitelessUrl = process.env.FOOTING_TEST_SQLITELESS_URL?.trim() || undefined;

describe("remoteStoreSettings: FOOTING_DB_URL selects the sqliteless store", () => {
  test("no FOOTING_DB_URL: the file store", () => {
    expect(remoteStoreSettings({})).toBeNull();
    expect(remoteStoreSettings({ FOOTING_DB_URL: " " })).toBeNull();
    expect(() => remoteStoreSettings({ FOOTING_DB_TOKEN: "t" })).toThrow("without FOOTING_DB_URL");
  });

  test("the URL and the token", () => {
    expect(remoteStoreSettings({ FOOTING_DB_URL: "https://db.example.test/footing/", FOOTING_DB_TOKEN: "t" })).toEqual({
      url: "https://db.example.test/footing/",
      authToken: "t",
    });
    expect(remoteStoreSettings({ FOOTING_DB_URL: "http://localhost:7775/app/" })).toEqual({
      url: "http://localhost:7775/app/",
    });
  });

  test("a file-store setting with FOOTING_DB_URL: the server does not start", () => {
    for (const name of FILE_STORE_ENV) {
      expect(() => remoteStoreSettings({ FOOTING_DB_URL: "http://localhost:7775/app/", [name]: "x" })).toThrow(name);
    }
  });

  test("a URL that is not one database: refused", () => {
    for (const [url, message] of [
      ["not a url", "http(s) URL"],
      ["ftp://db.example.test/footing/", "http(s) URL"],
      ["https://user:pw@db.example.test/footing/", "credentials"],
      ["https://db.example.test/footing/?token=x", "query"],
      ["https://db.example.test/footing/#x", "fragment"],
      ["https://db.example.test/footing", 'ends with "/"'],
      ["https://db.example.test/", 'ends with "/"'],
    ] as const) {
      expect(() => remoteStoreSettings({ FOOTING_DB_URL: url }), url).toThrow(message);
    }
  });

  test("production: https and a token", () => {
    expect(() =>
      remoteStoreSettings({
        NODE_ENV: "production",
        FOOTING_DB_URL: "http://db.example.test/footing/",
        FOOTING_DB_TOKEN: "t",
      }),
    ).toThrow("https");
    expect(() =>
      remoteStoreSettings({ NODE_ENV: "production", FOOTING_DB_URL: "https://db.example.test/footing/" }),
    ).toThrow("FOOTING_DB_TOKEN");
  });

  test("openServerDatabase refuses both stores before it touches either", async () => {
    await expect(
      openServerDatabase("unused.db", {
        FOOTING_DB_URL: "http://localhost:7775/app/",
        LITESTREAM_REPLICA_URL: "abs://x",
      }),
    ).rejects.toThrow("LITESTREAM_REPLICA_URL");
  });
});

describe.skipIf(!sqlitelessUrl)("openServerDatabase on sqliteless", () => {
  test("no handoff and no local file; the store works", async () => {
    await afterResets();
    const lines: string[] = [];
    const database = await openServerDatabase("never-created.db", { FOOTING_DB_URL: sqlitelessUrl as string }, (line) =>
      lines.push(line),
    );
    try {
      expect(database.handoff).toBeNull();
      expect(database.description).toBe(`sqliteless ${sqlitelessUrl}`);
      expect(await database.store.tx((u) => u.usage.count("2026-01-01T00:00:00.000Z"))).toBeGreaterThanOrEqual(0);
      expect(lines).toEqual([]);
      expect(await Bun.file("never-created.db").exists()).toBe(false);
    } finally {
      await database.close();
    }
  });
});
