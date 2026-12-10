import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { AgentRunError, waitForRun } from "@footing/agent-run-contract";
import { clearManagedIdentityTokenCache } from "@footing/managed-identity";
import { type SecretStore, silentLogger } from "@footing/ports";
import { fakeHttp } from "@footing/ports/testing";
import { type FetchLike, httpAgentRunClient, managedIdentityAuth } from "../src/index.ts";

// The HTTP adapter against a scripted local server: one handler per `METHOD path`, recorded requests, an injected
// clock. Nothing sleeps.

interface Seen {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

function server(routes: Record<string, (req: Seen, n: number) => Response>): FetchLike & { seen: Seen[] } {
  const seen: Seen[] = [];
  const counts = new Map<string, number>();
  const f = (async (url: string, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const req: Seen = { method: init?.method ?? "GET", url, headers };
    if (typeof init?.body === "string") req.body = init.body;
    seen.push(req);
    const u = new URL(url);
    const line = `${req.method} ${u.pathname}${u.search}`;
    const route = routes[line] ?? routes[`${req.method} ${u.pathname}`];
    if (!route) throw new Error(`no route ${line}`);
    const n = (counts.get(line) ?? 0) + 1;
    counts.set(line, n);
    return route(req, n);
  }) as FetchLike & { seen: Seen[] };
  f.seen = seen;
  return f;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const problem = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/problem+json" } });

const run = (status: string, extra: Record<string, unknown> = {}) => ({
  id: "run_1",
  agent: "footing",
  persona: "reader",
  status,
  correlationId: "c1",
  identity: { mode: "service" },
  metadata: {},
  input: { repoUrl: "https://github.com/contoso/x" },
  limits: { timeoutSeconds: 600 },
  createdAt: "2026-12-09T12:00:00Z",
  startedAt: null,
  finishedAt: null,
  deadlineAt: "2026-12-09T12:10:00Z",
  updatedAt: "2026-12-09T12:00:00Z",
  expiresAt: null,
  resumes: 0,
  outputs: {},
  missing: ["commit"],
  invalid: [],
  result: null,
  error: null,
  ...extra,
});

const req = {
  agent: "footing",
  persona: "reader",
  input: { repoUrl: "https://github.com/contoso/x" },
  correlationId: "c1",
};

async function rejects(p: Promise<unknown>): Promise<AgentRunError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof AgentRunError) return err;
    throw err;
  }
  throw new Error("expected a rejection");
}

