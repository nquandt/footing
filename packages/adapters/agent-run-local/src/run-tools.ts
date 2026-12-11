import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonSchema } from "@footing/agent-run-contract";
import { callOutputTool, emptyOutputs, type OutputRecord, outputTools } from "./outputs.ts";

// The output tools of a local run as a small MCP server over stdio (newline-delimited JSON-RPC), the counterpart of
// Agent Plane's `/v1/run-tools/mcp`. The harness (Copilot CLI) starts it as a local MCP server: `footing __run-tools
// <run dir>`. It reads the persona's output schema from the run's state directory and keeps the outputs in
// `outputs.json` there, which the host reads at the end of each turn.

export const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const RUN_TOOLS_SERVER = "footing-run";

export const statePaths = (stateDir: string) => ({
  schema: join(stateDir, "output.schema.json"),
  outputs: join(stateDir, "outputs.json"),
});

export function writeRunState(stateDir: string, output: JsonSchema, record: OutputRecord = emptyOutputs()): void {
  mkdirSync(stateDir, { recursive: true });
  const p = statePaths(stateDir);
  writeFileSync(p.schema, JSON.stringify(output, null, 2));
  writeOutputs(stateDir, record);
}

export function readOutputs(stateDir: string): OutputRecord {
  try {
    const r = JSON.parse(readFileSync(statePaths(stateDir).outputs, "utf8")) as OutputRecord;
    return { outputs: r.outputs ?? {}, invalid: r.invalid ?? {} };
  } catch {
    return emptyOutputs();
  }
}

export function writeOutputs(stateDir: string, record: OutputRecord): void {
  const { outputs } = statePaths(stateDir);
  writeFileSync(`${outputs}.tmp`, JSON.stringify(record, null, 2));
  renameSync(`${outputs}.tmp`, outputs);
}

/** Calls one tool against the state directory (the server and in-process harnesses share it). */
export function callRunTool(stateDir: string, tool: string, args: unknown): { ok: boolean; text: string } {
  const output = JSON.parse(readFileSync(statePaths(stateDir).schema, "utf8")) as JsonSchema;
  const result = callOutputTool(output, readOutputs(stateDir), tool, args);
  if (result.record !== undefined) writeOutputs(stateDir, result.record);
  return { ok: result.ok, text: result.text };
}

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };

/** One JSON-RPC message in, the answer out (null for a notification). */
export function handleMcpMessage(stateDir: string, msg: Rpc): object | null {
  const id = msg.id;
  if (id === undefined || id === null) return null;
  const ok = (result: object) => ({ jsonrpc: "2.0", id, result });
  switch (msg.method) {
    case "initialize": {
      const asked = msg.params?.protocolVersion;
      const protocolVersion =
        typeof asked === "string" && (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(asked)
          ? asked
          : MCP_PROTOCOL_VERSIONS[0];
      return ok({
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: RUN_TOOLS_SERVER, version: "1" },
        instructions:
          "The output tools of this run: set each output with its set_<field> tool; get_outputs reads them.",
      });
    }
    case "ping":
      return ok({});
    case "tools/list": {
      const output = JSON.parse(readFileSync(statePaths(stateDir).schema, "utf8")) as JsonSchema;
      return ok({ tools: outputTools(output) });
    }
    case "tools/call": {
      const name = typeof msg.params?.name === "string" ? msg.params.name : "";
      const r = callRunTool(stateDir, name, msg.params?.arguments ?? {});
      return ok({ content: [{ type: "text", text: r.text }], isError: !r.ok });
    }
    default:
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${msg.method}` } };
  }
}

/** Serves the run tools on stdin/stdout until stdin ends. */
export async function serveRunTools(
  stateDir: string,
  io: { input: AsyncIterable<Uint8Array | string>; write: (line: string) => void } = {
    input: process.stdin,
    write: (line) => process.stdout.write(line),
  },
): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of io.input) {
    buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let answer: object | null;
      try {
        answer = handleMcpMessage(stateDir, JSON.parse(line) as Rpc);
      } catch (err) {
        answer = {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: err instanceof Error ? err.message : String(err) },
        };
      }
      if (answer) io.write(`${JSON.stringify(answer)}\n`);
    }
  }
}
