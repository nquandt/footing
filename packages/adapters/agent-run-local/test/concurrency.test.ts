import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentRun, isTerminal } from "@footing/agent-run-contract";
import { type AgentHarness, callRunTool, type HarnessTurn, loadAgent, localAgentRunClient } from "../src/index.ts";

// Bounded concurrency and cancel-all of the local host, with a harness whose turns wait on the test: no timers.

const root = mkdtempSync(join(tmpdir(), "footing-local-concurrency-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const agent = loadAgent(
  {
    "demo.yaml": `id: demo
displayName: Demo
description: A test agent.
runPersonas:
  - id: echo
    description: Echoes a word.
    input: echo/input.schema.json
    output: echo/output.schema.json
    instructions: echo/preamble.md
    limits: { timeoutSeconds: 600, hints: 0 }
`,
    "demo/echo/input.schema.json": JSON.stringify({ type: "object", properties: { word: { type: "string" } } }),
    "demo/echo/output.schema.json": JSON.stringify({
      type: "object",
      required: ["echo"],
      properties: { echo: { type: "string" } },
      additionalProperties: false,
    }),
    "demo/echo/preamble.md": "Echo.\n",
  },
  "demo",
);

function setup(turn: (t: HarnessTurn) => Promise<{ ok: boolean; error?: string }>) {
  const cleaned: string[] = [];
  const closed: string[] = [];
  const harness: AgentHarness = {
    name: "gated",
    turn: async (t) => ({ text: "", ...(await turn(t)) }),
    async close(sessionId) {
      closed.push(sessionId);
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
          notes: "",
          permissions: { write: false, shell: false },
          cleanup: async () => {
            // The harness released a session first (the docker container goes before its bind mounts).
            expect(closed.length).toBeGreaterThan(cleaned.length);
            cleaned.push(dir);
          },
        };
      },
    },
    workRoot: join(root, "work"),
    runTools: (stateDir) => ({ command: "footing", args: ["__run-tools", stateDir] }),
    clock: { now: () => new Date("2026-12-10T12:00:00.000Z") },
    log: { debug() {}, info() {}, warn() {}, error() {} },
    newRunId: () => `run_${++n}`,
    newSessionId: () => `s-${n}`,
    maxConcurrent: 3,
  });
  return { client, cleaned, closed };
}

const submit = (client: ReturnType<typeof setup>["client"], i: number) =>
  client.submit(
    { agent: "demo", persona: "echo", identity: { mode: "service" }, input: { word: `w${i}` } },
    { idempotencyKey: `k${i}` },
  );

async function settle(client: ReturnType<typeof setup>["client"]): Promise<AgentRun[]> {
  while (!client.runs().every((r) => isTerminal(r.status))) await client.wait(60_000);
  return client.runs();
}

test("at most 3 runs at once; the others wait in order and then run", async () => {
  let active = 0;
  let most = 0;
  const started: string[] = [];
  let open!: () => void;
  const gate = new Promise<void>((r) => {
    open = r;
  });
  let third!: () => void;
  const threeRunning = new Promise<void>((r) => {
    third = r;
  });
  const { client } = setup(async (t) => {
    active++;
    most = Math.max(most, active);
    started.push(t.sessionId);
    if (started.length === 3) third();
    await gate;
    callRunTool(t.stateDir, "set_echo", { value: "x" });
    active--;
    return { ok: true };
  });
  for (let i = 1; i <= 5; i++) await submit(client, i);
  await threeRunning;
  expect(started).toEqual(["s-1", "s-2", "s-3"]);
  expect(client.runs().filter((r) => r.status === "queued")).toHaveLength(2);
  open();
  const runs = await settle(client);
  expect(runs.map((r) => r.status)).toEqual(Array(5).fill("succeeded"));
  expect(most).toBe(3);
  expect(started).toHaveLength(5);
});

test("cancelAll stops the running and the queued runs; each session is closed, each workspace removed", async () => {
  let running = 0;
  let allStarted!: () => void;
  const started = new Promise<void>((r) => {
    allStarted = r;
  });
  const changes: string[][] = [];
  const { client, cleaned, closed } = setup(async (t) => {
    if (++running === 3) allStarted();
    if (!t.signal.aborted) await new Promise((r) => t.signal.addEventListener("abort", r, { once: true }));
    return { ok: false, error: "cancelled" };
  });
  const off = client.onChange((runs) => changes.push(runs.map((r) => r.status)));
  for (let i = 1; i <= 4; i++) await submit(client, i);
  await started;
  await client.cancelAll();
  off();
  const runs = client.runs();
  expect(runs.map((r) => r.status)).toEqual(Array(4).fill("cancelled"));
  expect(running).toBe(3); // the queued run never started
  expect(closed).toHaveLength(3);
  expect(cleaned).toHaveLength(3);
  expect(changes.at(-1)).toEqual(Array(4).fill("cancelled"));
});