describe("httpAgentRunClient", () => {
  test("submit: POST /v1/runs with Idempotency-Key and the bearer; 202 with Retry-After", async () => {
    const f = server({
      "POST /v1/runs": () => json(run("queued"), 202, { "retry-after": "3", location: "/v1/runs/run_1" }),
    });
    const client = httpAgentRunClient({
      baseUrl: "https://ap.example/",
      auth: { type: "api-key", key: "k3y" },
      fetch: f,
    });
    const { run: r, retryAfterMs } = await client.submit(req, { idempotencyKey: "prop_1" });
    expect(r.id).toBe("run_1");
    expect(r.result).toBeNull();
    expect(retryAfterMs).toBe(3000);
    const sent = f.seen[0] as Seen;
    expect(sent.url).toBe("https://ap.example/v1/runs");
    expect(sent.headers["idempotency-key"]).toBe("prop_1");
    expect(sent.headers.authorization).toBe("Bearer k3y");
    expect(sent.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(sent.body as string)).toEqual(req);
  });

  test("polls to a terminal state with waitForRun: queued → running → succeeded", async () => {
    const answers = [
      () => json(run("queued"), 200, { "retry-after": "2" }),
      () => json(run("running"), 200, { "retry-after": "5" }),
      () =>
        json(
          run("succeeded", {
            finishedAt: "2026-12-09T12:01:00Z",
            expiresAt: "2026-12-16T12:01:00Z",
            outputs: { explanation: "e", files: [] },
            missing: [],
            result: { output: { explanation: "e", files: [] }, text: "{}" },
          }),
        ),
    ];
    const f = server({ "GET /v1/runs/run_1": (_r, n) => (answers[n - 1] as () => Response)() });
    let t = Date.parse("2026-12-09T12:00:00Z");
    const slept: number[] = [];
    const clock = { now: () => new Date(t) };
    const client = httpAgentRunClient({ baseUrl: "https://ap.example", auth: { type: "none" }, fetch: f, clock });
    const done = await waitForRun(client, "run_1", {
      clock,
      sleep: async (ms) => {
        slept.push(ms);
        t += ms;
      },
      timeoutMs: 60_000,
    });
    expect(done.status).toBe("succeeded");
    expect(done.result?.output).toEqual({ explanation: "e", files: [] });
    expect(done.result?.artifacts).toEqual([]);
    expect(slept).toEqual([2000, 5000]);
    expect(f.seen.every((s) => s.headers.authorization === undefined)).toBe(true);
  });

  test("resuming is active: waitForRun polls on", async () => {
    const answers = [
      () => json(run("resuming", { resumes: 0 }), 200, { "retry-after": "2" }),
      () => json(run("running", { resumes: 1 }), 200, { "retry-after": "2" }),
      () => json(run("succeeded", { resumes: 1, missing: [], outputs: { commit: "abc1234" } })),
    ];
    const f = server({ "GET /v1/runs/run_1": (_r, n) => (answers[n - 1] as () => Response)() });
    let t = 0;
    const clock = { now: () => new Date(t) };
    const client = httpAgentRunClient({ baseUrl: "https://ap.example", auth: { type: "none" }, fetch: f, clock });
    const done = await waitForRun(client, "run_1", {
      clock,
      sleep: async (ms) => {
        t += ms;
      },
      timeoutMs: 60_000,
    });
    expect(done).toMatchObject({ status: "succeeded", resumes: 1, outputs: { commit: "abc1234" } });
  });

  test("a failed run keeps its partial outputs", async () => {
    const f = server({
      "GET /v1/runs/run_1": () =>
        json(
          run("failed", {
            outputs: { commit: "abc1234" },
            missing: ["results"],
            invalid: [{ field: "results", problems: ["/results/0: bad"] }],
            error: { code: "no_output", message: "hint cap", retryable: true },
          }),
        ),
    });
    const client = httpAgentRunClient({ baseUrl: "https://ap.example", auth: { type: "none" }, fetch: f });
    const { run: r } = await client.get("run_1");
    expect(r.outputs).toEqual({ commit: "abc1234" });
    expect(r.invalid[0]?.field).toBe("results");
  });

  test.each([
    ["failed", { code: "output_invalid", message: "bad", retryable: true }],
    ["cancelled", { code: "cancelled", message: "by client" }],
    ["timed_out", { code: "timeout", message: "limit" }],
  ])("terminal %s carries the error", async (status, error) => {
    const f = server({ "GET /v1/runs/run_1": () => json(run(status, { error })) });
    const client = httpAgentRunClient({ baseUrl: "https://ap.example", auth: { type: "none" }, fetch: f });
    const { run: r, retryAfterMs } = await client.get("run_1");
    expect(r.status).toBe(status as never);
    expect(r.error).toMatchObject(error);
    expect(retryAfterMs).toBeUndefined();
  });

  test("long poll: ?wait= capped at 25; Retry-After as an HTTP date", async () => {
    const f = server({
      "GET /v1/runs/run_1?wait=25": () => json(run("running"), 200, { "retry-after": "Wed, 09 Dec 2026 12:00:10 GMT" }),
    });
    const clock = { now: () => new Date("2026-12-09T12:00:00Z") };
    const client = httpAgentRunClient({ baseUrl: "https://ap.example", auth: { type: "none" }, fetch: f, clock });
    const { retryAfterMs } = await client.get("run_1", { waitSeconds: 90 });
    expect(retryAfterMs).toBe(10_000);
  });

  test("problem+json → AgentRunError with the contract code", async () => {
    const f = server({
      "POST /v1/runs": (r) => {
        const key = r.headers["idempotency-key"];
        if (key === "a") return problem(400, { title: "no agent", status: 400, code: "unknown_agent" });
        if (key === "b") return problem(409, { title: "conflict", status: 409, code: "idempotency_conflict" });
        if (key === "c")
          return problem(400, {
            title: "the input does not match the input schema of the persona",
            status: 400,
            code: "invalid_input",
            errors: ['/: missing "repoUrl"'],
          });
        if (key === "d")
          return problem(403, {
            title: "not allowed",
            detail: "not in invoke.services",
            status: 403,
            code: "forbidden",
          });
        if (key === "e") return json({ error: { code: "not_invokable", message: "not in the invoke list" } }, 403);
        if (key === "f") return new Response("upstream down", { status: 503 });
        return new Response("", { status: 401 });
      },
    });
    const client = httpAgentRunClient({ baseUrl: "https://ap.example", auth: { type: "none" }, fetch: f });
    const code = async (k: string) => rejects(client.submit(req, { idempotencyKey: k }));
    expect((await code("a")).code).toBe("unknown_agent");
    expect((await code("b")).code).toBe("idempotency_conflict");
    const invalid = await code("c");
    expect(invalid.code).toBe("invalid_input");
    expect(invalid.errors).toEqual(['/: missing "repoUrl"']);
    const refused = await code("d");
    expect(refused.code).toBe("forbidden");
    expect(refused.message).toContain("not in invoke.services");
    expect(refused.retryable).toBe(false);
    const forbidden = await code("e");
    expect(forbidden.code).toBe("forbidden");
    expect(forbidden.message).toContain("host code not_invokable");
    const down = await code("f");
    expect(down.code).toBe("unavailable");
    expect(down.status).toBe(503);
    expect(down.retryable).toBe(true);
    expect((await code("g")).code).toBe("unauthorized");
  });

  test("a network failure is a retryable internal error with status 0", async () => {
    const client = httpAgentRunClient({
      baseUrl: "https://ap.example",
      auth: { type: "none" },
      fetch: async () => {
        throw new TypeError("connection refused");
      },
    });
    const err = await rejects(client.agents());
    expect(err).toMatchObject({ code: "internal", status: 0, retryable: true });
  });

  test("a run that doesn't match the contract is refused", async () => {
    const f = server({ "GET /v1/runs/run_1": () => json({ id: "run_1", status: "done" }) });
    const client = httpAgentRunClient({ baseUrl: "https://ap.example", auth: { type: "none" }, fetch: f });
    expect((await rejects(client.get("run_1"))).message).toContain("does not match the contract");
  });

  test("agents: Agent Plane's { agents } answer; dev headers pass through", async () => {
    const f = server({
      "GET /v1/agents": () =>
        json({
          agents: [{ id: "footing", team: "platform", personas: [{ id: "reader", kind: "run", description: "d" }] }],
        }),
    });
    const client = httpAgentRunClient({
      baseUrl: "http://localhost:7071",
      auth: { type: "none" },
      headers: { "x-agentplane-principal": "user:dev" },
      fetch: f,
    });
    const agents = await client.agents();
    expect(agents[0]?.id).toBe("footing");
    expect(f.seen[0]?.headers["x-agentplane-principal"]).toBe("user:dev");
  });

  test("persona: GET /v1/agents/{id}/personas/{p}; a 404 in the conversation format is not_found", async () => {
    const f = server({
      "GET /v1/agents/footing/personas/reader": () =>
        json({
          agent: "footing",
          id: "reader",
          kind: "run",
          default: true,
          inputSchema: { type: "object", properties: {} },
          outputSchema: { type: "object", additionalProperties: false, properties: { commit: { type: "string" } } },
          limits: { timeoutSeconds: 600, hints: 3 },
          model: null,
          models: [],
          tools: { shell: true },
        }),
      "GET /v1/agents/footing/personas/nope": () => json({ error: { code: "not_found", message: "no persona" } }, 404),
    });
    const client = httpAgentRunClient({ baseUrl: "https://ap.example", auth: { type: "none" }, fetch: f });
    expect((await client.persona("footing", "reader")).limits.hints).toBe(3);
    expect((await rejects(client.persona("footing", "nope"))).code).toBe("not_found");
  });

  test("artifact: bytes, media type, sha256 checked against Digest", async () => {
    const bytes = new TextEncoder().encode("+ok\n");
    const digest = createHash("sha256").update(bytes).digest();
    const f = server({
      "GET /v1/runs/run_1/artifacts/patch": () =>
        new Response(bytes, {
          headers: { "content-type": "text/x-diff", digest: `sha-256=${digest.toString("base64")}` },
        }),
      "GET /v1/runs/run_1/artifacts/bad": () =>
        new Response(bytes, { headers: { "content-type": "text/x-diff", digest: "sha-256=AAAA" } }),
    });
    const client = httpAgentRunClient({ baseUrl: "https://ap.example", auth: { type: "none" }, fetch: f });
    const a = await client.artifact("run_1", "patch");
    expect(a.mediaType).toBe("text/x-diff");
    expect(a.sha256).toBe(digest.toString("hex"));
    expect(new TextDecoder().decode(a.bytes)).toBe("+ok\n");
    expect((await rejects(client.artifact("run_1", "bad"))).message).toContain("Digest");
  });

  test("cancel: POST /v1/runs/{id}/cancel, 202 with the run", async () => {
    const f = server({ "POST /v1/runs/run%201/cancel": () => json(run("cancelled"), 202) });
    const client = httpAgentRunClient({ baseUrl: "https://ap.example", auth: { type: "none" }, fetch: f });
    expect((await client.cancel("run 1")).status).toBe("cancelled");
    expect(f.seen[0]?.method).toBe("POST");
  });

  test("bearer token provider is asked on each call", async () => {
    let n = 0;
    const f = server({ "GET /v1/agents": () => json({ agents: [] }) });
    const client = httpAgentRunClient({
      baseUrl: "https://ap.example",
      auth: { type: "bearer", token: async () => `t${++n}` },
      fetch: f,
    });
    await client.agents();
    await client.agents();
    expect(f.seen.map((s) => s.headers.authorization)).toEqual(["Bearer t1", "Bearer t2"]);
  });
});

