import type { Rubric } from "@footing/domain";
import { z } from "zod";

// Rule pack format, docs/specs/rule-packs.md (apiVersion footing.dev/v1).

export const FactOp = z.enum(["equals", "notEquals", "in", "nonEmpty", "empty", "gte", "lte", "contains"]);
export type FactOp = z.infer<typeof FactOp>;

export const FactPredicate = z.object({ fact: z.string(), op: FactOp, value: z.unknown().optional() });
export type FactPredicate = z.infer<typeof FactPredicate>;

export const AppliesTo = z.union([FactPredicate, z.object({ archetypes: z.array(z.string()).min(1) })]);
export type AppliesTo = z.infer<typeof AppliesTo>;

export const Parameter = z.object({
  default: z.unknown(),
  /** null = not applicable for that archetype. */
  byArchetype: z.record(z.string(), z.unknown()).optional(),
});

export const PackManifest = z.object({
  apiVersion: z.literal("footing.dev/v1"),
  kind: z.literal("RulePack"),
  metadata: z.object({
    id: z.string().regex(/^[a-z][a-z0-9-]*$/),
    version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/),
    title: z.string(),
    owners: z.array(z.string()).default([]),
  }),
  engine: z.string(),
  levels: z
    .array(z.object({ id: z.number().int().min(1), name: z.string(), summary: z.string().optional() }))
    .default([]),
  categories: z.array(z.object({ id: z.string(), levelled: z.boolean() })).min(1),
  parameters: z.record(z.string(), Parameter).default({}),
  /** A rubric or model change is activated only when calibration agrees this well (F2.4, F2.5). */
  calibration: z.object({ minAgreement: z.number().min(0).max(1).default(0.85) }).default({ minAgreement: 0.85 }),
});
export type PackManifest = z.infer<typeof PackManifest>;

export const Severity = z.enum(["info", "low", "medium", "high"]);

export const CheckDefinition = z.object({
  id: z.string().regex(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/),
  title: z.string().optional(),
  /** What to do when it fails, as an imperative phrase ("Add an AGENTS.md"). Shown as the next step. */
  action: z.string().optional(),
  category: z.string(),
  level: z.number().int().min(1).optional(),
  required: z.boolean().default(false),
  topic: z.string().optional(),
  /** A warning opens the topic's opportunity too (assessment.md#suggestions); by default only a failure does. */
  suggestOnWarn: z.boolean().default(false),
  dependsOn: z.array(z.string()).default([]),
  appliesTo: AppliesTo.optional(),
  severity: Severity.default("medium"),
  onUnavailable: z.enum(["not_applicable", "unknown"]).default("not_applicable"),
  explain: z.record(z.string(), z.string()).optional(),
  type: z.string(),
  with: z.record(z.string(), z.unknown()).default({}),
  /** Commits this check reads, in days back from now. Collect fetches that much history (ADR-0019). */
  historyWindowDays: z.number().int().positive().optional(),
});
export type CheckDefinition = z.infer<typeof CheckDefinition>;

export const TopicFrontmatter = z.object({
  id: z.string(),
  title: z.string(),
  kind: z.enum(["local", "reference"]),
  skill: z.string().optional(),
  risk: z
    .object({
      adopt: z.object({ level: z.string(), text: z.string() }).optional(),
      notAdopt: z.object({ level: z.string(), text: z.string() }).optional(),
    })
    .optional(),
  blastRadius: z.string().optional(),
  links: z.array(z.object({ title: z.string(), url: z.string() })).default([]),
  effort: z.string().optional(),
  /**
   * How much of the change an agent can make (docs/specs/improve-flow.md#kinds-of-help):
   * draft: the whole change; draft-with-input: a draft after a few questions only the team can answer;
   * guided: a first step plus a checklist a person finishes; outside-repo: a setting or a process, no PR.
   */
  remedy: z.enum(["draft", "draft-with-input", "guided", "outside-repo"]).default("draft"),
  /**
   * The exact repository-relative files a proposal for this topic may create or replace (ADR-0022 amendment 1). A
   * proposal commits only these; a topic without the list has no proposal. No `.`, `..` or `.git` part, `/`
   * separators, no two entries that differ only in case.
   */
  proposalPaths: z
    .array(
      z
        .string()
        .max(300)
        .regex(/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/, "a repository-relative path with / separators")
        .refine(
          (p) => p.split("/").every((part) => ![".", "..", ".git"].includes(part.toLowerCase())),
          "no ., .. or .git part",
        ),
    )
    .min(1)
    .max(20)
    .refine((ps) => new Set(ps.map((p) => p.toLowerCase())).size === ps.length, "paths differ in more than case")
    .optional(),
});
export type Topic = z.infer<typeof TopicFrontmatter> & { body: string; path: string };

/** `skills/<name>/SKILL.md` frontmatter: the instructions a judge or an improve agent runs with. */
export const SkillFrontmatter = z.object({
  name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/),
  description: z.string().min(1),
});
export type PackSkill = z.infer<typeof SkillFrontmatter> & {
  /** The whole SKILL.md (frontmatter included), sent inline to the model. */
  content: string;
  path: string;
};

/** A rubric of the pack (`rubrics/*.yaml`) and its text as written (the judge reads the text). */
export interface PackRubric {
  rubric: Rubric;
  text: string;
  path: string;
}

/** SKILL.md files are sent with every judge call; kept small (agent-tasks.md). */
export const SKILL_MAX_BYTES = 32 * 1024;

export interface RulePack {
  manifest: PackManifest;
  checks: CheckDefinition[];
  topics: Record<string, Topic>;
  /** By path, e.g. `rubrics/agents-md.yaml`. */
  rubrics: Record<string, PackRubric>;
  /** By skill name. */
  skills: Record<string, PackSkill>;
  /** sha256 over the canonicalized file tree. */
  digest: string;
}
