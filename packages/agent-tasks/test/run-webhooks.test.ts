import { describe, expect, test } from "bun:test";
import { type AgentRunClient, AgentRunError, webhookHeaders } from "@footing/agent-run-contract";
import { fakeAgentRunClient, manualClock } from "@footing/agent-run-fake";
import type { RunSignal, ServiceCaller } from "@footing/ports";
import { silentLogger } from "@footing/ports";
import { handleRunWebhook, READER_INPUT_SCHEMA, RUN_SIGNAL_RETENTION_MS, signalWake } from "../src/index.ts";

const SECRET = `whsec_${Buffer.from("footing-webhook-test-key-32bytes").toString("base64")}`;
const at = new Date("2026-12-09T12:00:00.000Z");

function memorySignals() {
  const rows = new Map<string, RunSignal>();
  return {
    rows,
    seen: async (id: string) => rows.has(id),
    record: async (s: RunSignal) => {
      if (rows.has(s.webhookId)) return false;
      rows.set(s.webhookId, s);
      return true;
    },
    latest: async (runId: string) =>
      [...rows.values()].filter((s) => s.runId === runId).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))[0] ??
      null,
    prune: async (before: string) => {
      let n = 0;
      for (const [k, s] of rows) if (s.receivedAt < before && rows.delete(k)) n++;
      return n;
    },
  };
}

async function setup() {
  const clock = manualClock(at);
  const client = fakeAgentRunClient({
    clock,
    agents: [
      {
        id: "footing",
        personas: [
          {
            id: "reader",
            inputSchema: READER_INPUT_SCHEMA,
            outputSchema: { type: "object", additionalProperties: false, properties: { commit: { type: "string" } } },
          },
        ],
      },
    ],
    script: () => ({ queuedMs: 1000, runMs: 5000, outputs: { commit: "c".repeat(40) } }),
  });
  const { run } = await client.submit(
    {
      agent: "footing",
      persona: "reader",
      identity: { mode: "service" },
      input: { rulePackId: "footing-core@1.2.0", repoUrl: "https://github.com/contoso/api", ref: "c".repeat(40) },
    },
    { idempotencyKey: "k1" },
  );
  const signals = memorySignals();
  return { clock, client, run, signals };
}

// The caller check (Easy Auth's principal when deployed) is injected; its parsing is tested in identity-easyauth.
const allow = (): ServiceCaller => ({ ok: true, appId: "agent-plane-mi" });

const deliver = (secret: string, id: string, body: string, ts: number) =>
  new Headers(webhookHeaders(secret, id, ts, body));

