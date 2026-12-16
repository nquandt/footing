import { describe, expect, test } from "bun:test";
import { AgentRunError, type AgentRunRequest, waitForRun } from "@footing/agent-run-contract";
import { runConformance } from "@footing/agent-run-contract/conformance";
import {
  conformanceAgent,
  conformanceScript,
  type FakeAgent,
  fakeAgentRunClient,
  fakeRunServer,
  manualClock,
} from "../src/index.ts";

const agent: FakeAgent = {
  id: "footing",
  personas: [
    {
      id: "reader",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["repoUrl"],
        properties: { repoUrl: { type: "string", minLength: 8 } },
      },
      outputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["commit", "summary"],
        properties: { commit: { type: "string", minLength: 7 }, summary: { type: "string" } },
      },
      limits: { timeoutSeconds: 600, maxTurns: 60 },
      model: "github-copilot/gpt-5-mini",
      models: ["github-copilot/gpt-5"],
    },
    {
      id: "author",
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
      outputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["branch"],
        properties: { branch: { type: "string" }, pullRequestUrl: { type: "string" } },
      },
    },
  ],
  conversationPersonas: ["chat"],
};

const req: AgentRunRequest = {
  agent: "footing",
  persona: "reader",
  input: { repoUrl: "https://github.com/contoso/x" },
  correlationId: "c1",
  metadata: { purpose: "judge" },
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

describe("the fake host passes the conformance suite", () => {
  test("every scenario passes, the optional right sum too", async () => {
    const clock = manualClock();
    const client = fakeAgentRunClient({ clock, agents: [conformanceAgent], script: conformanceScript });
    const lines: string[] = [];
    const report = await runConformance(client, {
      requestedBy: "user:00000000-0000-4000-8000-000000000001",
      clock,
      sleep: clock.sleep,
      keyPrefix: "t",
      log: (l) => lines.push(l),
    });
    expect(report.scenarios.filter((s) => s.status === "fail")).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.scenarios.find((s) => s.id === "3")?.status).toBe("pass");
    expect(report.features["output.partial"]).toBe("advertised");
    expect(lines.length).toBe(report.scenarios.length);
    // Polling followed Retry-After only; nothing waited on a real timer.
    expect(new Set(clock.slept)).toEqual(new Set([2000]));
  });

  test("a host on a fake agent (an example value, not the sum) conforms; only the optional scenario fails", async () => {
    const clock = manualClock();
    const client = fakeAgentRunClient({
      clock,
      agents: [conformanceAgent],
      script: () => ({ runMs: 1000, outputs: { sum: 0, explanation: "example" } }),
    });
    const report = await runConformance(client, { clock, sleep: clock.sleep, keyPrefix: "t" });
    expect(report.ok).toBe(true);
    expect(report.scenarios.find((s) => s.id === "3")?.status).toBe("fail");
  });

  test("a host that serves other schemas fails scenario 1", async () => {
    const clock = manualClock();
    const other: FakeAgent = {
      ...conformanceAgent,
      personas: [
        {
          ...(conformanceAgent.personas[0] as FakeAgent["personas"][number]),
          outputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["sum"],
            properties: { sum: { type: "number" } },
          },
        },
      ],
    };
    const client = fakeAgentRunClient({ clock, agents: [other], script: conformanceScript });
    const report = await runConformance(client, { clock, sleep: clock.sleep, keyPrefix: "t" });
    expect(report.ok).toBe(false);
    expect(report.scenarios.find((s) => s.id === "1")?.problems).toContain("outputSchema is not the suite's");
  });

  test("a host that does not keep outputs in every state fails scenario 2", async () => {
    const clock = manualClock();
    const inner = fakeAgentRunClient({ clock, agents: [conformanceAgent], script: conformanceScript });
    const client = {
      ...inner,
      async get(id: string) {
        const a = await inner.get(id);
        return { ...a, run: { ...a.run, expiresAt: null } };
      },
    };
    const report = await runConformance(client, { clock, sleep: clock.sleep, keyPrefix: "t" });
    expect(report.scenarios.find((s) => s.id === "2")?.problems.join()).toContain("expiresAt is null");
  });
});

