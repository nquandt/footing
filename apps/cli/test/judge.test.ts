import { afterEach, expect, test } from "bun:test";
import { webhookHeaders } from "@footing/agent-run-contract";
import { type FakeAgent, fakeAgentRunClient, fakeRunServer, manualClock } from "@footing/agent-run-fake";
import { handleRunWebhook, READER_INPUT_SCHEMA, READER_OUTPUT_SCHEMA } from "@footing/agent-tasks";
import { loadConfig } from "@footing/config";
import { Rubric } from "@footing/domain";
import { clearManagedIdentityTokenCache } from "@footing/managed-identity";
import { silentLogger } from "@footing/ports";
import { fakeHttp, json } from "@footing/ports/testing";
import { openSqliteStore } from "@footing/store-sqlite";
import { createAgentRunClient, createJudge } from "../src/judge.ts";

afterEach(() => clearManagedIdentityTokenCache());

const at = "2026-12-09T12:00:00.000Z";
const SHA = "abc123abc123abc123abc123abc123abc123abc1";

/** Agent `footing` with run personas over the proposed reader schemas (docs/agents/footing/reader). */
const footing = (...personas: string[]): FakeAgent => ({
  id: "footing",
  personas: personas.map((id) => ({ id, inputSchema: READER_INPUT_SCHEMA, outputSchema: READER_OUTPUT_SCHEMA })),
});

/** The reader's outputs for a run's input: the commit and pack echoed, one result for check c1. */
const graded = (input: unknown) => {
  const { rulePackId, ref } = input as { rulePackId: string; ref: string };
  const [id, version] = rulePackId.split("@");
  return {
    commit: ref,
    rulePack: { id, version },
    results: [
      {
        checkId: "c1",
        rubric: "r@1.0.0",
        criteria: [{ id: "c", score: 3, rationale: "r", quotes: [] }],
        summary: "s",
        suggestions: [],
      },
    ],
  };
};

test("defaults: no host (judged checks read unknown), agent footing, persona reader, a daily run cap", () => {
  const { agent } = loadConfig({ cwd: "/nonexistent-dir-for-defaults", env: {} }).config;
  expect(agent.client).toEqual({ kind: "none" });
  expect(agent.judge).toEqual({
    agent: "footing",
    persona: "reader",
    rulePacks: { tag: "rulepacks/{id}/v{version}" },
    timeoutSeconds: 600,
    staleMarginSeconds: 600,
    dailyRunCap: 500,
  });
  expect(agent.concurrency.judge).toBe(10);
});

test("none gives no client", async () => {
  const clock = manualClock(at);
  expect(
    await createAgentRunClient({ kind: "none" }, { secrets: { get: async () => null }, clock, log: silentLogger }),
  ).toBeNull();
});

test("http falls back to footing-id's managed identity when no Agent Plane identity is configured", async () => {
  const clock = manualClock(at);
  const env: Record<string, string> = {
    "env:IDENTITY_ENDPOINT": "http://localhost:42356/msi/token",
    "env:IDENTITY_HEADER": "h",
    "env:FOOTING_ID_CLIENT_ID": "cid-123",
  };
  const http = fakeHttp([
    {
      match: /^GET http:\/\/localhost:42356/,
      respond: () => json({ access_token: "mi-token", expires_in: "3600" }),
    },
  ]);
  const hostClient = fakeAgentRunClient({ clock });
  const server = fakeRunServer(hostClient, { token: "mi-token" });
  const client = await createAgentRunClient(
    {
      kind: "http",
      baseUrl: "https://agentplane.example",
      auth: {
        type: "managed-identity",
        clientId: "env:FOOTING_AGENT_PLANE_CLIENT_ID|env:FOOTING_ID_CLIENT_ID",
        audience: "api://agentplane",
      },
    },
    {
      secrets: { get: async (r) => env[r] ?? null },
      clock,
      log: silentLogger,
      http,
      fetch: (url, init) => server(new Request(url, init)),
    },
  );
  const agents = await client?.agents();
  expect(agents?.map((a) => a.id)).toEqual(["footing"]);
  const tokenUrl = new URL(http.requests[0]?.url as string);
  expect(tokenUrl.searchParams.get("client_id")).toBe("cid-123");
  expect(tokenUrl.searchParams.get("resource")).toBe("api://agentplane");
});

