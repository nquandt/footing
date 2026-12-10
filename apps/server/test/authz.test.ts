import { describe, expect, test } from "bun:test";
import { devIdentityProvider } from "@footing/identity-dev";
import { easyAuthIdentityProvider } from "@footing/identity-easyauth";
import type { IdentityProvider, Principal, Store } from "@footing/ports";
import { openSqliteStore } from "@footing/store-sqlite";
import { createApp, readTextWithin } from "../src/app.ts";

// Security behaviour of the HTTP API: who may call what, what an error tells the client, and the webhook body limit.

const OID = "http://schemas.microsoft.com/identity/claims/objectidentifier";
const ADA = "0b6f9a3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";

function easyAuth(claims: Array<[string, string]>): Record<string, string> {
  const body = {
    auth_typ: "aad",
    name_typ: "name",
    role_typ: "roles",
    claims: claims.map(([typ, val]) => ({ typ, val })),
  };
  return { "x-ms-client-principal": Buffer.from(JSON.stringify(body)).toString("base64") };
}

function fixed(roles: Principal["roles"]): IdentityProvider {
  return {
    kind: "test",
    authenticate: async () => ({ userId: "u-1", upn: "u@example.com", displayName: "U", groups: [], roles }),
  };
}

const ADMIN_ROUTES = ["/api/v1/admin/connections", "/api/v1/admin/jobs", "/api/v1/admin/usage"];

describe("admin endpoints need the admin role", () => {
  for (const path of ADMIN_ROUTES) {
    test(`GET ${path}: 403 for a contributor, 200 for an admin`, async () => {
      const store = openSqliteStore(":memory:");
      const contributor = await createApp({ store, identity: fixed(["viewer", "contributor"]) }).request(path);
      expect(contributor.status).toBe(403);
      expect(((await contributor.json()) as { detail: string }).detail).toBe("admins only");
      const admin = await createApp({ store, identity: fixed(["viewer", "contributor", "admin"]) }).request(path);
      expect(admin.status).toBe(200);
      store.close();
    });
  }

  test("a dev mock user without admin is refused; the default dev user is an admin", async () => {
    const store = openSqliteStore(":memory:");
    const identity = devIdentityProvider({}, {}, [{ userId: "ada", displayName: "Ada", teams: [] }]);
    const app = createApp({ store, identity });
    const ada = { headers: { cookie: "footing_dev_user=ada" } };
    for (const path of ADMIN_ROUTES) {
      expect((await app.request(path, ada)).status).toBe(403);
      expect((await app.request(path)).status).toBe(200);
    }
    store.close();
  });
});

describe("the person API behind Easy Auth", () => {
  const app = (opts: Parameters<typeof easyAuthIdentityProvider>[0] = {}) =>
    createApp({ store: openSqliteStore(":memory:"), identity: easyAuthIdentityProvider(opts) });

  test("no principal is 401; signed in with no role is 403", async () => {
    expect((await app().request("/api/v1/repos")).status).toBe(401);
    const r = await app().request("/api/v1/repos", { headers: easyAuth([[OID, ADA]]) });
    expect(r.status).toBe(403);
    expect(((await r.json()) as { detail: string }).detail).toMatch(/no Footing role/);
  });

  test("a person with an app role or on an allow list gets in", async () => {
    const viewer = easyAuth([
      [OID, ADA],
      ["roles", "Footing.Viewer"],
    ]);
    expect((await app().request("/api/v1/repos", { headers: viewer })).status).toBe(200);
    expect((await app().request("/api/v1/admin/usage", { headers: viewer })).status).toBe(403);
    const listed = easyAuth([[OID, ADA]]);
    expect((await app({ allowedPrincipals: [ADA] }).request("/api/v1/repos", { headers: listed })).status).toBe(200);
    expect((await app({ admins: [ADA] }).request("/api/v1/admin/usage", { headers: listed })).status).toBe(200);
  });

  test("an app-only token is refused on /api, even with Footing.Admin and the tenant opt-in", async () => {
    const service = "22222222-3333-4444-5555-666666666666";
    const appOnly = easyAuth([
      [OID, service],
      ["azp", service],
      ["roles", "Footing.Admin"],
    ]);
    const a = app({ allowAnyTenantUser: true, admins: [service] });
    for (const path of ["/api/v1/me", "/api/v1/repos", ...ADMIN_ROUTES]) {
      expect((await a.request(path, { headers: appOnly })).status).toBe(403);
    }
  });
});