describe("runs", () => {
  test("the lifecycle: queued, running with partial outputs, succeeded with every field", async () => {
    const clock = manualClock();
    const client = fakeAgentRunClient({
      clock,
      agents: [agent],
      script: () => ({
        queuedMs: 1000,
        runMs: 10_000,
        sets: [{ atMs: 2000, field: "commit", value: "9f1c2ab" }],
        outputs: { summary: "fine" },
        text: "done",
      }),
    });
    const { run: created, retryAfterMs } = await client.submit(req, { idempotencyKey: "k1" });
    expect(created).toMatchObject({
      status: "queued",
      persona: "reader",
      model: "github-copilot/gpt-5-mini",
      limits: { timeoutSeconds: 600, maxTurns: 60 },
      deadlineAt: "2026-12-09T12:10:00.000Z",
      updatedAt: "2026-12-09T12:00:00.000Z",
      expiresAt: null,
      resumes: 0,
      outputs: {},
      missing: ["commit", "summary"],
      invalid: [],
      input: req.input,
      correlationId: "c1",
    });
    expect(retryAfterMs).toBe(2000);
    clock.advance(4000);
    const mid = (await client.get(created.id)).run;
    expect(mid).toMatchObject({ status: "running", outputs: { commit: "9f1c2ab" }, missing: ["summary"] });
    expect(mid.updatedAt).toBe("2026-12-09T12:00:03.000Z");
    clock.advance(10_000);
    const done = (await client.get(created.id)).run;
    expect(done).toMatchObject({
      status: "succeeded",
      finishedAt: "2026-12-09T12:00:11.000Z",
      updatedAt: "2026-12-09T12:00:11.000Z",
      expiresAt: "2026-12-16T12:00:11.000Z",
      outputs: { commit: "9f1c2ab", summary: "fine" },
      missing: [],
      result: { output: { commit: "9f1c2ab", summary: "fine" }, text: "done", artifacts: [] },
      error: null,
    });
  });

  test("a failed run keeps its partial outputs and the invalid field", async () => {
    const clock = manualClock();
    const client = fakeAgentRunClient({
      clock,
      agents: [agent],
      script: () => ({
        runMs: 5000,
        sets: [
          { atMs: 1000, field: "commit", value: "9f1c2ab" },
          { atMs: 2000, field: "summary", value: 42 },
        ],
      }),
    });
    const { run } = await client.submit(req, { idempotencyKey: "k" });
    clock.advance(5000);
    const done = (await client.get(run.id)).run;
    expect(done.status).toBe("failed");
    expect(done.error).toEqual({ code: "output_invalid", message: "invalid outputs: summary", retryable: true });
    expect(done.outputs).toEqual({ commit: "9f1c2ab" });
    expect(done.missing).toEqual(["summary"]);
    expect(done.invalid).toEqual([{ field: "summary", problems: ["/summary: expected string, got integer"] }]);
    expect(done.result).toBeNull();
  });

  test("a scripted error fails the run and keeps the outputs set so far", async () => {
    const clock = manualClock();
    const client = fakeAgentRunClient({
      clock,
      agents: [agent],
      script: () => ({
        runMs: 5000,
        sets: [{ atMs: 1000, field: "commit", value: "9f1c2ab" }],
        error: { code: "provider_error", message: "the model failed" },
      }),
    });
    const { run } = await client.submit(req, { idempotencyKey: "k" });
    clock.advance(5000);
    const done = (await client.get(run.id)).run;
    expect(done).toMatchObject({ status: "failed", outputs: { commit: "9f1c2ab" }, error: { code: "provider_error" } });
  });

  test("no required output: no_output", async () => {
    const clock = manualClock();
    const client = fakeAgentRunClient({ clock, agents: [agent], script: () => ({ runMs: 10, text: "hi" }) });
    const { run } = await client.submit(req, { idempotencyKey: "k" });
    clock.advance(10);
    expect((await client.get(run.id)).run.error?.code).toBe("no_output");
  });

  test("resuming, then running; resumes counts it; the deadline does not move", async () => {
    const clock = manualClock();
    const client = fakeAgentRunClient({
      clock,
      agents: [agent],
      script: () => ({
        runMs: 60_000,
        resume: { atMs: 10_000, forMs: 5000 },
        outputs: { commit: "9f1c2ab", summary: "s" },
      }),
    });
    const { run } = await client.submit(req, { idempotencyKey: "k" });
    clock.advance(12_000);
    const r1 = (await client.get(run.id)).run;
    expect(r1).toMatchObject({ status: "resuming", resumes: 0, updatedAt: "2026-12-09T12:00:10.000Z" });
    clock.advance(5000);
    const r2 = (await client.get(run.id)).run;
    expect(r2).toMatchObject({ status: "running", resumes: 1, deadlineAt: run.deadlineAt });
    const done = await waitForRun(client, run.id, { clock, sleep: clock.sleep, timeoutMs: 3_600_000 });
    expect(done.status).toBe("succeeded");
  });

  test("questions.route owner: the run waits past its deadline for the answer, then the deadline moves on", async () => {
    const clock = manualClock();
    const client = fakeAgentRunClient({
      clock,
      agents: [agent],
      script: () => ({
        runMs: 60_000,
        ask: { atMs: 10_000, questions: [{ id: "q1", title: "Which file?", options: ["README.md"] }] },
        outputs: { commit: "9f1c2ab", summary: "s" },
      }),
    });
    const { run } = await client.submit({ ...req, questions: { route: "owner" } }, { idempotencyKey: "k" });
    expect(run.questions).toEqual({ route: "owner", waiting: null });
    clock.advance(3_600_000);
    const waiting = (await client.get(run.id)).run;
    expect(waiting).toMatchObject({ status: "running", deadlineAt: run.deadlineAt });
    expect(waiting.questions?.waiting).toMatchObject({
      since: "2026-12-09T12:00:10.000Z",
      questions: [{ id: "q1", title: "Which file?", options: ["README.md"], allowOther: true }],
    });
    expect((await client.questions?.(run.id))?.map((q) => q.id)).toEqual(["q1"]);
    await expect(client.answer?.(run.id, "q2", { clientRequestId: "a-1", values: [["x"]] })).rejects.toThrow(
      "not_open",
    );
    const answered = await client.answer?.(run.id, "q1", { clientRequestId: "a-1", values: [["README.md"]] });
    expect(answered?.questions?.waiting).toBeNull();
    expect(Date.parse(answered?.deadlineAt as string) - Date.parse(run.deadlineAt)).toBe(3_600_000 - 10_000);
    await expect(client.answer?.(run.id, "q1", { clientRequestId: "a-2", values: [["x"]] })).rejects.toThrow(
      "not_open",
    );
    const done = await waitForRun(client, run.id, { clock, sleep: clock.sleep, timeoutMs: 3_600_000 });
    expect(done.status).toBe("succeeded");
  });

  test("without the route, a scripted ask does nothing and the run takes no answers", async () => {
    const clock = manualClock();
    const client = fakeAgentRunClient({
      clock,
      agents: [agent],
      script: () => ({
        runMs: 60_000,
        ask: { atMs: 10_000, questions: [{ id: "q1", title: "?" }] },
        outputs: { commit: "9f1c2ab", summary: "s" },
      }),
    });
    const { run } = await client.submit(req, { idempotencyKey: "k" });
    expect(run.questions).toBeUndefined();
    await expect(client.answer?.(run.id, "q1", { clientRequestId: "a-1", values: [["x"]] })).rejects.toThrow(
      "not_open",
    );
    clock.advance(60_000);
    expect((await client.get(run.id)).run.status).toBe("succeeded");
  });

  test("past the deadline: timed_out with the partial outputs", async () => {
    const clock = manualClock();
    const client = fakeAgentRunClient({
      clock,
      agents: [agent],
      script: () => ({ runMs: 3_600_000, sets: [{ atMs: 1000, field: "commit", value: "9f1c2ab" }] }),
    });
    const { run } = await client.submit({ ...req, limits: { timeoutSeconds: 60 } }, { idempotencyKey: "k" });
    clock.advance(61_000);
    const done = (await client.get(run.id)).run;
    expect(done).toMatchObject({
      status: "timed_out",
      finishedAt: "2026-12-09T12:01:00.000Z",
      outputs: { commit: "9f1c2ab" },
      error: { code: "timeout" },
    });
  });

  test("a caller's limits never exceed the persona's", async () => {
    const clock = manualClock();
    const client = fakeAgentRunClient({ clock, agents: [agent] });
    const { run } = await client.submit(
      { ...req, limits: { timeoutSeconds: 86_400, maxTurns: 5 } },
      { idempotencyKey: "k" },
    );
    expect(run.limits).toEqual({ timeoutSeconds: 600, maxTurns: 5 });
  });

  test("cancel: cancelled, idempotent, answers the run", async () => {
    const clock = manualClock();
    const client = fakeAgentRunClient({ clock, agents: [agent], script: () => ({ runMs: 60_000 }) });
    const { run } = await client.submit(req, { idempotencyKey: "k" });
    const c1 = await client.cancel(run.id);
    const c2 = await client.cancel(run.id);
    expect(c1.status).toBe("cancelled");
    expect(c2).toEqual(c1);
    expect(c1.error).toEqual({ code: "cancelled", message: "cancelled by the caller", retryable: false });
  });
});