test("Agent Plane client id takes precedence over footing-id when both are set", async () => {
  const clock = manualClock(at);
  const env: Record<string, string> = {
    "env:IDENTITY_ENDPOINT": "http://localhost:42356/msi/token",
    "env:IDENTITY_HEADER": "h",
    "env:FOOTING_AGENT_PLANE_CLIENT_ID": "cid-agentplane",
    "env:FOOTING_ID_CLIENT_ID": "cid-footing",
  };
  const http = fakeHttp([
    {
      match: /^GET http:\/\/localhost:42356/,
      respond: () => json({ access_token: "mi-token", expires_in: "3600" }),
    },
  ]);
  const hostClient = fakeAgentRunClient({ clock });
  const server = fakeRunServer(hostClient, { token: "mi-token" });
  const client = await createAgentRunClient(
    {
      kind: "http",
      baseUrl: "https://agentplane.example",
      auth: {
        type: "managed-identity",
        clientId: "env:FOOTING_AGENT_PLANE_CLIENT_ID|env:FOOTING_ID_CLIENT_ID",
        audience: "api://agentplane",
      },
    },
    {
      secrets: { get: async (r) => env[r] ?? null },
      clock,
      log: silentLogger,
      http,
      fetch: (url, init) => server(new Request(url, init)),
    },
  );
  await client?.agents();
  const tokenUrl = new URL(http.requests[0]?.url as string);
  expect(tokenUrl.searchParams.get("client_id")).toBe("cid-agentplane");
});

test("an unset client id ref fails clearly", async () => {
  await expect(
    createAgentRunClient(
      {
        kind: "http",
        baseUrl: "https://agentplane.example",
        auth: { type: "managed-identity", clientId: "env:NOPE", audience: "api://agentplane" },
      },
      { secrets: { get: async () => null }, clock: manualClock(at), log: silentLogger },
    ),
  ).rejects.toThrow("env:NOPE is not set");
});

test("createJudge: runs as the configured agent and persona, with the configured rule-pack source; judgments and usage rows in the store", async () => {
  const clock = manualClock(at);
  const config = loadConfig({ cwd: "/nonexistent-dir-for-defaults", env: {} }).config;
  const rulePacks = { repo: "https://github.com/contoso/footing-packs", tag: "packs/{id}@{version}" };
  const agent = {
    ...config.agent,
    judge: { ...config.agent.judge, persona: "reader-ref", timeoutSeconds: 120, rulePacks },
  };
  const store = openSqliteStore(":memory:");
  const host = fakeAgentRunClient({
    clock,
    agents: [footing("reader", "reader-ref")],
    script: (req) => ({ runMs: 8000, outputs: graded(req.input), usage: { inputTokens: 10, outputTokens: 5 } }),
  });
  const judge = createJudge(agent, { client: host, store, clock, log: silentLogger, sleep: clock.sleep });
  const input = {
    pack: { id: "footing-core", version: "1.0.0" },
    repo: { url: "https://github.com/contoso/api", branch: "main", ref: SHA },
    checks: [
      {
        checkId: "c1",
        rubric: Rubric.parse({ id: "r", version: "1.0.0", criteria: [{ id: "c", weight: 1, question: "q" }] }),
        skill: { name: "g", version: "0.1.0" },
        files: [{ path: "AGENTS.md", sha256: "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881" }],
      },
    ],
  };
  const out = await judge.judge(input);
  expect(out.c1).toMatchObject({ status: "judged", cached: false });
  expect(host.submitted[0]).toMatchObject({
    agent: "footing",
    persona: "reader-ref",
    limits: { timeoutSeconds: 120 },
  });
  expect(host.submitted[0]?.input).toEqual({
    rulePackId: "footing-core@1.0.0",
    rulePackRepo: "https://github.com/contoso/footing-packs",
    rulePackRef: "packs/footing-core@1.0.0",
    repoUrl: "https://github.com/contoso/api",
    branch: "main",
    ref: SHA,
  });
  expect((await judge.judge(input)).c1).toMatchObject({ status: "judged", cached: true });
  const rows = await store.tx((u) => u.usage.list());
  expect(rows).toMatchObject([
    { purpose: "judge", provider: "agent", model: "footing/reader-ref", inputTokens: 10, runId: "run_fake_0001" },
  ]);
  expect(await store.tx((u) => u.usage.count("2026-12-09T00:00:00.000Z", "judge"))).toBe(1);
  store.close();
});