describe("errors", () => {
  test("a 500 carries a request id, never the error; the log gets the details under that id", async () => {
    const store = openSqliteStore(":memory:");
    const broken: Store = {
      ...store,
      read: {
        ...store.read,
        inventory: async () => {
          throw new Error("SQLITE_CORRUPT at /data/footing.db secret-ish detail");
        },
      },
    };
    const logged: Array<{ message: string; data: Record<string, unknown> }> = [];
    const app = createApp({
      store: broken,
      identity: fixed(["viewer"]),
      requestId: () => "req-1",
      logError: (message, data) => logged.push({ message, data }),
    });
    const r = await app.request("/api/v1/repos");
    expect(r.status).toBe(500);
    expect(r.headers.get("x-request-id")).toBe("req-1");
    const text = await r.text();
    expect(text).not.toContain("SQLITE_CORRUPT");
    expect(JSON.parse(text)).toEqual({
      type: "about:blank",
      title: "Internal error",
      status: 500,
      detail: "request id req-1",
      requestId: "req-1",
    });
    expect(logged).toHaveLength(1);
    expect(logged[0]?.data).toMatchObject({ requestId: "req-1", method: "GET", path: "/api/v1/repos" });
    expect(String(logged[0]?.data.error)).toContain("SQLITE_CORRUPT");
    store.close();
  });
});

describe("the webhook body limit is enforced while reading", () => {
  /** A body that never ends: chunks of `size` bytes, counted as they are pulled. */
  function endless(size: number) {
    const state = { pulled: 0, cancelled: false };
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        state.pulled++;
        controller.enqueue(new Uint8Array(size).fill(120));
      },
      cancel() {
        state.cancelled = true;
      },
    });
    return { stream, state };
  }

  test("readTextWithin stops at the limit and cancels the stream", async () => {
    const { stream, state } = endless(1000);
    const req = new Request("http://x/", { method: "POST", body: stream });
    expect(await readTextWithin(req, 4500)).toBeNull();
    expect(state.pulled).toBeLessThanOrEqual(6);
    expect(state.cancelled).toBe(true);
  });

  test("readTextWithin refuses a larger Content-Length before reading; a body within the limit is read whole", async () => {
    const { stream, state } = endless(10);
    const big = new Request("http://x/", { method: "POST", body: stream, headers: { "content-length": "5000" } });
    expect(await readTextWithin(big, 4500)).toBeNull();
    expect(state.pulled).toBeLessThanOrEqual(1);
    const small = new Request("http://x/", { method: "POST", body: "héllo" });
    expect(await readTextWithin(small, 6)).toBe("héllo");
    expect(await readTextWithin(new Request("http://x/", { method: "POST", body: "héllo" }), 5)).toBeNull();
    expect(await readTextWithin(new Request("http://x/"), 5)).toBe("");
  });

  test("/hooks/agent-runs answers 413 to an endless body and never calls the handler", async () => {
    let calls = 0;
    const store = openSqliteStore(":memory:");
    const app = createApp({
      store,
      identity: fixed([]),
      runWebhook: async () => {
        calls++;
        return { status: 204 };
      },
    });
    const { stream, state } = endless(16 * 1024);
    const r = await app.request("/hooks/agent-runs", { method: "POST", body: stream });
    expect(r.status).toBe(413);
    expect(calls).toBe(0);
    expect(state.cancelled).toBe(true);
    expect((await app.request("/hooks/agent-runs", { method: "POST", body: "{}" })).status).toBe(204);
    expect(calls).toBe(1);
    store.close();
  });
});
