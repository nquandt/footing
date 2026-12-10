import { createHash } from "node:crypto";
import type { AgentRunRequest } from "@footing/agent-run-contract";
import { type Judgment, type Rubric, weightedScore } from "@footing/domain";
import { z } from "zod";

// The judge task `footing-judge` (docs/specs/agent-tasks.md#judge-footing-judge): Footing's definition of a
// grading. It is an Agent Plane run of the agent `footing` with the run persona `reader` (platform ADR 0013 R-8).
// Footing sends only the typed input `{ rulePackId, rulePackRepo, rulePackRef, repoUrl, branch, ref }`. The persona
// holds the instructions; the agent clones the rule pack from `rulePackRepo` at the tag `rulePackRef` (both from
// Footing's config, agent.judge.rulePacks) and the repository at `ref` in its sandbox, grades every `agent-judgment`
// check of the pack with the pack's grader skills and rubrics, and sets its outputs with `set_<field>` tools. Footing
// sends no prompt, no rubric, no skill and no file contents. This module builds the request, checks the outputs and
// recomputes the scores. Footing makes no direct model call. The persona files: docs/agents/footing/.

export const JUDGE_TASK = "footing-judge";

/** The agent and persona the judge runs as; part of the cache key, known before the run. */
export interface JudgeRunner {
  agent: string;
  persona: string;
}

export const DEFAULT_JUDGE_RUNNER: JudgeRunner = { agent: "footing", persona: "reader" };

/** The pack's grader skill of a check: the agent reads it from the pack; Footing records its name and version. */
export interface JudgeSkill {
  name: string;
  version: string;
}

/** A graded file as Footing collected it at the commit: its path and hash, never its content. */
export interface JudgedFile {
  /** Repo-relative path. */
  path: string;
  /** sha256 hex of the content at the commit. */
  sha256: string;
}

/** One `agent-judgment` check of the pack, still to judge. */
export interface JudgeCheck {
  checkId: string;
  /** The pack's rubric: Footing checks the agent's scores against it and recomputes the score. */
  rubric: Rubric;
  skill: JudgeSkill;
  /** The files the check grades, from the facts of the assessed commit (for the cache and the stale check). */
  files: JudgedFile[];
}

export interface JudgeInput {
  pack: { id: string; version: string };
  /** The repository and the exact commit Footing assessed: a judgment is reproducible from these. */
  repo: { url: string; branch?: string | null; ref: string | null };
  checks: JudgeCheck[];
  context?: { repoId?: string; assessmentId?: string; correlationId?: string };
}

/** The run's typed input (the `reader` persona's input schema, docs/agents/footing/reader/input.schema.json). */
export interface JudgeRunInput {
  /** `<pack id>@<version>`. */
  rulePackId: string;
  /** The https URL of the repository that holds `rulepacks/<id>/` (agent.judge.rulePacks.repo). */
  rulePackRepo?: string;
  /** The tag of the pack version in `rulePackRepo` (agent.judge.rulePacks.tag, filled in). */
  rulePackRef?: string;
  repoUrl: string;
  branch?: string;
  /** The commit to grade. */
  ref: string;
}

export const sha256Hex = (text: string) => createHash("sha256").update(text).digest("hex");

/** The definition a run carries out: `footing-judge@<skill version>[+<skill version>…]`. */
export function judgeDefinition(checks: Pick<JudgeCheck, "skill">[]): string {
  const versions = [...new Set(checks.map((c) => c.skill.version))].sort();
  return `${JUDGE_TASK}@${versions.join("+")}`;
}

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.keys(v as object)
        .sort()
        .map((k) => [k, canonical((v as Record<string, unknown>)[k])]),
    );
  }
  return v;
}

const digest = (material: unknown) => `sha256:${sha256Hex(JSON.stringify(canonical(material)))}`;

function keyBase(input: JudgeInput, check: JudgeCheck, runner: JudgeRunner) {
  return {
    task: JUDGE_TASK,
    agent: `${runner.agent}/${runner.persona}`,
    pack: `${input.pack.id}@${input.pack.version}`,
    check: check.checkId,
    rubric: `${check.rubric.id}@${check.rubric.version}`,
    skill: `${check.skill.name}@${check.skill.version}`,
    repo: input.repo.url,
  };
}