describe("managedIdentityAuth", () => {
  afterEach(() => clearManagedIdentityTokenCache());

  test("footing-id's token for the host's audience, cached, as the bearer", async () => {
    const t = Date.parse("2026-12-09T12:00:00Z");
    const clock = { now: () => new Date(t) };
    const http = fakeHttp([
      {
        match: /^GET http:\/\/localhost:42356\/msi\/token/,
        respond: () => json({ access_token: "mi-token", expires_in: "3600" }),
      },
    ]);
    const secrets: SecretStore = {
      get: async (ref) =>
        ({ "env:IDENTITY_ENDPOINT": "http://localhost:42356/msi/token", "env:IDENTITY_HEADER": "hdr" })[ref] ?? null,
    };
    const auth = managedIdentityAuth(
      { secrets, http, clock, log: silentLogger },
      { audience: "api://agentplane", clientId: "cid" },
    );
    const f = server({ "GET /v1/agents": () => json({ agents: [] }) });
    const client = httpAgentRunClient({ baseUrl: "https://ap.example", auth, fetch: f });
    await client.agents();
    await client.agents();
    expect(f.seen.map((s) => s.headers.authorization)).toEqual(["Bearer mi-token", "Bearer mi-token"]);
    expect(http.requests.length).toBe(1);
    const u = new URL(http.requests[0]?.url as string);
    expect(u.searchParams.get("resource")).toBe("api://agentplane");
    expect(u.searchParams.get("client_id")).toBe("cid");
  });

  test("no identity endpoint: unauthorized, before any call to the host", async () => {
    const auth = managedIdentityAuth(
      { secrets: { get: async () => null }, http: fakeHttp([]), clock: { now: () => new Date() }, log: silentLogger },
      { audience: "api://agentplane", clientId: null },
    );
    const f = server({});
    const client = httpAgentRunClient({ baseUrl: "https://ap.example", auth, fetch: f });
    const err = await rejects(client.agents());
    expect(err.code).toBe("unauthorized");
    expect(err.message).toContain("IDENTITY_ENDPOINT");
    expect(f.seen.length).toBe(0);
  });
});
