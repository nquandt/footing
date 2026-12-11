import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI_FILES, CliManifest } from "@footing/api-contract";
import type { IdentityProvider, Principal } from "@footing/ports";
import { openSqliteStore } from "@footing/store-sqlite";
import { createApp } from "../src/app.ts";
import {
  blobCliStore,
  CLI_TICKET_MS,
  type CliStore,
  cliPath,
  cliStoreFromEnv,
  cliTickets,
  dirCliStore,
  readManifest,
} from "../src/cli-release.ts";

// The CLI release routes (docs/specs/api.md#the-cli-release): who may read, which paths reach the store, and the
// download ticket.

const SHA = "a".repeat(64);
const MANIFEST: CliManifest = {
  schema: 1,
  version: "0.5.0",
  commit: "0123456789abcdef0123456789abcdef01234567",
  builtAt: "2026-12-11T10:00:00.000Z",
  files: [{ target: "linux-x64", name: "footing-linux-x64", sha256: SHA, size: 5 }],
};

/** A store in memory that records every path it is asked for. */
function memoryStore(files: Record<string, string>): CliStore & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    async open(path) {
      asked.push(path);
      const text = files[path];
      if (text === undefined) return null;
      const bytes = new TextEncoder().encode(text);
      return { body: new Response(bytes).body as ReadableStream<Uint8Array>, size: bytes.byteLength };
    },
  };
}

const RELEASE = {
  "latest.json": JSON.stringify(MANIFEST),
  "0.5.0/manifest.json": JSON.stringify(MANIFEST),
  "0.5.0/footing-linux-x64": "ELF!!",
  "0.5.0/SHA256SUMS": `${SHA}  footing-linux-x64\n`,
};

function as(roles: Principal["roles"] | null): IdentityProvider {
  return {
    kind: "test",
    authenticate: async () =>
      roles === null ? null : { userId: "u-1", upn: "u@example.com", displayName: "U", groups: [], roles },
  };
}

const NOW = new Date("2026-12-11T12:00:00.000Z");
function appWith(opts: { roles?: Principal["roles"] | null; store?: CliStore | null; now?: () => Date } = {}) {
  const store = opts.store === undefined ? memoryStore(RELEASE) : opts.store;
  const tickets = cliTickets(new Uint8Array(32).fill(7));
  const app = createApp({
    store: openSqliteStore(":memory:"),
    identity: as(opts.roles === undefined ? ["viewer"] : opts.roles),
    cli: store,
    cliTickets: tickets,
    now: opts.now ?? (() => NOW),
  });
  return { app, store };
}

describe("who may read the CLI release", () => {
  test("no sign-in: 401; signed in without a Footing role: 403; a viewer: 200", async () => {
    for (const path of ["/api/v1/cli", "/api/v1/cli/0.5.0/footing-linux-x64"]) {
      expect((await appWith({ roles: null }).app.request(path)).status).toBe(401);
      expect((await appWith({ roles: [] }).app.request(path)).status).toBe(403);
      expect((await appWith({ roles: ["viewer"] }).app.request(path)).status).toBe(200);
    }
    const ticket = { method: "POST" };
    expect(
      (await appWith({ roles: null }).app.request("/api/v1/cli/0.5.0/footing-linux-x64/ticket", ticket)).status,
    ).toBe(401);
    expect(
      (await appWith({ roles: [] }).app.request("/api/v1/cli/0.5.0/footing-linux-x64/ticket", ticket)).status,
    ).toBe(403);
  });

  test("GET /api/v1/cli: the latest manifest; configured false without a store; latest null before an upload", async () => {
    const res = await appWith().app.request("/api/v1/cli");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.json()).toEqual({ configured: true, latest: MANIFEST });
    expect(await (await appWith({ store: null }).app.request("/api/v1/cli")).json()).toEqual({
      configured: false,
      latest: null,
    });
    expect(await (await appWith({ store: memoryStore({}) }).app.request("/api/v1/cli")).json()).toEqual({
      configured: true,
      latest: null,
    });
  });

  test("a latest.json that is not a manifest is an error, not a release", async () => {
    let logged = "";
    const app = createApp({
      store: openSqliteStore(":memory:"),
      identity: as(["viewer"]),
      cli: memoryStore({ "latest.json": JSON.stringify({ ...MANIFEST, version: "../x" }) }),
      logError: (_m, d) => {
        logged = String(d.error);
      },
      requestId: () => "r-1",
    });
    expect((await app.request("/api/v1/cli")).status).toBe(500);
    expect(logged).toContain("latest.json is not a CLI manifest");
    await expect(readManifest(memoryStore({ "latest.json": "{" }), "latest.json")).rejects.toThrow("not JSON");
  });
});