test("createJudge with callback: the run carries callback.url; a webhook the server kept wakes the judge early", async () => {
  const clock = manualClock(at);
  const config = loadConfig({ cwd: "/nonexistent-dir-for-defaults", env: {} }).config;
  const url = "https://footing.example.com/hooks/agent-runs";
  const agent = {
    ...config.agent,
    judge: {
      ...config.agent.judge,
      callback: {
        url,
        allowedCallers: ["agent-plane-mi"],
        role: "Footing.Webhook",
        secretRef: "env:S",
        fallbackPollSeconds: 300,
        checkSeconds: 10,
      },
    },
  };
  const store = openSqliteStore(":memory:");
  const host = fakeAgentRunClient({
    clock,
    agents: [footing("reader")],
    callbackHosts: ["footing.example.com"],
    script: (req) => ({ queuedMs: 1000, runMs: 120_000, outputs: graded(req.input) }),
  });
  const secret = `whsec_${Buffer.from("footing-webhook-test-key-32bytes").toString("base64")}`;
  // The server's side: each sleep of the waiting judge is a chance for Agent Plane to deliver. It delivers once the
  // run has ended, so the judge reads the end well before its next fallback poll.
  let delivered = false;
  const sleep = async (ms: number) => {
    await clock.sleep(ms);
    const run = host.submitted.length ? (await host.get("run_fake_0001")).run : null;
    if (run && !delivered && run.status === "succeeded") {
      delivered = true;
      const body = JSON.stringify({ id: run.id, status: run.status, updatedAt: run.updatedAt });
      const headers = new Headers(webhookHeaders(secret, "msg_1", Math.floor(clock.now().getTime() / 1000), body));
      const answer = await handleRunWebhook(
        {
          caller: () => ({ ok: true, appId: "agent-plane-mi" }),
          secret,
          client: host,
          signals: {
            seen: (id) => store.tx((u) => u.runSignals.seen(id)),
            record: (x) => store.tx((u) => u.runSignals.record(x)),
            prune: (b) => store.tx((u) => u.runSignals.prune(b)),
          },
          clock,
          log: silentLogger,
        },
        headers,
        body,
      );
      expect(answer.status).toBe(204);
    }
  };
  const judge = createJudge(agent, { client: host, store, clock, log: silentLogger, sleep });
  const out = await judge.judge({
    pack: { id: "footing-core", version: "1.0.0" },
    repo: { url: "https://github.com/contoso/api", branch: "main", ref: SHA },
    checks: [
      {
        checkId: "c1",
        rubric: Rubric.parse({ id: "r", version: "1.0.0", criteria: [{ id: "c", weight: 1, question: "q" }] }),
        skill: { name: "g", version: "0.1.0" },
        files: [{ path: "AGENTS.md", sha256: "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881" }],
      },
    ],
  });
  expect(out.c1).toMatchObject({ status: "judged" });
  expect(host.submitted[0]?.callback).toEqual({ url });
  expect(delivered).toBe(true);
  // The run ended at 12:02:01; the judge read it within checkSeconds, not at the 12:05:00 fallback poll.
  expect(clock.now().toISOString()).toBe("2026-12-09T12:02:10.000Z");
  store.close();
});
