import { afterEach, expect, test } from "bun:test";
import type { Clock, SecretStore } from "@footing/ports";
import { silentLogger } from "@footing/ports";
import { fakeHttp, json } from "@footing/ports/testing";
import { clearManagedIdentityTokenCache, ManagedIdentityError, managedIdentityTokens } from "../src/index.ts";

const T0 = Date.parse("2026-12-09T12:00:00Z");
const movingClock = () => {
  let now = T0;
  const clock: Clock = { now: () => new Date(now) };
  return {
    clock,
    advance: (ms: number) => {
      now += ms;
    },
  };
};
const env: SecretStore = {
  get: async (ref) =>
    ({ "env:IDENTITY_ENDPOINT": "http://localhost:42356/msi/token", "env:IDENTITY_HEADER": "hdr" })[ref] ?? null,
};
const RESOURCE = "https://cognitiveservices.azure.com";

afterEach(() => clearManagedIdentityTokenCache());

function endpoint(lifetimeSec = 3600) {
  let n = 0;
  const http = fakeHttp([
    {
      match: /^GET http:\/\/localhost:42356\/msi\/token/,
      respond: () => json({ access_token: `tok-${++n}`, expires_in: String(lifetimeSec) }),
    },
  ]);
  return { http, count: () => n };
}

test("request shape, cache, renewal 5 minutes before the end", async () => {
  const { clock, advance } = movingClock();
  const ep = endpoint();
  const src = managedIdentityTokens(
    { secrets: env, http: ep.http, clock, log: silentLogger },
    { resource: RESOURCE, clientId: "cid" },
  );
  expect((await src.get()).token).toBe("tok-1");
  const url = new URL(ep.http.requests[0]?.url as string);
  expect(Object.fromEntries(url.searchParams)).toEqual({
    "api-version": "2019-08-01",
    resource: RESOURCE,
    client_id: "cid",
  });
  expect(ep.http.requests[0]?.headers["x-identity-header"]).toBe("hdr");
  advance(54 * 60 * 1000);
  expect((await src.get()).token).toBe("tok-1");
  advance(2 * 60 * 1000); // 4 minutes left
  expect((await src.get()).token).toBe("tok-2");
});

test("system-assigned has no client_id; parallel callers share one request; resources are cached apart", async () => {
  const { clock } = movingClock();
  const ep = endpoint();
  const ctx = { secrets: env, http: ep.http, clock, log: silentLogger };
  const a = managedIdentityTokens(ctx, { resource: RESOURCE, clientId: null });
  const [x, y] = await Promise.all([a.get(), a.get()]);
  expect(x.token).toBe(y.token);
  expect(ep.count()).toBe(1);
  expect(new URL(ep.http.requests[0]?.url as string).searchParams.has("client_id")).toBe(false);
  await managedIdentityTokens(ctx, { resource: "https://vault.azure.net", clientId: null }).get();
  expect(ep.count()).toBe(2);
});

test("forget drops a refused token", async () => {
  const { clock } = movingClock();
  const ep = endpoint();
  const src = managedIdentityTokens(
    { secrets: env, http: ep.http, clock, log: silentLogger },
    { resource: RESOURCE, clientId: null },
  );
  const t = await src.get();
  await src.forget(t.token);
  expect((await src.get()).token).toBe("tok-2");
});

test("no endpoint, refusal and no expiry are errors without the body", async () => {
  const { clock } = movingClock();
  const none = managedIdentityTokens(
    { secrets: { get: async () => null }, http: fakeHttp([]), clock, log: silentLogger },
    { resource: RESOURCE, clientId: null, hint: "Use a key." },
  );
  const e1 = (await none.get().catch((e: unknown) => e)) as ManagedIdentityError;
  expect(e1.code).toBe("no_endpoint");
  expect(e1.message).toEndWith("Use a key.");

  const refusing = fakeHttp([
    {
      match: /^GET /,
      respond: () => json({ error: "invalid_resource", access_token: "", detail: "secret-ish" }, { status: 400 }),
    },
  ]);
  const e2 = (await managedIdentityTokens(
    { secrets: env, http: refusing, clock, log: silentLogger },
    { resource: RESOURCE, clientId: null },
  )
    .get()
    .catch((e: unknown) => e)) as ManagedIdentityError;
  expect(e2).toBeInstanceOf(ManagedIdentityError);
  expect(e2.code).toBe("refused");
  expect(e2.message).toContain("HTTP 400 invalid_resource");
  expect(e2.message).not.toContain("secret-ish");

  const noExpiry = fakeHttp([{ match: /^GET /, respond: () => json({ access_token: "tok-x" }) }]);
  const e3 = (await managedIdentityTokens(
    { secrets: env, http: noExpiry, clock, log: silentLogger },
    { resource: RESOURCE, clientId: null },
  )
    .get()
    .catch((e: unknown) => e)) as ManagedIdentityError;
  expect(e3.message).toContain("no expiry");
  expect(e3.message).not.toContain("tok-x");
});