/**
 * The judgment cache key of a check at a commit: task, agent/persona, pack@version, check, rubric@version,
 * skill@version, repo and commit. No file hashes: the agent reads the files at the commit.
 */
export function judgmentKey(input: JudgeInput, check: JudgeCheck, runner: JudgeRunner): string {
  return digest({ ...keyBase(input, check, runner), commit: input.repo.ref });
}

/**
 * The same, with the graded files' hashes in place of the commit: a new commit whose graded files are unchanged (the
 * facts carry each file's hash, so this costs nothing) reuses the judgment of the earlier commit instead of a run.
 */
export function judgmentContentKey(input: JudgeInput, check: JudgeCheck, runner: JudgeRunner): string {
  const files = [...check.files].sort((a, b) => a.path.localeCompare(b.path)).map((f) => [f.path, f.sha256]);
  return digest({ ...keyBase(input, check, runner), files });
}

/** Where the agent reads a rule pack (agent.judge.rulePacks): the repository and the tag scheme. */
export interface RulePackSource {
  /** The https URL of the repository that holds `rulepacks/<id>/`. */
  repo: string;
  /** The tag of a pack version, with `{id}` and `{version}`; default `rulepacks/{id}/v{version}`. */
  tag?: string;
}

export const DEFAULT_RULE_PACK_TAG = "rulepacks/{id}/v{version}";

/** The tag the agent reads a pack version at: `rulepacks/<id>/v<version>` by default. */
export const rulePackTag = (pack: { id: string; version: string }, tag: string = DEFAULT_RULE_PACK_TAG) =>
  tag.replaceAll("{id}", pack.id).replaceAll("{version}", pack.version);

/** The reader persona's input schema (docs/agents/footing/reader/input.schema.json; a test keeps them equal). */
export const READER_INPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["rulePackId", "repoUrl", "ref"],
  properties: {
    rulePackId: {
      type: "string",
      minLength: 3,
      maxLength: 100,
      description: "<pack id>@<version>: pack.yaml's metadata.id and metadata.version.",
    },
    rulePackRepo: {
      type: "string",
      minLength: 8,
      maxLength: 300,
      description: "The https URL of the repository that holds the rule pack in rulepacks/<pack id>/.",
    },
    rulePackRef: {
      type: "string",
      minLength: 1,
      maxLength: 200,
      description: "The tag of rulePackRepo to read the pack at. Absent: rulepacks/<pack id>/v<version>.",
    },
    repoUrl: { type: "string", minLength: 8, maxLength: 300, description: "The https URL of the repository to grade." },
    branch: { type: "string", maxLength: 200, description: "The branch the commit is on (for the record)." },
    ref: { type: "string", minLength: 7, maxLength: 64, description: "The commit to grade." },
  },
} as const;

/**
 * The reader persona's output schema (docs/agents/footing/reader/output.schema.json), in the portable subset of
 * platform ADR 0013 R-13: an object root, `additionalProperties: false`, no `$ref`, no `oneOf`. Each field is one
 * output tool (`set_commit`, `set_rulePack`, `set_results`, `set_summary`). The rubric's criteria and scale are not
 * in the schema (one persona grades every pack): Footing checks them per check.
 */
export const READER_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["commit", "rulePack", "results"],
  properties: {
    commit: { type: "string", minLength: 7, maxLength: 64, description: "The full commit SHA that was graded." },
    rulePack: {
      type: "object",
      additionalProperties: false,
      required: ["id", "version"],
      description: "The rule pack that was read: pack.yaml's metadata.id and metadata.version.",
      properties: {
        id: { type: "string", minLength: 1, maxLength: 64 },
        version: { type: "string", minLength: 1, maxLength: 64 },
        commit: { type: "string", maxLength: 64, description: "The commit of the pack's tag." },
      },
    },
    results: {
      type: "array",
      maxItems: 100,
      description: "One entry per agent-judgment check of the pack graded so far. Set it again after each check.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["checkId", "rubric", "criteria", "summary", "suggestions"],
        properties: {
          checkId: { type: "string", minLength: 1, maxLength: 128, description: "The check's id in the pack." },
          rubric: { type: "string", minLength: 3, maxLength: 128, description: "<rubric id>@<rubric version>." },
          criteria: {
            type: "array",
            maxItems: 50,
            description: "One entry per criterion of the rubric, each exactly once.",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["id", "score", "rationale", "quotes"],
              properties: {
                id: { type: "string", minLength: 1, maxLength: 128 },
                score: { type: "integer", description: "On the rubric's scale." },
                rationale: { type: "string", maxLength: 2000 },
                quotes: {
                  type: "array",
                  maxItems: 10,
                  description: "Lines of the graded files the score rests on.",
                  items: { type: "string", maxLength: 500 },
                },
              },
            },
          },
          summary: { type: "string", maxLength: 2000 },
          suggestions: { type: "array", maxItems: 10, items: { type: "string", maxLength: 1000 } },
        },
      },
    },
    summary: { type: "string", maxLength: 4000, description: "Optional: one paragraph over every check." },
  },
} as const;

