import { z } from "zod";

// Rubrics and judgments (docs/specs/rule-packs.md#rubrics, docs/specs/agent-tasks.md#judge-footing-judge). A rubric is
// pack data; a judgment is what the judge made of one repo's files against it. The overall score is always
// recomputed from the rubric's weights, never taken from the model.

export const RubricCriterion = z.object({
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  weight: z.number().positive(),
  question: z.string().min(1),
  guidance: z.string().optional(),
});
export type RubricCriterion = z.infer<typeof RubricCriterion>;

export const Rubric = z
  .object({
    id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/),
    criteria: z.array(RubricCriterion).min(1),
    /** Per criterion; normalized to 0–1 and weighted. */
    scale: z.object({ min: z.number().int(), max: z.number().int() }).default({ min: 0, max: 4 }),
  })
  .superRefine((r, ctx) => {
    if (r.scale.max <= r.scale.min) ctx.addIssue({ code: "custom", message: "scale.max must be above scale.min" });
    const seen = new Set<string>();
    for (const c of r.criteria) {
      if (seen.has(c.id)) ctx.addIssue({ code: "custom", message: `duplicate criterion ${c.id}` });
      seen.add(c.id);
    }
  });
export type Rubric = z.infer<typeof Rubric>;

export const CriterionJudgment = z.object({
  id: z.string(),
  /** On the rubric's scale. */
  score: z.number(),
  /** `score` normalized to 0–1. */
  normalized: z.number().min(0).max(1),
  weight: z.number(),
  rationale: z.string(),
  quotes: z.array(z.string()),
});
export type CriterionJudgment = z.infer<typeof CriterionJudgment>;

export const Judgment = z.object({
  /** 0–1, from the weights. */
  score: z.number().min(0).max(1),
  criteria: z.array(CriterionJudgment),
  summary: z.string(),
  suggestions: z.array(z.string()),
  /** `<rubric id>@<version>`. */
  rubric: z.string(),
  /** `<skill name>@<version>`. */
  skill: z.string(),
  /** The model the run reported; `agent/<agent>/<persona>` when the run reports none. */
  model: z.object({ provider: z.string(), name: z.string() }),
  /** The Agent Plane run that graded it (absent in judgments made before runs). */
  run: z.object({ id: z.string(), agent: z.string(), persona: z.string() }).optional(),
  /** sha256 of each graded file, by path. */
  files: z.record(z.string(), z.string()),
  judgedAt: z.iso.datetime({ offset: true }),
});
export type Judgment = z.infer<typeof Judgment>;

/** The weighted score, 0–1, of per-criterion scores on the rubric's scale. */
export function weightedScore(rubric: Rubric, scores: ReadonlyMap<string, number>): number {
  const span = rubric.scale.max - rubric.scale.min;
  let total = 0;
  let weights = 0;
  for (const c of rubric.criteria) {
    const s = scores.get(c.id);
    if (s === undefined) continue;
    total += c.weight * ((s - rubric.scale.min) / span);
    weights += c.weight;
  }
  return weights > 0 ? total / weights : 0;
}
