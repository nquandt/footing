import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CONFORMANCE_INPUT_SCHEMA as INPUT, CONFORMANCE_OUTPUT_SCHEMA as OUTPUT } from "../src/conformance.ts";
import {
  AgentList,
  AgentRun,
  type AgentRunClient,
  AgentRunError,
  AgentRunRequest,
  checkInputSchema,
  checkOutputSchema,
  checkSchema,
  ERROR_CODES,
  isActive,
  isAgentRunError,
  localTimeoutMs,
  openApiJson,
  parseRunRequest,
  REQUEST_ERROR_CODES,
  RUN_ERROR_CODES,
  type RunAnswer,
  RunPersona,
  signWebhook,
  validateJson,
  verifyWebhook,
  waitForRun,
  webhookHeaders,
  webhookSecretProblem,
} from "../src/index.ts";

const good = {
  agent: "footing",
  persona: "reader",
  input: { rulePackId: "footing-core@0.3.0", repoUrl: "https://github.com/contoso/footing", ref: "9f1c2ab" },
  requestedBy: "user:7f1c0d2e-0000-4000-8000-000000000001",
  correlationId: "snap_01",
  identity: { mode: "service" },
  limits: { timeoutSeconds: 900, maxTurns: 40 },
  model: { provider: "github-copilot", name: "gpt-5-mini" },
  metadata: { client: "footing", purpose: "judge", "repo-id": "repo_1" },
  callback: { url: "https://footing.example.com/hooks/agent-runs" },
};

const issues = (body: unknown) => {
  const r = AgentRunRequest.safeParse(body);
  return r.success ? [] : r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
};

/** A run as Agent Plane answers it, with every field. */
function runOf(over: Record<string, unknown> = {}) {
  return {
    id: "run_1",
    agent: "footing",
    persona: "reader",
    status: "running",
    identity: { mode: "service" },
    metadata: {},
    input: {},
    limits: { timeoutSeconds: 600 },
    createdAt: "2026-12-09T12:00:00.000Z",
    startedAt: "2026-12-09T12:00:01.000Z",
    finishedAt: null,
    deadlineAt: "2026-12-09T12:10:00.000Z",
    updatedAt: "2026-12-09T12:00:01.000Z",
    expiresAt: null,
    resumes: 0,
    outputs: {},
    missing: ["commit"],
    invalid: [],
    result: null,
    error: null,
    ...over,
  };
}

describe("run request schema", () => {
  test("accepts a typed request: input, persona, requestedBy, model, callback", () => {
    const r = AgentRunRequest.parse(good);
    expect(r.persona).toBe("reader");
    expect(r.input).toEqual(good.input);
  });

  test.each([
    ["no agent", { ...good, agent: undefined }, "agent"],
    ["a prompt (the persona holds it now)", { ...good, prompt: "Grade it." }, ""],
    ["bad agent name", { ...good, agent: "../etc" }, "agent"],
    ["camelCase metadata key", { ...good, metadata: { repoId: "x" } }, "metadata"],
    ["on-behalf-of without a subject", { ...good, identity: { mode: "on-behalf-of" } }, "identity"],
    ["requestedBy not a user", { ...good, requestedBy: "svc:x" }, "requestedBy"],
    [
      "17 metadata keys",
      { ...good, metadata: Object.fromEntries([...Array(17).keys()].map((i) => [`k${i}`, "v"])) },
      "metadata",
    ],
    ["timeout 0", { ...good, limits: { timeoutSeconds: 0 } }, "limits.timeoutSeconds"],
    ["timeout over a day", { ...good, limits: { timeoutSeconds: 86_401 } }, "limits.timeoutSeconds"],
    ["unknown limit", { ...good, limits: { hints: 3 } }, "limits"],
    ["correlationId over 128", { ...good, correlationId: "x".repeat(129) }, "correlationId"],
  ])("refuses %s", (_name, body, path) => {
    const found = issues(body);
    expect(found.length).toBeGreaterThan(0);
    expect(found.some((i) => i.startsWith(path))).toBe(true);
  });
});