describe("refusals, as Agent Plane answers them", () => {
  const clock = manualClock();
  const client = fakeAgentRunClient({ clock, agents: [agent], callbackHosts: ["footing.example.com"] });
  const code = async (body: unknown, key = "k-refuse") => {
    const err = await rejects(client.submit(body as AgentRunRequest, { idempotencyKey: key }));
    return `${err.code}${err.errors.length ? ` ${err.errors.join("; ")}` : ""}`;
  };

  test.each([
    ["a prompt", { ...req, prompt: "Grade it." }, "invalid_request"],
    ["skills", { ...req, skills: [] }, "unsupported_feature"],
    ["output.schema", { ...req, output: { schema: {} } }, "unsupported_feature"],
    ["workspace", { ...req, workspace: {} }, "unsupported_feature"],
    [
      "on-behalf-of (not listed by default)",
      { ...req, identity: { mode: "on-behalf-of", subject: "u" } },
      "unsupported_feature",
    ],
    ["an unknown agent", { ...req, agent: "nope" }, "unknown_agent"],
    ["an unknown persona", { ...req, persona: "nope" }, "invalid_request"],
    ["a conversation persona", { ...req, persona: "chat" }, "invalid_request"],
    ["no input", { ...req, input: undefined }, "invalid_input (input): required"],
    ["a bad input", { ...req, input: { repoUrl: "x" } }, "invalid_input /repoUrl: shorter than 8"],
    [
      "an extra input field",
      { ...req, input: { repoUrl: "https://x/y", prompt: "p" } },
      'invalid_input /: unexpected property "prompt"',
    ],
    [
      "a model the persona does not allow",
      { ...req, model: { provider: "openai", name: "gpt-4" } },
      "model_not_allowed",
    ],
    [
      "a callback on a host that is not registered",
      { ...req, callback: { url: "https://evil.example.com/x" } },
      "invalid_request",
    ],
    ["a callback over http", { ...req, callback: { url: "http://footing.example.com/x" } }, "invalid_request"],
  ])("%s", async (_name, body, expected) => {
    expect(await code(body)).toStartWith(expected);
  });

  test("a registered callback host and an allowed model are taken", async () => {
    const { run } = await client.submit(
      {
        ...req,
        model: { provider: "github-copilot", name: "gpt-5" },
        callback: { url: "https://footing.example.com/hooks/agent-runs" },
      },
      { idempotencyKey: "k-ok" },
    );
    expect(run.model).toBe("github-copilot/gpt-5");
    expect(run.callback).toEqual({ url: "https://footing.example.com/hooks/agent-runs" });
  });

  test("idempotency: the same body answers the same run; another body conflicts", async () => {
    const a = await client.submit(req, { idempotencyKey: "k-idem" });
    const b = await client.submit({ ...req }, { idempotencyKey: "k-idem" });
    expect(b.run.id).toBe(a.run.id);
    expect(await code({ ...req, input: { repoUrl: "https://github.com/contoso/y" } }, "k-idem")).toBe(
      "idempotency_conflict",
    );
  });

  test("an unknown run and every artifact: not_found", async () => {
    expect((await rejects(client.get("nope"))).code).toBe("not_found");
    const { run } = await client.submit(req, { idempotencyKey: "k-art" });
    expect((await rejects(client.artifact(run.id, "patch"))).code).toBe("not_found");
  });

  test("a persona that breaks R-13 is refused when the fake is made", () => {
    const bad: FakeAgent = {
      id: "x",
      personas: [
        {
          id: "p",
          inputSchema: { type: "object" },
          outputSchema: { type: "object", properties: { a: { type: "string" } } },
        },
      ],
    };
    expect(() => fakeAgentRunClient({ clock, agents: [bad] })).toThrow("additionalProperties: false");
  });
});

