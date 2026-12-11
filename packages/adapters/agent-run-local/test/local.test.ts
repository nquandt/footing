import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentRun, AgentRunError, isTerminal } from "@footing/agent-run-contract";
import type { Clock } from "@footing/ports";
import {
  type AgentHarness,
  callRunTool,
  copilotArgs,
  copilotEnv,
  type HarnessTurn,
  handleMcpMessage,
  type LocalAgentRunClient,
  loadAgent,
  localAgentRunClient,
  readEvents,
  readUsage,
  serveRunTools,
  writeRunState,
} from "../src/index.ts";

// The local Agent Run host with a scripted harness: no Copilot, no network, no timers. Each turn of the fake calls the
// output tools the way the Copilot CLI would through the MCP server.

const root = mkdtempSync(join(tmpdir(), "footing-local-run-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const clock: Clock = { now: () => new Date("2026-12-10T12:00:00.000Z") };
const log = { debug() {}, info() {}, warn() {}, error() {} };

const FILES = {
  "demo.yaml": `id: demo
displayName: Demo
description: A test agent.
runPersonas:
  - id: echo
    description: Echoes a word.
    input: echo/input.schema.json
    output: echo/output.schema.json
    instructions: echo/preamble.md
    limits: { timeoutSeconds: 600, hints: 2 }
`,
  "demo/echo/input.schema.json": JSON.stringify({
    type: "object",
    required: ["word"],
    properties: { word: { type: "string", minLength: 1 } },
    additionalProperties: false,
  }),
  "demo/echo/output.schema.json": JSON.stringify({
    type: "object",
    required: ["echo", "count"],
    properties: { echo: { type: "string" }, count: { type: "integer", minimum: 1 } },
    additionalProperties: false,
  }),
  "demo/echo/preamble.md": "You echo the input word.\n",
};
const agent = loadAgent(FILES, "demo");

let keys = 0;
const key = () => ({ idempotencyKey: `k-${++keys}` });

type Script = (t: HarnessTurn) => { ok?: boolean; error?: string; set?: Record<string, unknown> };

function host(script: Script, staged: string[] = []): { client: LocalAgentRunClient; turns: HarnessTurn[] } {
  const turns: HarnessTurn[] = [];
  const harness: AgentHarness = {
    name: "fake",
    async turn(t) {
      turns.push(t);
      const r = script(t);
      for (const [k, v] of Object.entries(r.set ?? {})) callRunTool(t.stateDir, `set_${k}`, { value: v });
      return {
        ok: r.ok ?? true,
        text: `turn ${t.turn}`,
        ...(r.error ? { error: r.error } : {}),
        usage: { provider: "github-copilot", model: "m-1", inputTokens: 10, outputTokens: 2 },
      };
    },
  };
  let n = 0;
  const client = localAgentRunClient({
    agents: [agent],
    harness,
    runner: {
      name: "test",
      async stage({ dir }) {
        return {
          cwd: dir,
          notes: "- The repository is in `./repo`.",
          permissions: { write: false, shell: false },
          cleanup: async () => {
            staged.push(dir);
          },
        };
      },
    },
    workRoot: join(root, "work"),
    runTools: (stateDir) => ({ command: "footing", args: ["__run-tools", stateDir] }),
    clock,
    log,
    newRunId: () => `run_${++n}`,
    newSessionId: () => `s-${n}`,
  });
  return { client, turns };
}

async function finished(client: LocalAgentRunClient, id: string): Promise<AgentRun> {
  for (;;) {
    const { run } = await client.get(id);
    if (isTerminal(run.status)) return run;
    await client.wait(60_000);
  }
}

describe("registry", () => {
  test("loads the persona with its schemas and preamble", () => {
    const [p] = agent.personas;
    expect(p?.id).toBe("echo");
    expect(p?.limits.hints).toBe(2);
    expect(p?.instructions).toContain("echo the input");
  });

  test("names the missing file", () => {
    expect(() => loadAgent({ "demo.yaml": FILES["demo.yaml"] }, "demo")).toThrow("demo/echo/input.schema.json");
  });
});

describe("run tools", () => {
  const state = join(root, "state-tools");
  writeRunState(state, JSON.parse(FILES["demo/echo/output.schema.json"]));

  test("a setter checks its value and reports what is missing", () => {
    expect(callRunTool(state, "set_count", { value: 0 }).ok).toBe(false);
    const r = callRunTool(state, "set_echo", { value: "hi" });
    expect(r.ok).toBe(true);
    expect(r.text).toContain("count");
    expect(callRunTool(state, "set_count", { value: 2 }).ok).toBe(true);
    expect(JSON.parse(readFileSync(join(state, "outputs.json"), "utf8")).outputs).toEqual({ echo: "hi", count: 2 });
  });

  test("MCP: initialize, tools/list, tools/call, unknown method, notification", () => {
    const init = handleMcpMessage(state, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    }) as { result: { protocolVersion: string } };
    expect(init.result.protocolVersion).toBe("2025-03-26");
    const list = handleMcpMessage(state, { jsonrpc: "2.0", id: 2, method: "tools/list" }) as {
      result: { tools: { name: string }[] };
    };
    expect(list.result.tools.map((t) => t.name)).toEqual(["set_echo", "set_count", "get_outputs"]);
    const call = handleMcpMessage(state, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "get_outputs", arguments: {} },
    }) as { result: { isError: boolean; content: { text: string }[] } };
    expect(call.result.isError).toBe(false);
    expect(call.result.content[0]?.text).toContain("hi");
    expect(handleMcpMessage(state, { jsonrpc: "2.0", id: 4, method: "resources/list" })).toMatchObject({
      error: { code: -32601 },
    });
    expect(handleMcpMessage(state, { jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();
  });

  test("serves newline-delimited JSON-RPC", async () => {
    const lines: string[] = [];
    async function* input() {
      yield '{"jsonrpc":"2.0","id":1,"method":"ping"}\n{"jsonrpc":"2.0","id":2,';
      yield '"method":"tools/list"}\n';
    }
    await serveRunTools(state, { input: input(), write: (l) => lines.push(l) });
    expect(lines.map((l) => JSON.parse(l).id)).toEqual([1, 2]);
  });
});

describe("copilot cli", () => {
  const turn = (write: boolean, shell: boolean): HarnessTurn => ({
    sessionId: "sid",
    turn: 0,
    prompt: "do it",
    cwd: root,
    stateDir: root,
    runTools: { command: "footing", args: [] },
    model: "gpt-x",
    permissions: { write, shell },
    timeoutMs: 1000,
    signal: new AbortController().signal,
  });

  test("a reader may not write or run any shell command; nobody may push, commit or call gh", () => {
    const args = copilotArgs(turn(false, false), { mcpConfig: "m.json", usage: "u.json" });
    expect(args.slice(0, 4)).toEqual(["-p", "do it", "--session-id", "sid"]);
    expect(args).toContain("--no-custom-instructions");
    expect(args).toContain("@m.json");
    expect(args).not.toContain("write");
    expect(args).not.toContain("shell");
    expect(args.join(" ")).toContain("--deny-tool shell(git push) --deny-tool shell(git commit) --deny-tool shell(gh)");
    expect(args.slice(-2)).toEqual(["--model", "gpt-x"]);
  });

  test("an author may write", () => {
    const args = copilotArgs(turn(true, false), { mcpConfig: "m.json", usage: "u.json" }).join(" ");
    expect(args).toContain("--allow-tool write");
    expect(args).not.toContain("--allow-tool shell");
  });

  test("no connector token reaches the CLI", () => {
    expect(copilotEnv({ GH_TOKEN: "x", GITHUB_TOKEN: "y", PATH: "p" })).toEqual({ PATH: "p" });
  });

  test("reads the events and the usage file", () => {
    const jsonl = [
      "not json",
      JSON.stringify({ type: "assistant.message", data: { content: "first", model: "gpt-x" } }),
      JSON.stringify({ type: "assistant.message", data: { content: "done" } }),
      JSON.stringify({ type: "result", exitCode: 0 }),
    ].join("\n");
    expect(readEvents(jsonl)).toEqual({ text: "done", model: "gpt-x", exitCode: 0 });
    expect(
      readUsage(
        JSON.stringify({
          totalPremiumRequestCost: 1,
          tokenDetails: { input: { tokenCount: 5 }, output: { tokenCount: 3 } },
        }),
        "gpt-x",
      ),
    ).toEqual({ provider: "github-copilot", model: "gpt-x", inputTokens: 5, outputTokens: 3, premiumRequests: 1 });
  });
});

describe("local runs", () => {
  test("one turn sets every output: succeeded, workspace cleaned up before the end", async () => {
    const staged: string[] = [];
    const { client, turns } = host(() => ({ set: { echo: "hello", count: 1 } }), staged);
    const { run } = await client.submit(
      {
        agent: "demo",
        persona: "echo",
        identity: { mode: "service" },
        input: { word: "hello" },
      },
      key(),
    );
    expect(run.status).toBe("queued");
    const end = await finished(client, run.id);
    expect(end.status).toBe("succeeded");
    expect(end.outputs).toEqual({ echo: "hello", count: 1 });
    expect(end.model).toBe("github-copilot/m-1");
    expect(end.result?.usage).toMatchObject({ provider: "github-copilot", inputTokens: 10, outputTokens: 2 });
    expect(staged).toHaveLength(1);
    expect(turns).toHaveLength(1);
    const prompt = turns[0]?.prompt ?? "";
    expect(prompt).toContain("You echo the input word.");
    expect(prompt).toContain("This run is local");
    expect(prompt).toContain("`./repo`");
    expect(prompt).toContain('"word": "hello"');
  });

  test("a missing output gets a hint in the same session", async () => {
    const { client, turns } = host((t) => (t.turn === 0 ? { set: { echo: "a" } } : { set: { count: 3 } }));
    const { run } = await client.submit(
      { agent: "demo", persona: "echo", identity: { mode: "service" }, input: { word: "a" } },
      key(),
    );
    const end = await finished(client, run.id);
    expect(end.status).toBe("succeeded");
    expect(turns.map((t) => t.sessionId)).toEqual(["s-1", "s-1"]);
    expect(turns[1]?.prompt).toContain("count");
  });

  test("outputs still missing after the hints: failed no_output, with the partial outputs", async () => {
    const { client, turns } = host(() => ({ set: { echo: "a" } }));
    const { run } = await client.submit(
      { agent: "demo", persona: "echo", identity: { mode: "service" }, input: { word: "a" } },
      key(),
    );
    const end = await finished(client, run.id);
    expect(end.status).toBe("failed");
    expect(end.error?.code).toBe("no_output");
    expect(end.outputs).toEqual({ echo: "a" });
    expect(end.missing).toEqual(["count"]);
    expect(turns).toHaveLength(3);
  });

  test("the harness fails: failed provider_error", async () => {
    const { client } = host(() => ({ ok: false, error: "not signed in" }));
    const { run } = await client.submit(
      { agent: "demo", persona: "echo", identity: { mode: "service" }, input: { word: "a" } },
      key(),
    );
    const end = await finished(client, run.id);
    expect(end.error).toMatchObject({ code: "provider_error", message: "not signed in" });
  });

  test("an input that breaks the schema is refused before any turn", async () => {
    const { client, turns } = host(() => ({}));
    const err = await client
      .submit({ agent: "demo", persona: "echo", identity: { mode: "service" }, input: { word: "" } }, key())
      .catch((e) => e);
    expect(err).toBeInstanceOf(AgentRunError);
    expect((err as AgentRunError).code).toBe("invalid_input");
    expect(turns).toHaveLength(0);
  });

  test("unknown agent", async () => {
    const { client } = host(() => ({}));
    const err = await client.submit({ agent: "nope", identity: { mode: "service" }, input: {} }, key()).catch((e) => e);
    expect((err as AgentRunError).code).toBe("unknown_agent");
  });

  test("the same idempotency key returns the same run; another body is a conflict", async () => {
    const { client } = host(() => ({ set: { echo: "a", count: 1 } }));
    const body = { agent: "demo", persona: "echo", identity: { mode: "service" as const }, input: { word: "a" } };
    const a = await client.submit(body, { idempotencyKey: "same" });
    const b = await client.submit(body, { idempotencyKey: "same" });
    expect(b.run.id).toBe(a.run.id);
    const err = await client.submit({ ...body, input: { word: "b" } }, { idempotencyKey: "same" }).catch((e) => e);
    expect((err as AgentRunError).code).toBe("idempotency_conflict");
    await finished(client, a.run.id);
  });
});
