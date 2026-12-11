import type { JsonSchema } from "@footing/agent-run-contract";
import { type OutputState, outputFields } from "./outputs.ts";
import type { LocalAgent, LocalPersona } from "./registry.ts";

// What the session of a local run gets: the same parts as an Agent Plane run (nquandt/agentplane
// `src/runs/instructions.ts`: header, preamble, the output rule; the prompt is the input as JSON), and one more part,
// "This run is local", that says where the host put the workspace. The persona's preamble is not changed.

export function buildRunInstructions(
  agent: LocalAgent,
  persona: LocalPersona,
  workspaceNotes: string,
  opts: { shell: boolean; web: boolean },
): string {
  const header = [
    `You are the agent "${agent.displayName}" (${agent.id}) of Agent Plane, in a run of the persona "${persona.id}". ${persona.description}`,
    agent.description,
    "A run is one task with a typed input and a typed output. No person reads your messages while you work: do the task, then give the output.",
  ];
  if (!opts.shell) header.push("Do not use a shell or run commands in this run.");
  if (!opts.web) header.push("Do not search or fetch the web in this run.");
  const parts = [header.join("\n")];
  if (persona.instructions.trim()) parts.push(persona.instructions.trim());
  parts.push(localRule(workspaceNotes));
  parts.push(toolsRule(persona.outputSchema));
  return `${parts.join("\n\n")}\n`;
}

/** The host's part: the run is on the developer's computer and the host has staged the workspace. */
export function localRule(workspaceNotes: string): string {
  return [
    "## This run is local",
    "",
    "This run is on a developer's computer (Footing's local host), not in an Agent Plane sandbox. The host has",
    "prepared the workspace before the run: where the steps above say to clone a repository, use the copy named",
    "below instead, and do not clone or fetch anything. The URLs in the input name where each copy came from; they",
    "may be `file://` URLs. Stay inside the current directory.",
    "",
    workspaceNotes.trim(),
  ].join("\n");
}

export function toolsRule(output: JsonSchema): string {
  const fields = outputFields(output).map((f) => {
    const about = typeof f.schema.description === "string" ? `: ${f.schema.description}` : "";
    return `- \`set_${f.name}\` (${f.required ? "required" : "optional"})${about}`;
  });
  return [
    "## Output",
    "",
    "Give the output of this run with the output tools (MCP tools, called directly): one setter for each output, and",
    "`get_outputs` to read what is set. Each setter checks the value and answers with the problems or with what is",
    "still missing. Setting an output again replaces it. Think and work in free text as you like; only the setters",
    "count as the output. Set every required output before you end your turn.",
    "",
    ...fields,
    "",
    "The JSON Schema of the whole output:",
    "",
    JSON.stringify(output, null, 2),
  ].join("\n");
}

/** The prompt of a run: the input as JSON. */
export function runPrompt(input: unknown): string {
  return [
    "The input of this run (JSON, checked against the input schema):",
    "",
    JSON.stringify(input, null, 2),
    "",
    "Do the task now.",
  ].join("\n");
}

/** The hint when a turn ends with an output missing or not valid. */
export function hintPrompt(state: OutputState): string {
  const lines = ["The output of this run is not complete yet."];
  if (state.missing.length > 0) lines.push(`Still missing: ${state.missing.join(", ")}.`);
  for (const [name, problems] of Object.entries(state.invalid)) {
    lines.push(`${name === "/" ? "The whole output" : `"${name}"`}: ${problems.slice(0, 5).join("; ")}`);
  }
  lines.push("");
  lines.push(
    "Set the missing or wrong outputs with their set_<field> tools (get_outputs shows what is set), then end your turn.",
  );
  return lines.join("\n");
}