describe("parseRunRequest (Agent Plane's readBody)", () => {
  const codeOf = (body: unknown) => {
    try {
      parseRunRequest(body);
      return "ok";
    } catch (err) {
      return isAgentRunError(err) ? `${err.code}${err.errors.length ? " +errors" : ""}` : "threw";
    }
  };
  test.each([
    ["a good request", good, "ok"],
    ["no input (the host answers invalid_input)", { ...good, input: undefined }, "ok"],
    ["a prompt", { ...good, prompt: "Grade it." }, "invalid_request"],
    ["skills", { ...good, skills: [] }, "unsupported_feature"],
    ["output.schema", { ...good, output: { schema: { type: "object" } } }, "unsupported_feature"],
    ["workspace", { ...good, workspace: {} }, "unsupported_feature"],
    ["connections", { ...good, connections: [] }, "unsupported_feature"],
    ["mcpServers", { ...good, mcpServers: [] }, "unsupported_feature"],
    ["a team agent (a later owner mode)", { ...good, identity: { mode: "team-agent" } }, "unsupported_feature"],
    ["on-behalf-of without a subject", { ...good, identity: { mode: "on-behalf-of" } }, "invalid_request +errors"],
    ["an unknown field", { ...good, extra: 1 }, "invalid_request +errors"],
  ])("%s → %s", (_name, body, code) => {
    expect(codeOf(body)).toBe(code);
  });
});

describe("schema subset and R-13", () => {
  test("the conformance persona's schemas are a portable input and output schema", () => {
    expect(checkInputSchema(INPUT)).toEqual([]);
    expect(checkOutputSchema(OUTPUT)).toEqual([]);
  });

  test("the registry files are the constants", () => {
    const dir = new URL("../conformance/registry/agents/conformance/sum/", import.meta.url);
    expect(JSON.parse(readFileSync(new URL("input.schema.json", dir), "utf8"))).toEqual(INPUT);
    expect(JSON.parse(readFileSync(new URL("output.schema.json", dir), "utf8"))).toEqual(OUTPUT);
  });

  test.each([
    [{ type: "object", $ref: "#/x" }, 'keyword "$ref"'],
    [{ type: "string", pattern: "^a" }, 'keyword "pattern"'],
    [{ type: "date" }, "unknown type"],
    [{ description: "no type" }, 'needs "type"'],
    [{ type: "object", required: ["a"], properties: {} }, 'required "a"'],
    [{ type: "array", maxItems: -1 }, '"maxItems"'],
    [{ type: "object", additionalProperties: { type: "string" } }, '"additionalProperties"'],
    [{ type: "array", items: { type: "string", format: "uri" } }, "/items"],
  ])("the subset refuses %j", (schema, fragment) => {
    expect(checkSchema(schema).join("\n")).toContain(fragment);
  });

  test.each([
    [{ type: "array", items: { type: "string" } }, 'type "object"'],
    [{ type: "object", properties: { a: { type: "string" } } }, "additionalProperties: false"],
    [{ type: "object", additionalProperties: false, properties: {} }, "at least one property"],
    [{ type: "object", additionalProperties: false, properties: { "pull-request": { type: "string" } } }, "field name"],
    [{ type: "object", additionalProperties: false, properties: { _x: { type: "string" } } }, "field name"],
  ])("an output schema refuses %j", (schema, fragment) => {
    expect(checkOutputSchema(schema).join("\n")).toContain(fragment);
  });

  test("an input schema has an object root", () => {
    expect(checkInputSchema({ type: "string" }).join()).toContain('type "object"');
  });

  const schema = {
    type: "object",
    required: ["explanation", "files"],
    properties: {
      explanation: { type: "string", maxLength: 2000 },
      files: {
        type: "array",
        maxItems: 5,
        items: {
          type: "object",
          required: ["path", "content", "reason"],
          properties: { path: { type: "string" }, content: { type: "string" }, reason: { type: "string" } },
        },
      },
    },
  };
  test("validates a good output", () => {
    expect(
      validateJson(schema, { explanation: "e", files: [{ path: "AGENTS.md", content: "# x", reason: "r" }] }),
    ).toEqual([]);
  });

  test.each([
    [{ files: [] }, 'missing "explanation"'],
    [{ explanation: 1, files: [] }, "/explanation: expected string"],
    [{ explanation: "e", files: [1, 2, 3, 4, 5, 6] }, "more than 5 items"],
    [{ explanation: "e", files: [{ path: "a" }] }, '/files/0: missing "content"'],
    [{ explanation: "x".repeat(2001), files: [] }, "longer than 2000"],
    ["text", "expected object"],
  ])("finds problems in %j", (value, fragment) => {
    expect(validateJson(schema, value).join("\n")).toContain(fragment);
  });

  test("enum, const, integer, additionalProperties false, min and max", () => {
    const s = {
      type: "object",
      additionalProperties: false,
      properties: {
        level: { type: "integer", minimum: 0, maximum: 4 },
        kind: { enum: ["a", "b"] },
        v: { const: 1 },
      },
    };
    expect(validateJson(s, { level: 2, kind: "a", v: 1 })).toEqual([]);
    expect(validateJson(s, { level: 2.5 }).join()).toContain("expected integer");
    expect(validateJson(s, { level: 5 }).join()).toContain("greater than 4");
    expect(validateJson(s, { kind: "c" }).join()).toContain("one of");
    expect(validateJson(s, { v: 2 }).join()).toContain("must be 1");
    expect(validateJson(s, { extra: true }).join()).toContain('unexpected property "extra"');
    expect(validateJson({ type: "number" }, 3)).toEqual([]);
  });
});