describe("run webhooks", () => {
  test("a signed delivery: the run is read from Agent Plane (not the body) and kept once per webhook-id", async () => {
    const { clock, client, run, signals } = await setup();
    clock.advance(1500); // running now
    // The body says succeeded; Agent Plane says running: the signal is Agent Plane's.
    const body = JSON.stringify({ id: run.id, status: "succeeded", updatedAt: "2026-12-09T13:00:00.000Z" });
    const ts = Math.floor(clock.now().getTime() / 1000);
    const deps = { caller: allow, secret: SECRET, client, signals, clock, log: silentLogger };
    expect(await handleRunWebhook(deps, deliver(SECRET, "msg_1", body, ts), body)).toEqual({ status: 204 });
    expect([...signals.rows.values()]).toEqual([
      {
        webhookId: "msg_1",
        runId: run.id,
        status: "running",
        updatedAt: "2026-12-09T12:00:01.000Z",
        receivedAt: "2026-12-09T12:00:01.500Z",
      },
    ]);
    // A retry repeats the id: dropped before any read.
    const gets = client.calls.length;
    expect(await handleRunWebhook(deps, deliver(SECRET, "msg_1", body, ts), body)).toEqual({
      status: 204,
      reason: "duplicate",
    });
    expect(client.calls.length).toBe(gets);
    expect(signals.rows.size).toBe(1);
  });

  test("refused: no headers, an old timestamp, another key, a changed body, a body that is not a run", async () => {
    const { clock, client, run, signals } = await setup();
    const deps = { caller: allow, secret: SECRET, client, signals, clock, log: silentLogger };
    const body = JSON.stringify({ id: run.id, status: "running", updatedAt: run.updatedAt });
    const ts = Math.floor(clock.now().getTime() / 1000);
    const other = `whsec_${Buffer.from("another-key-another-key-32-bytes").toString("base64")}`;
    const cases: Array<[Headers, string, number, string]> = [
      [new Headers(), body, 401, "missing_headers"],
      [deliver(SECRET, "m", body, ts - 301), body, 401, "bad_timestamp"],
      [deliver(other, "m", body, ts), body, 401, "bad_signature"],
      [deliver(SECRET, "m", body, ts), body.replace("running", "failed"), 401, "bad_signature"],
      [deliver(SECRET, "m", "{}", ts), "{}", 400, "bad_body"],
    ];
    for (const [h, b, status, reason] of cases) {
      expect(await handleRunWebhook(deps, h, b)).toEqual({ status: status as 400 | 401, reason });
    }
    expect(signals.rows.size).toBe(0);
  });

  test("the run cannot be read: not Footing's run is dropped (204); Agent Plane down is retried (503)", async () => {
    const { clock, client, signals } = await setup();
    const body = JSON.stringify({ id: "run_other", status: "running", updatedAt: at.toISOString() });
    const ts = Math.floor(clock.now().getTime() / 1000);
    const deps = { caller: allow, secret: SECRET, client, signals, clock, log: silentLogger };
    expect(await handleRunWebhook(deps, deliver(SECRET, "m1", body, ts), body)).toEqual({
      status: 204,
      reason: "not_found",
    });
    const down: AgentRunClient = {
      ...client,
      get: async () => {
        throw new AgentRunError("unavailable", "down");
      },
    };
    expect(await handleRunWebhook({ ...deps, client: down }, deliver(SECRET, "m2", body, ts), body)).toEqual({
      status: 503,
      reason: "run_unavailable",
    });
    // Not recorded: the retry (same id) is handled again.
    expect(await signals.seen("m2")).toBe(false);
  });

  test("old signals are pruned on a delivery", async () => {
    const { clock, client, run, signals } = await setup();
    await signals.record({
      webhookId: "old",
      runId: "r",
      status: "succeeded",
      updatedAt: "x",
      receivedAt: at.toISOString(),
    });
    clock.advance(RUN_SIGNAL_RETENTION_MS + 1);
    const body = JSON.stringify({ id: run.id, status: "succeeded", updatedAt: run.updatedAt });
    const ts = Math.floor(clock.now().getTime() / 1000);
    await handleRunWebhook(
      { caller: allow, secret: SECRET, client, signals, clock, log: silentLogger },
      deliver(SECRET, "new", body, ts),
      body,
    );
    expect([...signals.rows.keys()]).toEqual(["new"]);
  });

  test("the caller is checked first: a refused caller gets its status, nothing is read or kept", async () => {
    const { clock, client, run, signals } = await setup();
    const body = JSON.stringify({ id: run.id, status: "running", updatedAt: run.updatedAt });
    const ts = Math.floor(clock.now().getTime() / 1000);
    const gets = client.calls.length;
    const refusals: ServiceCaller[] = [
      { ok: false, status: 401, reason: "no_principal" },
      { ok: false, status: 403, reason: "caller_not_allowed" },
      { ok: false, status: 403, reason: "missing_role" },
    ];
    for (const r of refusals) {
      if (r.ok) continue;
      const deps = { caller: () => r, secret: SECRET, client, signals, clock, log: silentLogger };
      // A good signature does not make up for a refused caller.
      expect(await handleRunWebhook(deps, deliver(SECRET, "m", body, ts), body)).toEqual({
        status: r.status,
        reason: r.reason,
      });
    }
    expect(client.calls.length).toBe(gets);
    expect(signals.rows.size).toBe(0);
  });

  test("no secret: the signature is not checked; the body's shape is, and webhook-id drops repeats", async () => {
    const { clock, client, run, signals } = await setup();
    const deps = { caller: allow, client, signals, clock, log: silentLogger };
    const body = JSON.stringify({ id: run.id, status: "queued", updatedAt: run.updatedAt });
    const h = new Headers({ "content-type": "application/json", "webhook-id": "msg_u" });
    expect(await handleRunWebhook(deps, h, body)).toEqual({ status: 204 });
    expect(await handleRunWebhook(deps, h, body)).toEqual({ status: 204, reason: "duplicate" });
    // No webhook-id: the run, status and updatedAt of the body stand in for it.
    expect(await handleRunWebhook(deps, new Headers(), body)).toEqual({ status: 204 });
    expect([...signals.rows.keys()]).toEqual(["msg_u", `${run.id}:queued:${run.updatedAt}`]);
    expect(await handleRunWebhook(deps, new Headers(), "{}")).toEqual({ status: 400, reason: "bad_body" });
    expect(await handleRunWebhook({ ...deps, secret: null }, new Headers(), "nope")).toEqual({
      status: 400,
      reason: "bad_body",
    });
  });

  test("a secret set: the signature is required as well as the caller", async () => {
    const { clock, client, run, signals } = await setup();
    const deps = { caller: allow, secret: SECRET, client, signals, clock, log: silentLogger };
    const body = JSON.stringify({ id: run.id, status: "queued", updatedAt: run.updatedAt });
    const unsigned = new Headers({ "content-type": "application/json", "webhook-id": "msg_u" });
    expect(await handleRunWebhook(deps, unsigned, body)).toEqual({ status: 401, reason: "missing_headers" });
    const ts = Math.floor(clock.now().getTime() / 1000);
    expect(await handleRunWebhook(deps, deliver(SECRET, "msg_s", body, ts), body)).toEqual({ status: 204 });
  });

  test("signalWake: returns when a newer signal of the run is in the store, else after the full wait", async () => {
    const { clock, run, signals } = await setup();
    const wake = signalWake({ latest: signals.latest, sleep: clock.sleep, checkMs: 10_000 });
    await wake(run, 25_000);
    expect(clock.now().toISOString()).toBe("2026-12-09T12:00:25.000Z");
    // A signal no newer than the run as read: not a reason to poll.
    await signals.record({
      webhookId: "a",
      runId: run.id,
      status: run.status,
      updatedAt: run.updatedAt,
      receivedAt: "",
    });
    await wake(run, 20_000);
    expect(clock.now().toISOString()).toBe("2026-12-09T12:00:45.000Z");
    await signals.record({
      webhookId: "b",
      runId: run.id,
      status: "succeeded",
      updatedAt: "2026-12-09T12:00:06.000Z",
      receivedAt: "",
    });
    await wake(run, 300_000);
    expect(clock.now().toISOString()).toBe("2026-12-09T12:00:55.000Z");
  });
});
