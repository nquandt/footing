import { type JsonSchema, validateJson } from "@footing/agent-run-contract/json-schema";

// The output tools of a local run: the same as Agent Plane's (nquandt/agentplane `src/runs/tools.ts`, platform ADR 0013
// amendment 6). One setter per top-level field of the persona's output schema (`set_<field>`) and `get_outputs`. A
// setter checks the value against its part of the schema and answers with the problems or what is still missing.
// Setting a field again replaces it. The end of a turn is the check point (the host sends a hint, at most
// `limits.hints` times).

export const GET_OUTPUTS = "get_outputs";

export interface OutputField {
  name: string;
  schema: JsonSchema;
  required: boolean;
}

export function outputFields(output: JsonSchema): OutputField[] {
  const properties = (output.properties ?? {}) as Record<string, JsonSchema>;
  const required = new Set((output.required ?? []) as string[]);
  return Object.entries(properties).map(([name, schema]) => ({ name, schema, required: required.has(name) }));
}

/** The problems of each field, by name; `/` for rules of the whole object. */
export type Invalid = Record<string, string[]>;

/** What the output tools keep between calls (the run's state file). */
export interface OutputRecord {
  outputs: Record<string, unknown>;
  invalid: Invalid;
}

export interface OutputState extends OutputRecord {
  /** Required fields that are not set. */
  missing: string[];
  /** Every required field is set and the whole object is valid. */
  complete: boolean;
}

export const emptyOutputs = (): OutputRecord => ({ outputs: {}, invalid: {} });

export function outputState(output: JsonSchema, record: OutputRecord): OutputState {
  const set = record.outputs;
  const missing = outputFields(output)
    .filter((f) => f.required && !(f.name in set))
    .map((f) => f.name);
  const invalid: Invalid = { ...record.invalid };
  if (missing.length === 0) {
    const whole = validateJson(output, set);
    if (whole.length > 0) invalid["/"] = whole;
    else delete invalid["/"];
  } else delete invalid["/"];
  return { outputs: set, invalid, missing, complete: missing.length === 0 && Object.keys(invalid).length === 0 };
}

/** One line: what is still missing or wrong, or that the outputs are complete. */
export function stateLine(state: OutputState): string {
  const parts: string[] = [];
  if (state.missing.length > 0) parts.push(`still missing: ${state.missing.join(", ")}`);
  const wrong = Object.keys(state.invalid).filter((n) => n !== "/");
  if (wrong.length > 0) parts.push(`not valid: ${wrong.join(", ")}`);
  if (state.invalid["/"]) parts.push(`the whole output: ${state.invalid["/"].slice(0, 5).join("; ")}`);
  return parts.length > 0
    ? `${parts.join(". ")}.`
    : "Every output is set and valid: end your turn when the work is done.";
}

/** Set one field. Returns the next record and the answer text for the agent. */
export function setOutput(
  output: JsonSchema,
  record: OutputRecord,
  name: string,
  value: unknown,
): { ok: boolean; text: string; record: OutputRecord } {
  const field = outputFields(output).find((f) => f.name === name);
  if (!field) return { ok: false, text: `set failed: "${name}" is not an output of this run`, record };
  const problems = validateJson(field.schema, value, `/${name}`);
  const outputs = { ...record.outputs };
  const invalid = { ...record.invalid };
  if (problems.length > 0) invalid[name] = problems.slice(0, 20);
  else {
    outputs[name] = value;
    delete invalid[name];
  }
  const next = { outputs, invalid };
  if (problems.length > 0) {
    return {
      ok: false,
      text: `set failed: ${problems.slice(0, 20).join("; ")}. Fix the value and call set_${name} again.`,
      record: next,
    };
  }
  return { ok: true, text: `set ${name}. ${stateLine(outputState(output, next))}`, record: next };
}

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

/** The tools: the setters and `get_outputs`. */
export function outputTools(output: JsonSchema): ToolSpec[] {
  const tools: ToolSpec[] = outputFields(output).map((f) => ({
    name: `set_${f.name}`,
    description: [
      `Set the output "${f.name}" of this run${f.required ? " (required)" : " (optional)"}. Setting it again replaces it.`,
      typeof f.schema.description === "string" ? f.schema.description : "",
    ]
      .filter(Boolean)
      .join(" "),
    inputSchema: { type: "object", properties: { value: f.schema }, required: ["value"], additionalProperties: false },
  }));
  tools.push({
    name: GET_OUTPUTS,
    description:
      "Read the outputs of this run that are set, the required outputs still missing, and the last problems of each.",
    inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
  });
  return tools;
}

/** Calls one tool on a record: the same answer as Agent Plane's run tools. */
export function callOutputTool(
  output: JsonSchema,
  record: OutputRecord,
  tool: string,
  args: unknown,
): { ok: boolean; text: string; record: OutputRecord } {
  if (tool === GET_OUTPUTS) {
    const state = outputState(output, record);
    return {
      ok: true,
      text: JSON.stringify({ outputs: state.outputs, missing: state.missing, invalid: state.invalid }),
      record,
    };
  }
  if (!tool.startsWith("set_")) return { ok: false, text: `no tool "${tool}"`, record };
  const value = args && typeof args === "object" ? (args as { value?: unknown }).value : undefined;
  if (value === undefined) return { ok: false, text: `set failed: give the output as "value"`, record };
  return setOutput(output, record, tool.slice(4), value);
}