describe("run resource", () => {
  test("parses a full run and keeps a host's extra fields", () => {
    const run = AgentRun.parse(
      runOf({
        status: "succeeded",
        finishedAt: "2026-12-09T12:01:00.000Z",
        expiresAt: "2026-12-16T12:01:00.000Z",
        model: "github-copilot/gpt-5-mini",
        outputs: { commit: "9f1c2ab" },
        missing: [],
        result: { output: { commit: "9f1c2ab" }, text: "done" },
        hostExtra: "kept",
      }),
    );
    expect(run.result?.artifacts).toEqual([]);
    expect(run.outputs).toEqual({ commit: "9f1c2ab" });
    expect((run as Record<string, unknown>).hostExtra).toBe("kept");
  });

  test("a failed run keeps its partial outputs, missing and invalid", () => {
    const run = AgentRun.parse(
      runOf({
        status: "failed",
        outputs: { commit: "9f1c2ab" },
        missing: ["results"],
        invalid: [{ field: "results", problems: ['/results/0: missing "checkId"'] }],
        error: { code: "output_invalid", message: "hint cap", retryable: true },
      }),
    );
    expect(run.invalid[0]?.field).toBe("results");
    expect(run.error?.code).toBe("output_invalid");
  });

  test("resuming is an active status", () => {
    expect(AgentRun.parse(runOf({ status: "resuming", resumes: 1 })).status).toBe("resuming");
    expect(isActive("resuming")).toBe(true);
    expect(isActive("timed_out")).toBe(false);
  });

  test("refuses an unknown status, a run without outputs, a bad sha256", () => {
    expect(AgentRun.safeParse(runOf({ status: "done" })).success).toBe(false);
    const { outputs: _o, ...noOutputs } = runOf();
    expect(AgentRun.safeParse(noOutputs).success).toBe(false);
    const bad = runOf({
      status: "succeeded",
      result: { artifacts: [{ name: "patch", mediaType: "text/x-diff", sizeBytes: 1, sha256: "xyz", href: "/" }] },
    });
    expect(AgentRun.safeParse(bad).success).toBe(false);
  });

  test("the agent list has persona kinds, features, limits and defaultModel", () => {
    const list = AgentList.parse({
      agents: [
        {
          id: "footing",
          displayName: "Footing",
          personas: [
            { id: "reader", kind: "run", description: "r", default: true },
            { id: "chat", kind: "conversation" },
          ],
          features: [
            "input.schema",
            "output.schema",
            "output.partial",
            "identity.service",
            "wait",
            "callback",
            "resume",
          ],
          limits: { timeoutSeconds: 600, maxTurns: 60, hints: 3 },
          defaultModel: { provider: "github-copilot", name: "gpt-5-mini" },
        },
      ],
    });
    expect(list.agents[0]?.personas.map((p) => p.kind)).toEqual(["run", "conversation"]);
    expect(AgentList.safeParse({ agents: [{ id: "a", personas: [{ id: "p" }] }] }).success).toBe(false);
  });

  test("a run persona has its schemas", () => {
    const p = RunPersona.parse({
      agent: "conformance",
      id: "sum",
      kind: "run",
      default: true,
      inputSchema: INPUT,
      outputSchema: OUTPUT,
      limits: { timeoutSeconds: 600, maxTurns: 10, hints: 3 },
      model: null,
      models: [],
      tools: { shell: false },
    });
    expect(p.outputSchema).toEqual(OUTPUT);
  });
});

