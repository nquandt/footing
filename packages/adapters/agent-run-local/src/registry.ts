import { checkInputSchema, checkOutputSchema, type JsonSchema } from "@footing/agent-run-contract";
import { parse } from "yaml";
import { z } from "zod";

// Agent definitions in the layout of the platform's `agents` repository (nquandt/agents): `<id>.yaml`, and the files
// it names under `<id>/`. The local host reads the same definition Agent Plane reads, so a local run gets the same
// instructions and schemas as a cloud run. The CLI embeds Footing's copy (docs/agents) and can read a checkout of
// the agents repository instead (`--agents <dir>`).

/** Registry files by path, relative to the registry root (`footing.yaml`, `footing/reader/preamble.md`, ...). */
export type RegistryFiles = Record<string, string>;

const PersonaFile = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
  description: z.string().default(""),
  input: z.string(),
  output: z.string(),
  instructions: z.string().optional(),
  limits: z
    .object({
      timeoutSeconds: z.int().min(1).default(900),
      maxTurns: z.int().min(1).optional(),
      hints: z.int().min(0).max(10).default(3),
    })
    .prefault({}),
  tools: z.object({ shell: z.boolean().default(true), web: z.boolean().default(true) }).prefault({}),
  capabilities: z.object({ git: z.string().default("read"), pullRequest: z.string().default("none") }).prefault({}),
});

const AgentFile = z.object({
  id: z.string(),
  displayName: z.string().default(""),
  description: z.string().default(""),
  runPersonas: z.array(PersonaFile).default([]),
});

export interface LocalPersona {
  id: string;
  description: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  /** The persona's reviewed instructions (its preamble). */
  instructions: string;
  limits: { timeoutSeconds: number; maxTurns?: number; hints: number };
  tools: { shell: boolean; web: boolean };
  capabilities: { git: string; pullRequest: string };
}

export interface LocalAgent {
  id: string;
  displayName: string;
  description: string;
  personas: LocalPersona[];
}

function file(files: RegistryFiles, path: string, what: string): string {
  const text = files[path];
  if (text === undefined) throw new Error(`agent registry: ${what} ${path} is missing`);
  return text;
}

function schema(files: RegistryFiles, path: string, what: string): JsonSchema {
  try {
    return JSON.parse(file(files, path, what)) as JsonSchema;
  } catch (err) {
    throw new Error(`agent registry: ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Reads agent `id` from registry files; throws with the file and the problem. */
export function loadAgent(files: RegistryFiles, id: string): LocalAgent {
  const def = AgentFile.parse(parse(file(files, `${id}.yaml`, "agent definition")));
  if (def.id !== id) throw new Error(`agent registry: ${id}.yaml has id "${def.id}"`);
  const personas = def.runPersonas.map((p): LocalPersona => {
    const at = (rel: string) => `${id}/${rel}`;
    const inputSchema = schema(files, at(p.input), "input schema");
    const outputSchema = schema(files, at(p.output), "output schema");
    const problems = [...checkInputSchema(inputSchema), ...checkOutputSchema(outputSchema)];
    if (problems.length > 0) throw new Error(`agent registry: ${id}/${p.id}: ${problems.join("; ")}`);
    return {
      id: p.id,
      description: p.description,
      inputSchema,
      outputSchema,
      instructions: p.instructions ? file(files, at(p.instructions), "instructions") : "",
      limits: p.limits,
      tools: p.tools,
      capabilities: p.capabilities,
    };
  });
  return {
    id: def.id,
    displayName: def.displayName || def.id,
    description: def.description,
    personas,
  };
}
