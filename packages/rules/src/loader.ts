import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { Rubric } from "@footing/domain";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { checkTypes } from "./check-types/index.ts";
import { resolveWith } from "./params.ts";
import {
  CheckDefinition,
  PackManifest,
  type PackRubric,
  type PackSkill,
  type RulePack,
  SKILL_MAX_BYTES,
  SkillFrontmatter,
  type Topic,
  TopicFrontmatter,
} from "./schema.ts";
import { satisfies } from "./semver.ts";
import { templateVars } from "./template.ts";

export const ENGINE_VERSION = "0.3.0";

export class RulePackError extends Error {
  constructor(readonly problems: string[]) {
    super(`invalid rule pack:\n  - ${problems.join("\n  - ")}`);
    this.name = "RulePackError";
  }
}

/** Canonical digest: sha256 over sorted `path\0content\0` pairs. */
export function packDigest(files: Record<string, string>): string {
  const h = createHash("sha256");
  for (const path of Object.keys(files).sort()) h.update(`${path}\0${files[path]}\0`);
  return `sha256:${h.digest("hex")}`;
}

function frontmatter(path: string, text: string): { front: unknown; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) throw new Error(`${path}: missing frontmatter`);
  return { front: parseYaml(m[1] as string), body: (m[2] as string).trim() };
}

function parseTopic(path: string, text: string): Topic {
  const { front, body } = frontmatter(path, text);
  return { ...TopicFrontmatter.parse(front), body, path };
}

const zodMessage = (e: unknown) =>
  e instanceof z.ZodError ? e.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ") : String(e);

/**
 * Parses and lints a pack from its files (`pack.yaml`, `checks/*.yaml`, `topics/*.md`). Pure: callers
 * read the files. Throws RulePackError with every problem found (schema, references, check types,
 * template vars, engine range).
 */