test("error codes: Agent Plane's request codes and the run codes", () => {
  expect([...REQUEST_ERROR_CODES]).toEqual([
    "invalid_request",
    "invalid_input",
    "unknown_agent",
    "unsupported_feature",
    "model_not_allowed",
    "unauthorized",
    "forbidden",
    "not_found",
    "method_not_allowed",
    "idempotency_conflict",
    "invalid_answer",
    "not_open",
    "unavailable",
    "internal",
  ]);
  expect([...RUN_ERROR_CODES]).toEqual([
    "no_output",
    "output_invalid",
    "provider_error",
    "timeout",
    "cancelled",
    "internal",
    "grant_required",
    "login_required",
    "policy_required",
    "forbidden",
    "unanswered",
  ]);
  expect(ERROR_CODES.invalid_input).toEqual({ status: 400, retryable: false });
  // A run for a person (Agent Plane 0.10.0): retryable as agentplane docs/runs.md says.
  expect(ERROR_CODES.grant_required.retryable).toBe(true);
  expect(ERROR_CODES.login_required.retryable).toBe(true);
  expect(ERROR_CODES.policy_required.retryable).toBe(false);
  expect(ERROR_CODES.forbidden.retryable).toBe(false);
  const e = new AgentRunError("invalid_input", "bad", 400, ["/numbers: expected array"]);
  expect(e.retryable).toBe(false);
  expect(isAgentRunError(e)).toBe(true);
  expect(e.toProblem()).toEqual({
    title: "invalid_input: bad",
    status: 400,
    code: "invalid_input",
    errors: ["/numbers: expected array"],
  });
  expect(new AgentRunError("output_invalid", "x").retryable).toBe(true);
  expect(new AgentRunError("cancelled", "x").retryable).toBe(false);
});

test("openapi.json is the generated document (run `bun run openapi` after a schema change)", () => {
  const onDisk = readFileSync(new URL("../openapi.json", import.meta.url), "utf8");
  expect(onDisk).toBe(openApiJson());
  const doc = JSON.parse(onDisk);
  expect(Object.keys(doc.paths)).toEqual([
    "/v1/agents",
    "/v1/agents/{id}/personas/{persona}",
    "/v1/runs",
    "/v1/runs/{id}",
    "/v1/runs/{id}/cancel",
    "/v1/runs/{id}/artifacts/{name}",
  ]);
  const req = doc.components.schemas.AgentRunRequest;
  expect(req.required).toEqual(["agent"]);
  expect(req.properties.input).toBeDefined();
  expect(req.properties.prompt).toBeUndefined();
  expect(req.additionalProperties).toBe(false);
  expect(doc.components.schemas.AgentRun.properties.status.enum).toContain("resuming");
  expect(Object.keys(doc.components.schemas)).toEqual(expect.arrayContaining(["RunPersona", "RunWebhook", "Problem"]));
});