export interface JudgeRunOptions extends JudgeRunner {
  /** `limits.timeoutSeconds` of the run (never more than the persona's). */
  timeoutSeconds?: number;
  /** `callback.url`: a Footing endpoint registered in Agent Plane (webhooks; polling stays the base). */
  callbackUrl?: string;
}

/**
 * The typed input of a judge run; null when the commit is unknown (nothing reproducible to grade). With a rule-pack
 * source, the input names the repository and the tag the agent reads the pack at.
 */
export function judgeRunInput(input: JudgeInput, rulePacks?: RulePackSource | null): JudgeRunInput | null {
  if (!input.repo.ref) return null;
  const out: JudgeRunInput = {
    rulePackId: `${input.pack.id}@${input.pack.version}`,
    ...(rulePacks ? { rulePackRepo: rulePacks.repo, rulePackRef: rulePackTag(input.pack, rulePacks.tag) } : {}),
    repoUrl: input.repo.url,
    ref: input.repo.ref,
  };
  if (input.repo.branch) out.branch = input.repo.branch;
  return out;
}

/**
 * The run request: agent `footing`, persona `reader`, the agent's own work (`identity: service`), the typed input
 * only, and metadata for the record (each key becomes the Sand label `agentplane.meta.<key>`).
 */
export function buildJudgeRequest(
  input: JudgeInput,
  runInput: JudgeRunInput,
  opts: JudgeRunOptions = DEFAULT_JUDGE_RUNNER,
): AgentRunRequest {
  const metadata: Record<string, string> = {
    purpose: "judge",
    definition: judgeDefinition(input.checks),
    pack: runInput.rulePackId,
  };
  if (input.context?.repoId) metadata["repo-id"] = input.context.repoId;
  if (input.context?.assessmentId) metadata["assessment-id"] = input.context.assessmentId;
  const req: AgentRunRequest = {
    agent: opts.agent,
    persona: opts.persona,
    identity: { mode: "service" },
    input: { ...runInput },
    metadata,
  };
  if (input.context?.correlationId) req.correlationId = input.context.correlationId;
  if (opts.timeoutSeconds) req.limits = { timeoutSeconds: opts.timeoutSeconds };
  if (opts.callbackUrl) req.callback = { url: opts.callbackUrl };
  return req;
}

/** A run's outputs as Footing reads them: the fields of the output schema, each checked again here (R-6). */
export interface ReaderOutputs {
  commit?: string;
  rulePack?: { id: string; version: string; commit?: string };
  /** The valid entries of `results`, by check id. */
  results: Map<string, unknown>;
}

const RulePackOut = z.object({ id: z.string(), version: z.string(), commit: z.string().optional() });

/**
 * Reads `run.outputs` in any state (partial outputs survive a failure). An output that fails its schema here counts
 * as not set. Returns the problems that make every result unusable: a commit or pack other than the one asked for.
 */