describe("agents and personas", () => {
  test("GET /v1/agents lists kinds, features, limits; the persona route serves the schemas", async () => {
    const clock = manualClock();
    const client = fakeAgentRunClient({ clock, agents: [agent] });
    const [summary] = await client.agents();
    expect(summary?.personas).toEqual([
      { id: "reader", kind: "run", default: true },
      { id: "author", kind: "run" },
      { id: "chat", kind: "conversation" },
    ]);
    expect(summary?.features).toContain("output.partial");
    expect(summary?.limits).toEqual({ timeoutSeconds: 600, maxTurns: 60, hints: 3 });
    const p = await client.persona("footing", "author");
    expect(p).toMatchObject({ agent: "footing", id: "author", kind: "run", default: false, models: [] });
    expect((await rejects(client.persona("footing", "chat"))).code).toBe("not_found");
  });
});

describe("the fake server", () => {
  const clock = manualClock();
  const client = fakeAgentRunClient({
    clock,
    agents: [agent],
    script: () => ({ runMs: 1000, outputs: { commit: "9f1c2ab", summary: "s" } }),
  });
  const server = fakeRunServer(client, { token: "t" });
  const call = (path: string, init: RequestInit = {}) =>
    server(
      new Request(`http://fake${path}`, { ...init, headers: { authorization: "Bearer t", ...(init.headers ?? {}) } }),
    );

  test("routes: agents, persona, create, get with Retry-After, cancel answers the run", async () => {
    expect((await call("/v1/agents")).status).toBe(200);
    const persona = await call("/v1/agents/footing/personas/reader");
    expect(((await persona.json()) as { id: string }).id).toBe("reader");
    const missing = await call("/v1/agents/footing/personas/nope");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: "not_found" } });
    const created = await call("/v1/runs", {
      method: "POST",
      headers: { "idempotency-key": "s1", "content-type": "application/json" },
      body: JSON.stringify(req),
    });
    expect(created.status).toBe(202);
    expect(created.headers.get("retry-after")).toBe("2");
    const { id } = (await created.json()) as { id: string };
    const cancelled = await call(`/v1/runs/${id}/cancel`, { method: "POST" });
    expect(cancelled.status).toBe(202);
    expect(((await cancelled.json()) as { status: string }).status).toBe("cancelled");
  });

  test("problem+json with errors for invalid_input; 401 without the token", async () => {
    const bad = await call("/v1/runs", {
      method: "POST",
      headers: { "idempotency-key": "s2" },
      body: JSON.stringify({ ...req, input: {} }),
    });
    expect(bad.status).toBe(400);
    expect(bad.headers.get("content-type")).toBe("application/problem+json");
    expect(await bad.json()).toMatchObject({ code: "invalid_input", errors: ['/: missing "repoUrl"'] });
    expect((await server(new Request("http://fake/v1/agents"))).status).toBe(401);
  });
});