describe("webhooks (Standard Webhooks)", () => {
  const secret = `whsec_${Buffer.from("0123456789abcdef01234567").toString("base64")}`;
  const body = JSON.stringify({ id: "run_1", status: "succeeded", updatedAt: "2026-12-09T12:01:00.000Z" });
  const now = new Date("2026-12-09T12:01:00.000Z");
  const ts = now.getTime() / 1000;
  const headers = (h: Record<string, string>) => new Headers(h);

  test("the signature is v1,base64(HMAC-SHA256(id.timestamp.body)) with the key after whsec_", () => {
    // A known answer, computed apart from this code (Python's hmac over "msg_1.1796817660.<body>").
    expect(ts).toBe(1796817660);
    expect(signWebhook(secret, "msg_1", ts, body)).toBe("v1,73jbiapdH/QY+wEViYLBK3JDVqut5t5UyMJ2i4/e2+k=");
    expect(signWebhook(secret, "msg_2", ts, body)).not.toBe(signWebhook(secret, "msg_1", ts, body));
  });

  test("verifies a delivery and parses the thin body", () => {
    const check = verifyWebhook(secret, headers(webhookHeaders(secret, "msg_1", ts, body)), body, now);
    expect(check).toEqual({
      ok: true,
      webhookId: "msg_1",
      payload: { id: "run_1", status: "succeeded", updatedAt: "2026-12-09T12:01:00.000Z" },
    });
  });

  test("any one of several signatures (a key rotation)", () => {
    const h = webhookHeaders(secret, "msg_1", ts, body);
    h["webhook-signature"] = `v1,AAAA ${h["webhook-signature"]}`;
    expect(verifyWebhook(secret, headers(h), body, now).ok).toBe(true);
  });

  test.each([
    ["a changed body", (h: Record<string, string>) => h, `${body} `, 0, "bad_signature"],
    [
      "another secret",
      (h: Record<string, string>) => ({
        ...h,
        "webhook-signature": signWebhook(`whsec_${Buffer.from("x".repeat(24)).toString("base64")}`, "msg_1", ts, body),
      }),
      body,
      0,
      "bad_signature",
    ],
    ["no webhook-id", (h: Record<string, string>) => ({ ...h, "webhook-id": "" }), body, 0, "missing_headers"],
    ["a timestamp 301 s old", (h: Record<string, string>) => h, body, 301, "bad_timestamp"],
  ] as const)("refuses %s", (_name, change, sent, skewSeconds, reason) => {
    const h = change(webhookHeaders(secret, "msg_1", ts, body));
    const check = verifyWebhook(secret, headers(h), sent, new Date(now.getTime() + skewSeconds * 1000));
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reason).toBe(reason);
  });

  test("refuses a signed body that is not { id, status, updatedAt }", () => {
    const other = JSON.stringify({ id: "run_1", status: "done" });
    const check = verifyWebhook(secret, headers(webhookHeaders(secret, "m", ts, other)), other, now);
    expect(check.ok ? "" : check.reason).toBe("bad_body");
  });

  test("a secret is whsec_ and at least 24 bytes", () => {
    expect(webhookSecretProblem(secret)).toBeNull();
    expect(webhookSecretProblem("abc")).toContain("whsec_");
    expect(webhookSecretProblem(`whsec_${Buffer.from("short").toString("base64")}`)).toContain("24 bytes");
  });
});