export function parseRulePack(files: Record<string, string>): RulePack {
  const problems: string[] = [];
  const manifestText = files["pack.yaml"];
  if (manifestText === undefined) throw new RulePackError(["pack.yaml is missing"]);
  let manifest: PackManifest;
  try {
    manifest = PackManifest.parse(parseYaml(manifestText));
  } catch (e) {
    throw new RulePackError([`pack.yaml: ${zodMessage(e)}`]);
  }
  if (!satisfies(ENGINE_VERSION, manifest.engine)) {
    problems.push(`pack needs engine ${manifest.engine}; this engine is ${ENGINE_VERSION}`);
  }

  const topics: Record<string, Topic> = {};
  for (const [path, text] of Object.entries(files)) {
    if (!path.startsWith("topics/") || !path.endsWith(".md")) continue;
    try {
      const t = parseTopic(path, text);
      if (topics[t.id]) problems.push(`${path}: duplicate topic id ${t.id}`);
      topics[t.id] = t;
    } catch (e) {
      problems.push(`${path}: ${zodMessage(e)}`);
    }
  }

  const rubrics: Record<string, PackRubric> = {};
  const skills: Record<string, PackSkill> = {};
  for (const [path, text] of Object.entries(files)) {
    if (path.startsWith("rubrics/") && /\.ya?ml$/.test(path)) {
      const r = Rubric.safeParse(parseYaml(text));
      if (r.success) rubrics[path] = { rubric: r.data, text, path };
      else problems.push(`${path}: ${zodMessage(r.error)}`);
    }
    const skillDir = /^skills\/([^/]+)\/SKILL\.md$/.exec(path)?.[1];
    if (skillDir) {
      try {
        const front = SkillFrontmatter.parse(frontmatter(path, text).front);
        if (front.name !== skillDir) problems.push(`${path}: name ${front.name} differs from its directory`);
        const bytes = new TextEncoder().encode(text).length;
        if (bytes > SKILL_MAX_BYTES) problems.push(`${path}: ${bytes} bytes; a skill is at most ${SKILL_MAX_BYTES}`);
        skills[front.name] = { ...front, content: text, path };
      } catch (e) {
        problems.push(`${path}: ${zodMessage(e)}`);
      }
    }
  }

  const checks: CheckDefinition[] = [];
  for (const [path, text] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
    if (!path.startsWith("checks/") || !/\.ya?ml$/.test(path)) continue;
    const raw = parseYaml(text);
    if (!Array.isArray(raw)) {
      problems.push(`${path}: expected a list of checks`);
      continue;
    }
    raw.forEach((item, i) => {
      const r = CheckDefinition.safeParse(item);
      if (!r.success) problems.push(`${path}[${i}]: ${zodMessage(r.error)}`);
      else checks.push(r.data);
    });
  }

  const ids = new Set<string>();
  const categories = new Map(manifest.categories.map((c) => [c.id, c]));
  const levelIds = new Set(manifest.levels.map((l) => l.id));
  for (const c of checks) {
    const where = `check ${c.id}`;
    if (ids.has(c.id)) problems.push(`${where}: duplicate id`);
    ids.add(c.id);
    const cat = categories.get(c.category);
    if (!cat) problems.push(`${where}: unknown category ${c.category}`);
    else if (cat.levelled && c.level === undefined && c.required)
      problems.push(`${where}: required check in levelled category needs a level`);
    else if (!cat.levelled && c.level !== undefined)
      problems.push(`${where}: level set in non-levelled category ${c.category}`);
    if (c.level !== undefined && !levelIds.has(c.level)) problems.push(`${where}: unknown level ${c.level}`);
    if (c.topic && !topics[c.topic]) problems.push(`${where}: unknown topic ${c.topic}`);
    const type = checkTypes[c.type];
    if (!type) {
      problems.push(`${where}: check type "${c.type}" is not supported by engine ${ENGINE_VERSION}`);
      continue;
    }
    // Validate `with` using parameter defaults.
    const resolved = resolveWith(c.with, manifest, null);
    if (!resolved.ok) problems.push(`${where}: ${resolved.problem}`);
    else if (resolved.value !== null) {
      const r = type.withSchema.safeParse(resolved.value);
      if (!r.success) problems.push(`${where}: with: ${zodMessage(r.error)}`);
      else {
        for (const ref of type.packReferences?.(r.data) ?? []) {
          if (ref.kind === "rubric" && !rubrics[ref.id]) problems.push(`${where}: unknown rubric ${ref.id}`);
          if (ref.kind === "skill" && !skills[ref.id]) problems.push(`${where}: unknown skill ${ref.id}`);
        }
      }
    }
    for (const t of Object.values(c.explain ?? {})) {
      for (const v of templateVars(t)) {
        if (!/^[A-Za-z_][\w]*(\[\d+\]|\.[A-Za-z_]\w*)*$/.test(v)) problems.push(`${where}: bad template var {{${v}}}`);
      }
    }
  }
  for (const c of checks) {
    for (const d of c.dependsOn) if (!ids.has(d)) problems.push(`check ${c.id}: dependsOn unknown check ${d}`);
  }
  try {
    topoSort(checks);
  } catch (e) {
    problems.push(String(e instanceof Error ? e.message : e));
  }

  if (problems.length > 0) throw new RulePackError(problems);
  return { manifest, checks, topics, rubrics, skills, digest: packDigest(files) };
}

/** Checks ordered so dependencies come first. */
export function topoSort(checks: CheckDefinition[]): CheckDefinition[] {
  const byId = new Map(checks.map((c) => [c.id, c]));
  const out: CheckDefinition[] = [];
  const state = new Map<string, number>();
  const visit = (c: CheckDefinition) => {
    if (state.get(c.id) === 2) return;
    if (state.get(c.id) === 1) throw new Error(`dependsOn cycle at ${c.id}`);
    state.set(c.id, 1);
    for (const d of c.dependsOn) {
      const dep = byId.get(d);
      if (dep) visit(dep);
    }
    state.set(c.id, 2);
    out.push(c);
  };
  for (const c of checks) visit(c);
  return out;
}

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p)));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

/** Reads a pack directory (e.g. `rulepacks/footing-core`) and parses it. */
export async function loadRulePackDir(dir: string): Promise<RulePack> {
  const files: Record<string, string> = {};
  for (const p of await walk(dir)) {
    const rel = relative(dir, p).split(sep).join("/");
    if (/\.(ya?ml|md)$/.test(rel)) files[rel] = await readFile(p, "utf8");
  }
  return parseRulePack(files);
}
