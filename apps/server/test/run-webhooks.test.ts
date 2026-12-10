import { expect, test } from "bun:test";
import { webhookHeaders } from "@footing/agent-run-contract";
import { fakeAgentRunClient, manualClock } from "@footing/agent-run-fake";
import { handleRunWebhook } from "@footing/agent-tasks";
import type { IdentityProvider, RunSignal } from "@footing/ports";
import { silentLogger } from "@footing/ports";
import { openSqliteStore } from "@footing/store-sqlite";
import { createApp } from "../src/app.ts";
import { webhookCaller } from "../src/webhook-caller.ts";

// POST /hooks/agent-runs: outside /api (a service, not a person), behind Easy Auth like every path but /healthz.
// Agent Plane's managed identity calls with an app-only Entra token; the handler checks Easy Auth's principal (app id
// and app role) and, when a secret is set, the Standard Webhooks signature.
const SECRET = `whsec_${Buffer.from("footing-webhook-test-key-32bytes").toString("base64")}`;
const nobody: IdentityProvider = { kind: "none", authenticate: async () => null };
const AP_MI = "11111111-2222-3333-4444-555555555555";
const callback = { allowedCallers: [AP_MI], role: "Footing.Webhook" };

/** What Easy Auth injects for a validated app-only token. */
function principal(claims: Array<[string, string]>): Record<string, string> {
  const body = {
    auth_typ: "aad",
    name_typ: "name",
    role_typ: "roles",
    claims: claims.map(([typ, val]) => ({ typ, val })),
  };
  return { "x-ms-client-principal": Buffer.from(JSON.stringify(body)).toString("base64") };
}
const agentPlane = principal([
  ["azp", AP_MI],
  ["roles", "Footing.Webhook"],
]);

async function hostWithRun(clock: ReturnType<typeof manualClock>) {
  const host = fakeAgentRunClient({
    clock,
    agents: [
      {
        id: "footing",
        personas: [
          {
            id: "reader",
            inputSchema: { type: "object", properties: {} },
            outputSchema: { type: "object", additionalProperties: false, properties: { a: { type: "string" } } },
          },
        ],
      },
    ],
  });
  const { run } = await host.submit(
    { agent: "footing", persona: "reader", identity: { mode: "service" }, input: {} },
    { idempotencyKey: "k" },
  );
  return { host, run };
}

test("the hook (Easy Auth and a secret): signed deliveries from Agent Plane keep a signal once; others are refused", async () => {
  const clock = manualClock("2026-12-09T12:00:00.000Z");
  const store = openSqliteStore(":memory:");
  const { host, run } = await hostWithRun(clock);
  const signals = {
    seen: (id: string) => store.tx((u) => u.runSignals.seen(id)),
    record: (s: RunSignal) => store.tx((u) => u.runSignals.record(s)),
    prune: (b: string) => store.tx((u) => u.runSignals.prune(b)),
  };
  const app = createApp({
    store,
    identity: nobody,
    runWebhook: (h, b) =>
      handleRunWebhook(
        {
          caller: webhookCaller({ kind: "easyauth" }, callback, {}),
          secret: SECRET,
          client: host,
          signals,
          clock,
          log: silentLogger,
        },
        h,
        b,
      ),
  });
  const body = JSON.stringify({ id: run.id, status: run.status, updatedAt: run.updatedAt });
  const post = (headers: Record<string, string>, b = body) =>
    app.request("/hooks/agent-runs", {
      method: "POST",
      headers: { "content-type": "application/json", ...agentPlane, ...headers },
      body: b,
    });
  const ts = Math.floor(clock.now().getTime() / 1000);

  expect((await post(webhookHeaders(SECRET, "msg_1", ts, body))).status).toBe(204);
  expect((await post(webhookHeaders(SECRET, "msg_1", ts, body))).status).toBe(204);
  expect(await store.tx((u) => u.runSignals.latest(run.id))).toMatchObject({ webhookId: "msg_1", status: "succeeded" });
  const bad = await post({ ...webhookHeaders(SECRET, "msg_2", ts, body), "webhook-signature": "v1,AAAA" });
  expect(bad.status).toBe(401);
  expect(((await bad.json()) as { title: string }).title).toBe("bad_signature");
  expect((await post({}, "x".repeat(70_000))).status).toBe(413);
  // The caller: Easy Auth's principal must be Agent Plane's app id with the app role; a good signature is not enough.
  const signed = webhookHeaders(SECRET, "msg_3", ts, body);
  const refused = async (extra: Record<string, string>) => {
    const r = await post({ ...signed, ...extra });
    return [r.status, ((await r.json()) as { title: string }).title];
  };
  expect(
    await refused(
      principal([
        ["azp", "another-app"],
        ["roles", "Footing.Webhook"],
      ]),
    ),
  ).toEqual([403, "caller_not_allowed"]);
  expect(await refused(principal([["azp", AP_MI]]))).toEqual([403, "missing_role"]);
  expect(await refused({ "x-ms-client-principal": "" })).toEqual([401, "no_principal"]);
  expect(await store.tx((u) => u.runSignals.seen("msg_3"))).toBe(false);
  // The API still needs a person.
  expect((await app.request("/api/v1/me")).status).toBe(401);
  // No callback configured: no hook.
  const off = createApp({ store, identity: nobody });
  expect((await off.request("/hooks/agent-runs", { method: "POST", body })).status).toBe(404);
  store.close();
});