describe("waitForRun (polling rules)", () => {
  function scripted(statuses: Array<{ status: string; retryAfterMs?: number }>, deadlineMs = 600_000) {
    let t = 0;
    const slept: number[] = [];
    const calls: string[] = [];
    let i = 0;
    const clock = { now: () => new Date(t) };
    const client: AgentRunClient = {
      agents: async () => [],
      persona: async () => {
        throw new Error("unused");
      },
      submit: async () => {
        throw new Error("unused");
      },
      async get(runId, o) {
        calls.push(`get ${runId}${o?.waitSeconds !== undefined ? ` wait=${o.waitSeconds}` : ""}`);
        const s = statuses[Math.min(i++, statuses.length - 1)] as { status: string; retryAfterMs?: number };
        const run = AgentRun.parse(
          runOf({ id: runId, status: s.status, deadlineAt: new Date(deadlineMs).toISOString() }),
        );
        const a: RunAnswer = { run };
        if (s.retryAfterMs !== undefined) a.retryAfterMs = s.retryAfterMs;
        return a;
      },
      artifact: async () => {
        throw new Error("unused");
      },
      async cancel(runId) {
        calls.push(`cancel ${runId}`);
        return AgentRun.parse(runOf({ id: runId, status: "cancelled" }));
      },
    };
    const sleep = async (ms: number) => {
      slept.push(ms);
      t += ms;
    };
    return { client, clock, sleep, slept, calls };
  }

  test("respects Retry-After", async () => {
    const s = scripted([
      { status: "queued", retryAfterMs: 5000 },
      { status: "running", retryAfterMs: 1000 },
      { status: "succeeded" },
    ]);
    const run = await waitForRun(s.client, "r1", { clock: s.clock, sleep: s.sleep, timeoutMs: 60_000 });
    expect(run.status).toBe("succeeded");
    expect(s.slept).toEqual([5000, 1000]);
  });

  test("without Retry-After: 2 s, ×1.5, capped at 30 s", async () => {
    const s = scripted([...Array(10).fill({ status: "running" }), { status: "failed" }]);
    const run = await waitForRun(s.client, "r1", { clock: s.clock, sleep: s.sleep, timeoutMs: 3_600_000 });
    expect(run.status).toBe("failed");
    expect(s.slept).toEqual([2000, 3000, 4500, 6750, 10125, 15187.5, 22781.25, 30000, 30000, 30000]);
  });

  test("gives up at the local deadline: cancels and answers timed_out", async () => {
    const s = scripted([{ status: "running", retryAfterMs: 10_000 }]);
    const run = await waitForRun(s.client, "r1", { clock: s.clock, sleep: s.sleep, timeoutMs: 25_000 });
    expect(run.status).toBe("timed_out");
    expect(run.error?.code).toBe("timeout");
    expect(s.calls.at(-1)).toBe("cancel r1");
    expect(s.slept).toEqual([10_000, 10_000, 5000]);
  });

  test("cancelAtDeadline: false leaves the run and answers the last state (a stale run may resume)", async () => {
    const s = scripted([{ status: "running", retryAfterMs: 10_000 }]);
    const run = await waitForRun(s.client, "r1", {
      clock: s.clock,
      sleep: s.sleep,
      timeoutMs: 25_000,
      cancelAtDeadline: false,
    });
    expect(run.status).toBe("running");
    expect(s.calls.some((c) => c.startsWith("cancel"))).toBe(false);
  });

  test("resuming is active: keeps polling", async () => {
    const s = scripted([{ status: "running" }, { status: "resuming" }, { status: "running" }, { status: "succeeded" }]);
    const run = await waitForRun(s.client, "r1", { clock: s.clock, sleep: s.sleep, timeoutMs: 60_000 });
    expect(run.status).toBe("succeeded");
    expect(s.calls.length).toBe(4);
  });

  test("deadlineMarginMs: the local deadline is the run's deadlineAt + the margin", async () => {
    const s = scripted([{ status: "running", retryAfterMs: 60_000 }], 100_000);
    const run = await waitForRun(s.client, "r1", {
      clock: s.clock,
      sleep: s.sleep,
      timeoutMs: 10_000,
      deadlineMarginMs: 50_000,
      cancelAtDeadline: false,
    });
    expect(run.status).toBe("running");
    expect(s.slept).toEqual([60_000, 60_000, 30_000]);
  });

  test("wake replaces the sleep: a webhook wakes the poll early, else at the fallback", async () => {
    const s = scripted([{ status: "running" }, { status: "running" }, { status: "succeeded" }]);
    const waits: number[] = [];
    let first = true;
    const wake = async (_run: unknown, ms: number) => {
      waits.push(ms);
      const used = first ? 1500 : ms; // the first wait ends early (a webhook came), the second runs out
      first = false;
      await s.sleep(used);
    };
    const run = await waitForRun(s.client, "r1", {
      clock: s.clock,
      sleep: async () => {
        throw new Error("no sleep with wake");
      },
      timeoutMs: 3_600_000,
      wake,
      wakeFallbackMs: 300_000,
    });
    expect(run.status).toBe("succeeded");
    expect(waits).toEqual([300_000, 300_000]);
    expect(s.slept).toEqual([1500, 300_000]);
  });

  test("passes the long poll", async () => {
    const s = scripted([{ status: "running" }, { status: "cancelled" }]);
    await waitForRun(s.client, "r1", { clock: s.clock, sleep: s.sleep, timeoutMs: 60_000, waitSeconds: 25 });
    expect(s.calls).toEqual(["get r1 wait=25", "get r1 wait=25"]);
  });

  test("local timeout is limits.timeoutSeconds + 120 s", () => {
    expect(localTimeoutMs({ timeoutSeconds: 600 })).toBe(720_000);
    expect(localTimeoutMs(undefined)).toBe(1_020_000);
  });
});
