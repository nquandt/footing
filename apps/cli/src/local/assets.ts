import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { type LocalAgent, loadAgent, type RegistryFiles } from "@footing/agent-run-local";
import { parseRulePack, type RulePack } from "@footing/rules";
import { AGENT_FILES, RULE_PACK_FILES } from "./assets.generated.ts";

// What the CLI carries with it (embedded at build time, so a compiled binary reads no repository file): the agent
// definitions and the bundled rule packs. `--agents <dir>` reads a checkout of the agents repository instead
// (its `agents/` folder); the config's `rulepacks.paths` read packs from disk instead.

function walk(dir: string): string[] {
  return readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const p = join(dir, name);
      return statSync(p).isDirectory() ? walk(p) : [p];
    });
}

/** Text files under `dir` by relative path (`/` separators). */
export function readTree(dir: string, filter: (rel: string) => boolean = () => true): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of walk(dir)) {
    const rel = relative(dir, p).split(sep).join("/");
    if (filter(rel)) out[rel] = readFileSync(p, "utf8").replaceAll("\r\n", "\n");
  }
  return out;
}

/** The agent registry: the embedded copy, or a directory in the agents repository's layout. */
export function registryFiles(dir?: string): RegistryFiles {
  if (!dir) return AGENT_FILES;
  if (!existsSync(dir)) throw new Error(`--agents ${dir}: no such directory`);
  // The agents repository root has the registry in agents/.
  const root =
    existsSync(join(dir, "agents")) && statSync(join(dir, "agents")).isDirectory() ? join(dir, "agents") : dir;
  return readTree(root, (rel) => /\.(ya?ml|md|json)$/.test(rel));
}

export function loadLocalAgent(id: string, dir?: string): LocalAgent {
  return loadAgent(registryFiles(dir), id);
}

/** A rule pack with its files (the agent reads the files; Footing loads the pack from the same files). */
export interface PackSource {
  pack: RulePack;
  files: Record<string, string>;
}

const PACK_FILE = (rel: string) => /\.(ya?ml|md)$/.test(rel);

export function packFromDir(dir: string): PackSource {
  const files = readTree(dir, PACK_FILE);
  return { pack: parseRulePack(files), files };
}

/** The bundled packs, from the embedded files. */
export function bundledPacks(): PackSource[] {
  return Object.values(RULE_PACK_FILES).map((files) => ({ pack: parseRulePack(files), files }));
}

/** Writes a pack's files to `<dir>/rulepacks/<id>/` (the layout the personas read). Returns that folder. */
export function stagePack(source: PackSource, dir: string): string {
  const root = join(dir, "rulepacks", source.pack.manifest.metadata.id);
  for (const [rel, text] of Object.entries(source.files)) {
    const p = join(root, ...rel.split("/"));
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  }
  return root;
}