describe("only known files of a valid version reach the store", () => {
  test("a program: its bytes, its SHA-256 and an attachment name", async () => {
    const res = await appWith().app.request("/api/v1/cli/0.5.0/footing-linux-x64");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ELF!!");
    expect(res.headers.get("x-footing-sha256")).toBe(SHA);
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="footing-linux-x64"');
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-length")).toBe("5");
    const sums = await appWith().app.request("/api/v1/cli/0.5.0/SHA256SUMS");
    expect(await sums.text()).toBe(`${SHA}  footing-linux-x64\n`);
  });

  test("traversal, unknown names and bad versions are 404 and never asked of the store", async () => {
    const paths = [
      "/api/v1/cli/..%2F..%2Fetc/passwd",
      "/api/v1/cli/0.5.0/..%2Flatest.json",
      "/api/v1/cli/0.5.0/%2E%2E",
      "/api/v1/cli/../litestream/footing.db",
      "/api/v1/cli/0.5.0-../footing-linux-x64",
      "/api/v1/cli/0.5.0-a..b/footing-linux-x64",
      "/api/v1/cli/v0.5.0/footing-linux-x64",
      "/api/v1/cli/latest/footing-linux-x64",
      "/api/v1/cli/0.5.0/footing",
      "/api/v1/cli/0.5.0/latest.json",
      "/api/v1/cli/0.5.0/footing-linux-x64.map",
      "/api/v1/cli/0.5.0/FOOTING-LINUX-X64",
    ];
    for (const path of paths) {
      const store = memoryStore(RELEASE);
      const res = await appWith({ store }).app.request(path);
      expect(res.status).toBe(404);
      expect(store.asked).toEqual([]);
    }
  });

  test("a known name that the version's manifest does not list is 404", async () => {
    const { app, store } = appWith();
    expect((await app.request("/api/v1/cli/0.5.0/footing-windows-x64.exe")).status).toBe(404);
    expect((store as ReturnType<typeof memoryStore>).asked).toEqual(["0.5.0/manifest.json"]);
    expect((await app.request("/api/v1/cli/0.6.0/footing-linux-x64")).status).toBe(404);
  });

  test("cliPath: a semver version and one of the release's file names", () => {
    expect(cliPath("0.5.0", "footing-linux-x64")).toBe("0.5.0/footing-linux-x64");
    expect(cliPath("1.2.3-rc.1", "SHA256SUMS")).toBe("1.2.3-rc.1/SHA256SUMS");
    for (const v of ["", ".", "..", "0.5", "0.5.0-", "0.5.0-.", "0.5.0-a/b", "0.5.0/..", " 0.5.0"]) {
      expect(cliPath(v, "SHA256SUMS")).toBeNull();
    }
    for (const f of ["", "..", "latest.json", "a/footing-linux-x64", "footing-linux-x64/"]) {
      expect(cliPath("0.5.0", f)).toBeNull();
    }
    expect(CLI_FILES).toEqual([
      "footing-windows-x64.exe",
      "footing-linux-x64",
      "footing-darwin-arm64",
      "footing-darwin-x64",
      "SHA256SUMS",
      "manifest.json",
    ]);
  });
});