export function readOutputs(
  outputs: Record<string, unknown>,
  runInput: JudgeRunInput,
): { outputs: ReaderOutputs; problem: string | null } {
  const commit = typeof outputs.commit === "string" ? outputs.commit : undefined;
  const pack = RulePackOut.safeParse(outputs.rulePack);
  const results = new Map<string, unknown>();
  if (Array.isArray(outputs.results)) {
    for (const r of outputs.results) {
      const id = (r as { checkId?: unknown } | null)?.checkId;
      if (typeof id === "string" && !results.has(id)) results.set(id, r);
    }
  }
  const out: ReaderOutputs = { results };
  if (commit) out.commit = commit;
  if (pack.success) out.rulePack = pack.data;
  let problem: string | null = null;
  if (results.size > 0) {
    if (!commit) problem = "results without the commit that was graded";
    else if (!sameCommit(commit, runInput.ref)) problem = `graded commit ${commit}, asked for ${runInput.ref}`;
    else if (!pack.success) problem = "results without the rule pack that was read";
    else if (`${pack.data.id}@${pack.data.version}` !== runInput.rulePackId) {
      problem = `graded with ${pack.data.id}@${pack.data.version}, asked for ${runInput.rulePackId}`;
    }
  }
  return { outputs: out, problem };
}

/** A full SHA and an abbreviated one of the same commit match (at least 7 characters, case ignored). */
function sameCommit(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return Math.min(x.length, y.length) >= 7 && (x.startsWith(y) || y.startsWith(x));
}

const Answer = z.object({
  checkId: z.string().optional(),
  rubric: z.string().optional(),
  criteria: z.array(
    z.object({ id: z.string(), score: z.number(), rationale: z.string(), quotes: z.array(z.string()) }),
  ),
  summary: z.string(),
  suggestions: z.array(z.string()),
});

export type ParsedJudgment = { ok: true; judgment: Judgment } | { ok: false; reason: string };

/**
 * Checks one check's result: the schema, the rubric id@version, every criterion exactly once, scores on the scale.
 * The overall score is recomputed from the rubric's weights. Anything wrong → not ok (the check reads `unknown`,
 * `judge_invalid_output`).
 */
export function parseJudgment(
  check: JudgeCheck,
  output: unknown,
  meta: { model: { provider: string; name: string }; judgedAt: string; run?: Judgment["run"] },
): ParsedJudgment {
  const parsed = Answer.safeParse(output);
  if (!parsed.success) return { ok: false, reason: "output does not match the schema" };
  const { rubric } = check;
  const asked = `${rubric.id}@${rubric.version}`;
  if (parsed.data.rubric !== undefined && parsed.data.rubric !== asked) {
    return { ok: false, reason: `graded with rubric ${parsed.data.rubric}, the pack has ${asked}` };
  }
  const byId = new Map<string, (typeof parsed.data.criteria)[number]>();
  for (const c of parsed.data.criteria) {
    if (byId.has(c.id)) return { ok: false, reason: `criterion ${c.id} graded twice` };
    byId.set(c.id, c);
  }
  const known = new Set(rubric.criteria.map((c) => c.id));
  for (const id of byId.keys()) if (!known.has(id)) return { ok: false, reason: `unknown criterion ${id}` };
  const scores = new Map<string, number>();
  const criteria: Judgment["criteria"] = [];
  const span = rubric.scale.max - rubric.scale.min;
  for (const c of rubric.criteria) {
    const a = byId.get(c.id);
    if (!a) return { ok: false, reason: `criterion ${c.id} missing` };
    if (!Number.isInteger(a.score) || a.score < rubric.scale.min || a.score > rubric.scale.max)
      return {
        ok: false,
        reason: `criterion ${c.id}: score ${a.score} is not an integer in ${rubric.scale.min}–${rubric.scale.max}`,
      };
    scores.set(c.id, a.score);
    criteria.push({
      id: c.id,
      score: a.score,
      normalized: (a.score - rubric.scale.min) / span,
      weight: c.weight,
      rationale: a.rationale,
      quotes: a.quotes,
    });
  }
  return {
    ok: true,
    judgment: {
      score: weightedScore(rubric, scores),
      criteria,
      summary: parsed.data.summary,
      suggestions: parsed.data.suggestions,
      rubric: `${rubric.id}@${rubric.version}`,
      skill: `${check.skill.name}@${check.skill.version}`,
      model: meta.model,
      files: Object.fromEntries(check.files.map((f) => [f.path, f.sha256])),
      judgedAt: meta.judgedAt,
      ...(meta.run ? { run: meta.run } : {}),
    },
  };
}
