import type { CheckStatus, Fact, Judgment } from "@footing/domain";
import type { z } from "zod";

export interface Outcome {
  status: CheckStatus;
  /** Machine-readable reason code; the engine renders `explain` templates over the evidence. */
  reason: string;
  evidence: Record<string, unknown>;
}

/** A search the `files` analyzer runs: every line of the files matching `paths`, against `regex`. */
export interface ContentProbe {
  paths: string[];
  regex: string;
  /** "" or "i". */
  flags: string;
}

/**
 * What the judge made of an `agent-judgment` check for this snapshot, recorded before evaluation (the engine stays
 * pure: it never calls a model). The shape of the agent-tasks judge outcome.
 */
export type RecordedJudgment =
  | { status: "judged"; judgment: Judgment; cached?: boolean }
  | { status: "unknown"; reason: string; detail?: string };

export interface EvalContext {
  facts: ReadonlyMap<string, Fact>;
  now: Date;
  /** The recorded judgment of the check being evaluated (agent-judgment); none for inline checks. */
  judgment?: RecordedJudgment;
  /** Evaluates an inline child check (for `all` / `any`). */
  evaluateInline(type: string, withValue: unknown): Outcome;
}

/** Check types are code; checks are data (ADR-0006). New type = new file here + engine minor bump. */
export interface CheckType<W = unknown> {
  type: string;
  withSchema: z.ZodType<W>;
  /** Facts the check reads; the engine handles missing (`unknown`) and `unavailable` facts. */
  requiredFacts(w: W): string[];
  /** File patterns that must be in `files.present`. */
  pathPatterns?(w: W): string[];
  /** Line searches the `files` analyzer must run (`files.content_probes`). */
  contentProbes?(w: W): ContentProbe[];
  /** File patterns whose text the `files` analyzer captures (`files.content_ref`), for a judge to read. */
  capturePatterns?(w: W): string[];
  /** Pack files the check names (rubrics by path, skills by name); the loader checks they exist. */
  packReferences?(w: W): Array<{ kind: "rubric" | "skill"; id: string }>;
  evaluate(w: W, ctx: EvalContext): Outcome;
}