describe("download tickets", () => {
  async function ticketPath(app: ReturnType<typeof appWith>["app"], file = "footing-linux-x64"): Promise<string> {
    const res = await app.request(`/api/v1/cli/0.5.0/${file}/ticket`, { method: "POST" });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { path: string; expiresAt: string };
    expect(body.expiresAt).toBe(new Date(NOW.getTime() + CLI_TICKET_MS).toISOString());
    expect(body.path.startsWith("/cli/download?ticket=")).toBe(true);
    return body.path;
  }

  test("a ticket downloads its file with no sign-in, until it ends", async () => {
    const signedIn = appWith();
    const path = await ticketPath(signedIn.app);
    // The download needs no principal: the same key, an app with nobody signed in.
    const anonymous = appWith({ roles: null });
    const res = await anonymous.app.request(path);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ELF!!");
    expect(res.headers.get("x-footing-sha256")).toBe(SHA);
    const late = appWith({ roles: null, now: () => new Date(NOW.getTime() + CLI_TICKET_MS) });
    expect((await late.app.request(path)).status).toBe(401);
  });

  test("a changed, foreign or missing ticket is refused", async () => {
    const path = await ticketPath(appWith().app);
    const ticket = path.slice("/cli/download?ticket=".length);
    const [data, mac] = ticket.split(".") as [string, string];
    const other = JSON.parse(Buffer.from(data, "base64url").toString()) as Record<string, unknown>;
    other.f = "SHA256SUMS";
    const forged = `${Buffer.from(JSON.stringify(other)).toString("base64url")}.${mac}`;
    const anonymous = appWith({ roles: null }).app;
    expect((await anonymous.request(`/cli/download?ticket=${forged}`)).status).toBe(401);
    expect((await anonymous.request("/cli/download")).status).toBe(401);
    expect((await anonymous.request("/cli/download?ticket=x.y")).status).toBe(401);
    // Another process (another key) does not accept it.
    const otherKey = createApp({
      store: openSqliteStore(":memory:"),
      identity: as(null),
      cli: memoryStore(RELEASE),
      cliTickets: cliTickets(new Uint8Array(32).fill(8)),
      now: () => NOW,
    });
    expect((await otherKey.request(path)).status).toBe(401);
  });

  test("no ticket for a file that cannot exist, or when the deployment serves no CLI", async () => {
    const { app } = appWith();
    expect((await app.request("/api/v1/cli/0.5.0/..%2Flatest.json/ticket", { method: "POST" })).status).toBe(404);
    expect((await app.request("/api/v1/cli/x/footing-linux-x64/ticket", { method: "POST" })).status).toBe(404);
    const none = appWith({ store: null }).app;
    expect((await none.request("/api/v1/cli/0.5.0/footing-linux-x64/ticket", { method: "POST" })).status).toBe(404);
  });

  test("a ticket holds claims that were checked when it was sealed and again when it is opened", () => {
    const t = cliTickets(new Uint8Array(32).fill(1));
    const exp = NOW.getTime() + 1000;
    expect(t.open(t.seal({ v: "0.5.0", f: "footing-linux-x64", exp }), NOW.getTime())).toEqual({
      v: "0.5.0",
      f: "footing-linux-x64",
      exp,
    });
    // A sealed ticket for a path that is not a release file still never opens.
    expect(t.open(t.seal({ v: "..", f: "footing-linux-x64", exp }), NOW.getTime())).toBeNull();
    expect(t.open(t.seal({ v: "0.5.0", f: "../x", exp }), NOW.getTime())).toBeNull();
  });
});

describe("stores", () => {
  test("a folder store reads the container's layout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "footing-cli-"));
    mkdirSync(join(dir, "0.5.0"));
    writeFileSync(join(dir, "latest.json"), JSON.stringify(MANIFEST));
    writeFileSync(join(dir, "0.5.0", "footing-linux-x64"), "ELF!!");
    const store = dirCliStore(dir);
    expect(await readManifest(store, "latest.json")).toEqual(CliManifest.parse(MANIFEST));
    const object = await store.open("0.5.0/footing-linux-x64");
    expect(object?.size).toBe(5);
    expect(await new Response(object?.body).text()).toBe("ELF!!");
    expect(await store.open("0.5.0/SHA256SUMS")).toBeNull();
  });

  test("the Blob store: the blob URL, a bearer token and the API version; 404 is none; 403 drops the token", async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const forgotten: string[] = [];
    let status = 200;
    const store = blobCliStore({
      account: "footingst12345678",
      container: "cli",
      token: { get: async () => ({ token: "tok-1" }), forget: async (t) => void forgotten.push(t) },
      fetch: async (url, init) => {
        calls.push({ url, headers: init.headers as Record<string, string> });
        return new Response(status === 200 ? "ELF!!" : "<Error/>", {
          status,
          headers: { "content-length": status === 200 ? "5" : "8" },
        });
      },
    });
    const object = await store.open("0.5.0/footing-linux-x64");
    expect(await new Response(object?.body).text()).toBe("ELF!!");
    expect(object?.size).toBe(5);
    expect(calls[0]).toEqual({
      url: "https://footingst12345678.blob.core.windows.net/cli/0.5.0/footing-linux-x64",
      headers: { authorization: "Bearer tok-1", "x-ms-version": "2023-11-03" },
    });
    status = 404;
    expect(await store.open("latest.json")).toBeNull();
    status = 403;
    await expect(store.open("latest.json")).rejects.toThrow("HTTP 403");
    expect(forgotten).toEqual(["tok-1"]);
    const token = { get: async () => ({ token: "" }), forget: async () => {} };
    expect(() => blobCliStore({ account: "Bad.Name", container: "cli", token })).toThrow("storage account");
    expect(() => blobCliStore({ account: "footingst1", container: "../x", token })).toThrow("container");
  });

  test("the environment picks the store", () => {
    const blob = (account: string, container: string): CliStore => ({
      open: async () => null,
      ...{ account, container },
    });
    expect(cliStoreFromEnv({}, blob)).toBeNull();
    expect(cliStoreFromEnv({ FOOTING_CLI_ACCOUNT: "a1b", FOOTING_CLI_CONTAINER: "cli" }, blob)).toMatchObject({
      account: "a1b",
      container: "cli",
    });
    expect(() => cliStoreFromEnv({ FOOTING_CLI_ACCOUNT: "a1b" }, blob)).toThrow("go together");
    expect(cliStoreFromEnv({ FOOTING_CLI_DIR: tmpdir() }, blob)).not.toBeNull();
  });
});