test("no secret: Easy Auth's principal alone authenticates the hook", async () => {
  const clock = manualClock("2026-12-09T12:00:00.000Z");
  const store = openSqliteStore(":memory:");
  const { host, run } = await hostWithRun(clock);
  const signals = {
    seen: (id: string) => store.tx((u) => u.runSignals.seen(id)),
    record: (s: RunSignal) => store.tx((u) => u.runSignals.record(s)),
    prune: (b: string) => store.tx((u) => u.runSignals.prune(b)),
  };
  const caller = webhookCaller({ kind: "easyauth" }, callback, {});
  const app = createApp({
    store,
    identity: nobody,
    runWebhook: (h, b) => handleRunWebhook({ caller, client: host, signals, clock, log: silentLogger }, h, b),
  });
  const body = JSON.stringify({ id: run.id, status: run.status, updatedAt: run.updatedAt });
  const post = (headers: Record<string, string>) =>
    app.request("/hooks/agent-runs", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    });
  expect((await post({ ...agentPlane, "webhook-id": "msg_1" })).status).toBe(204);
  expect(await store.tx((u) => u.runSignals.latest(run.id))).toMatchObject({ webhookId: "msg_1" });
  expect((await post({ "webhook-id": "msg_2" })).status).toBe(401);
  store.close();
});

test("without Easy Auth (identity.kind dev) the principal header is never read; production refuses the dev rule", () => {
  const dev = webhookCaller({ kind: "dev" }, { allowedCallers: [], role: "Footing.Webhook" }, {});
  // A forged header is not trusted, and not needed: the dev rule answers the same with or without it.
  const forged = new Headers(
    principal([
      ["azp", AP_MI],
      ["roles", "Footing.Webhook"],
    ]),
  );
  const wrong = new Headers(principal([["azp", "another-app"]]));
  expect(dev(forged)).toEqual({ ok: true, appId: "dev" });
  expect(dev(wrong)).toEqual({ ok: true, appId: "dev" });
  expect(dev(new Headers())).toEqual({ ok: true, appId: "dev" });
  expect(() => webhookCaller({ kind: "dev" }, callback, { NODE_ENV: "production" })).toThrow(/production/);
  // Easy Auth with no allowed caller refuses to start.
  expect(() => webhookCaller({ kind: "easyauth" }, { allowedCallers: [], role: "Footing.Webhook" }, {})).toThrow();
});
