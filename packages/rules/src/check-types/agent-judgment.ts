import { z } from "zod";
import type { CheckType } from "./types.ts";

// A model grades files against a rubric (ADR-0018, docs/specs/agent-tasks.md). The engine never calls the model:
// the assess process runs the judge before evaluation (see judgmentRequests) and passes what it recorded here.

const With = z
  .object({
    /** Path in the pack, e.g. `rubrics/agents-md.yaml`. */
    rubric: z.string().regex(/^rubrics\/[^/]+\.ya?ml$/),
    /** Name of a skill in the pack (`skills/<name>/SKILL.md`). */
    skill: z.string(),
    /** Patterns of the files to grade; also collected into `files.present` and `files.content_ref`. */
    files: z.array(z.string()).min(1),
    /** Facts the judge sees, by key; `tech.*` takes every key under `tech.`. */
    facts: z.array(z.string()).default([]),
    thresholds: z.object({ pass: z.number().min(0).max(1), warn: z.number().min(0).max(1) }),
  })
  .refine((w) => w.thresholds.warn <= w.thresholds.pass, {
    message: "thresholds.warn must not exceed thresholds.pass",
  });
export type AgentJudgmentWith = z.infer<typeof With>;

export interface CapturedFile {
  hash: string;
  size: number;
  text: string;
  truncated: boolean;
}

/** The captured files a check grades: its patterns' matches in `files.present` that were captured, path-sorted. */
export function judgedFiles(
  w: Pick<AgentJudgmentWith, "files">,
  present: Record<string, string[]>,
  captured: Record<string, CapturedFile>,
): Array<{ path: string } & CapturedFile> {
  const paths = [...new Set(w.files.flatMap((p) => present[p] ?? []))].filter((p) => p in captured).sort();
  return paths.map((path) => ({ path, ...(captured[path] as CapturedFile) }));
}

/** `sha256:<hex>` → `<hex>` (a judgment records bare hex hashes). */
export const bareHash = (h: string) => h.replace(/^sha256:/, "");

export const agentJudgmentCheck: CheckType<AgentJudgmentWith> = {
  type: "agent-judgment",
  withSchema: With as unknown as z.ZodType<AgentJudgmentWith>,
  requiredFacts: () => ["files.present", "files.content_ref"],
  pathPatterns: (w) => w.files,
  capturePatterns: (w) => w.files,
  packReferences: (w) => [
    { kind: "rubric", id: w.rubric },
    { kind: "skill", id: w.skill },
  ],
  evaluate(w, { facts, judgment }) {
    const present = (facts.get("files.present")?.value ?? {}) as Record<string, string[]>;
    const captured = (facts.get("files.content_ref")?.value ?? {}) as Record<string, CapturedFile>;
    const files = judgedFiles(w, present, captured);
    if (files.length === 0) return { status: "not_applicable", reason: "no_files_to_judge", evidence: {} };
    // `judgePending` marks the checks judgmentRequests picks up (the reason may be rendered by `explain`).
    if (!judgment) return { status: "unknown", reason: "judge_not_run", evidence: { judgePending: true } };
    if (judgment.status === "unknown") {
      return {
        status: "unknown",
        reason: judgment.reason,
        evidence: judgment.detail ? { detail: judgment.detail } : {},
      };
    }
    const j = judgment.judgment;
    const stale = files.filter((f) => j.files[f.path] !== bareHash(f.hash)).map((f) => f.path);
    if (stale.length > 0 || Object.keys(j.files).length !== files.length) {
      return { status: "unknown", reason: "judgment_stale", evidence: { files: stale } };
    }
    const status = j.score >= w.thresholds.pass ? "pass" : j.score >= w.thresholds.warn ? "warn" : "fail";
    return {
      status,
      reason: `judged_${status}`,
      evidence: {
        score: Math.round(j.score * 1000) / 1000,
        criteria: j.criteria.map((c) => ({ id: c.id, score: c.score, rationale: c.rationale, quotes: c.quotes })),
        summary: j.summary,
        suggestions: j.suggestions,
        rubric: j.rubric,
        skill: j.skill,
        model: `${j.model.provider}/${j.model.name}`,
        files: files.map((f) => f.path),
        truncated: files.filter((f) => f.truncated).map((f) => f.path),
        judgedAt: j.judgedAt,
        cached: judgment.cached ?? false,
      },
    };
  },
};
