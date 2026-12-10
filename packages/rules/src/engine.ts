import {
  type AssessmentSummary,
  type CategoryLevel,
  type CheckStatus,
  CheckStatus as CheckStatusSchema,
  type Fact,
  type Rubric,
  statusAllowsLevel,
  statusUnconfirms,
} from "@footing/domain";
import {
  type AgentJudgmentWith,
  applyOp,
  bareHash,
  type CapturedFile,
  type ContentProbe,
  checkTypes,
  type EvalContext,
  judgedFiles,
  type Outcome,
  probeKey,
  type RecordedJudgment,
} from "./check-types/index.ts";
import { topoSort } from "./loader.ts";
import { resolveWith } from "./params.ts";
import type { AppliesTo, CheckDefinition, RulePack } from "./schema.ts";
import { render } from "./template.ts";

export interface CheckOutcome {
  checkId: string;
  status: CheckStatus;
  /** Rendered `explain` text when the check has one for this status, else a reason code. */
  reason: string;
  evidence: Record<string, unknown>;
}

export interface EvaluationResult {
  results: CheckOutcome[];
  summary: AssessmentSummary;
  /** Level and state of the first levelled category. */
  level: number;
  levelState: "confirmed" | "unconfirmed";
}

export interface EvaluateOptions {
  now: Date;
  /** Policy parameter overrides (a "your settings" evaluation). Canonical = none. */
  parameters?: Record<string, unknown>;
  /** What the judge recorded for this snapshot's `agent-judgment` checks, by check id (see judgmentRequests). */
  judgments?: Readonly<Record<string, RecordedJudgment>>;
}

function visitChecks(pack: RulePack, fn: (type: string, parsed: unknown) => void): void {
  const visit = (type: string, w: unknown) => {
    const t = checkTypes[type];
    if (!t) return;
    const parsed = t.withSchema.safeParse(w);
    if (!parsed.success) return;
    fn(type, parsed.data);
    if (type === "all" || type === "any") {
      for (const c of (parsed.data as { checks: Array<{ type: string; with: unknown }> }).checks) visit(c.type, c.with);
    }
  };
  for (const c of pack.checks) {
    const r = resolveWith(c.with, pack.manifest, null);
    if (r.ok && r.value) visit(c.type, r.value);
  }
}

/** Every `paths` pattern the pack's checks use; feeds the `files` analyzer (facts.md, files.present). */
export function packPathPatterns(pack: RulePack): string[] {
  const out = new Set<string>();
  visitChecks(pack, (type, w) => {
    for (const p of checkTypes[type]?.pathPatterns?.(w) ?? []) out.add(p);
  });
  return [...out].sort();
}

/** Every line search the pack's `file-content` checks need; feeds the `files` analyzer (files.content_probes). */
export function packContentProbes(pack: RulePack): ContentProbe[] {
  const out = new Map<string, ContentProbe>();
  visitChecks(pack, (type, w) => {
    for (const p of checkTypes[type]?.contentProbes?.(w) ?? []) out.set(probeKey(p), p);
  });
  return [...out.values()].sort((a, b) => probeKey(a).localeCompare(probeKey(b)));
}

/** Every file pattern whose text the pack's checks need captured (`files.content_ref`, agent-judgment). */
export function packCapturePatterns(pack: RulePack): string[] {
  const out = new Set<string>();
  visitChecks(pack, (type, w) => {
    for (const p of checkTypes[type]?.capturePatterns?.(w) ?? []) out.add(p);
  });
  return [...out].sort();
}

/**
 * The inputs a snapshot must cover for the pack: file patterns and probe keys. A snapshot collected before
 * a pack added one is re-collected, instead of the new check reading "unknown" until the repo changes.
 */
export function packCollectInputs(pack: RulePack): string[] {
  return [
    ...packPathPatterns(pack).map((p) => `path:${p}`),
    ...packContentProbes(pack).map((p) => `probe:${probeKey(p)}`),
  ];
}

/**
 * The longest history window a check of the pack declares, in days; null when no check needs history
 * (collect then reads only the shallow clone's head commit, ADR-0019 decision 1).
 */
export function packHistoryWindowDays(pack: RulePack): number | null {
  const days = pack.checks.map((c) => c.historyWindowDays ?? 0).filter((d) => d > 0);
  return days.length > 0 ? Math.max(...days) : null;
}

/** Fact keys the pack reads (a snapshot lacking one needs re-collection). */
export function packRequiredFacts(pack: RulePack): string[] {
  const out = new Set<string>();
  for (const c of pack.checks) {
    const r = resolveWith(c.with, pack.manifest, null);
    const t = checkTypes[c.type];
    if (r.ok && r.value && t) {
      const parsed = t.withSchema.safeParse(r.value);
      if (parsed.success) for (const k of t.requiredFacts(parsed.data)) out.add(k);
    }
    if (c.appliesTo && "fact" in c.appliesTo) out.add(c.appliesTo.fact);
  }
  return [...out].sort();
}

function factProblem(keys: string[], facts: ReadonlyMap<string, Fact>, onUnavailable: CheckStatus): Outcome | null {
  for (const key of keys) {
    const f = facts.get(key);
    if (!f) return { status: "unknown", reason: `missing_fact:${key}`, evidence: { fact: key } };
    if (f.confidence === "unavailable")
      return { status: onUnavailable, reason: `fact_unavailable:${key}`, evidence: { fact: key } };
  }
  return null;
}

function evaluateType(type: string, w: unknown, ctx: EvalContext, onUnavailable: CheckStatus): Outcome {
  const t = checkTypes[type];
  if (!t) return { status: "error", reason: `unsupported_check_type:${type}`, evidence: {} };
  const parsed = t.withSchema.safeParse(w);
  if (!parsed.success)
    return { status: "error", reason: "invalid_with", evidence: { issues: parsed.error.issues.map((i) => i.message) } };
  const problem = factProblem(t.requiredFacts(parsed.data), ctx.facts, onUnavailable);
  if (problem) return problem;
  try {
    return t.evaluate(parsed.data, ctx);
  } catch (e) {
    return {
      status: "error",
      reason: "check_threw",
      evidence: { message: e instanceof Error ? e.message : String(e) },
    };
  }
}

function applies(a: AppliesTo, facts: ReadonlyMap<string, Fact>): { ok: boolean; reason: string } {
  if ("archetypes" in a) {
    const archetype = (facts.get("repo.archetype")?.value as string | undefined) ?? "unknown";
    return { ok: a.archetypes.includes(archetype), reason: `archetype_not_in_scope:${archetype}` };
  }
  const f = facts.get(a.fact);
  if (!f || f.confidence === "unavailable") return { ok: false, reason: `applies_to_undetermined:${a.fact}` };
  return { ok: applyOp(a.op, f.value, a.value), reason: `applies_to_false:${a.fact}` };
}

/**
 * Evaluates the deterministic checks of a pack over a snapshot's facts. Pure: same (facts, pack,
 * engine, now) → same result (ADR-0005).
 */
export function evaluatePack(pack: RulePack, factList: Fact[], opts: EvaluateOptions): EvaluationResult {
  const facts = new Map(factList.map((f) => [f.key, f]));
  const archetype = (facts.get("repo.archetype")?.value as string | undefined) ?? null;
  const byId = new Map<string, CheckOutcome>();

  for (const check of topoSort(pack.checks)) {
    const out = evaluateCheck(check, pack, facts, byId, archetype, opts);
    byId.set(check.id, out);
  }
  const results = pack.checks.map((c) => byId.get(c.id) as CheckOutcome);
  const counts = Object.fromEntries(CheckStatusSchema.options.map((s) => [s, 0])) as Record<CheckStatus, number>;
  for (const r of results) counts[r.status]++;
  const levels = computeLevels(pack, byId);
  const first = pack.manifest.categories.find((c) => c.levelled);
  const firstLevel = first ? levels[first.id] : undefined;
  return {
    results,
    summary: { counts, levels },
    level: firstLevel?.level ?? 0,
    levelState: firstLevel?.levelState ?? "confirmed",
  };
}

function evaluateCheck(
  check: CheckDefinition,
  pack: RulePack,
  facts: ReadonlyMap<string, Fact>,
  done: ReadonlyMap<string, CheckOutcome>,
  archetype: string | null,
  opts: EvaluateOptions,
): CheckOutcome {
  const result = (o: Outcome): CheckOutcome => {
    const template = check.explain?.[o.status];
    return {
      checkId: check.id,
      status: o.status,
      reason: template ? render(template, o.evidence) : o.reason,
      evidence: o.evidence,
    };
  };
  for (const dep of check.dependsOn) {
    const d = done.get(dep);
    if (!d || (d.status !== "pass" && d.status !== "warn")) {
      return result({
        status: "not_applicable",
        reason: `dependency_not_met:${dep}`,
        evidence: { dependency: dep, status: d?.status },
      });
    }
  }
  if (check.appliesTo) {
    const a = applies(check.appliesTo, facts);
    if (!a.ok) return result({ status: "not_applicable", reason: a.reason, evidence: {} });
  }
  const w = resolveWith(check.with, pack.manifest, archetype, opts.parameters);
  if (!w.ok) return result({ status: "error", reason: w.problem, evidence: {} });
  if (w.value === null)
    return result({ status: "not_applicable", reason: `parameter_not_applicable:${w.nullParam}`, evidence: {} });

  const inline: EvalContext = {
    facts,
    now: opts.now,
    evaluateInline: (type, inner) => evaluateType(type, inner, inline, check.onUnavailable),
  };
  const ctx: EvalContext = { ...inline, judgment: opts.judgments?.[check.id] };
  return result(evaluateType(check.type, w.value, ctx, check.onUnavailable));
}

/**
 * rule-packs.md#level-computation: level = max L such that every required check with level ≤ L is
 * pass / warn / not_applicable. A level with no required checks can't be reached yet.
 */
export function computeLevels(
  pack: RulePack,
  results: ReadonlyMap<string, CheckOutcome>,
): Record<string, CategoryLevel> {
  const out: Record<string, CategoryLevel> = {};
  const levelIds = pack.manifest.levels.map((l) => l.id).sort((a, b) => a - b);
  for (const cat of pack.manifest.categories.filter((c) => c.levelled)) {
    const required = pack.checks.filter((c) => c.category === cat.id && c.required && c.level !== undefined);
    const statusOf = (id: string): CheckStatus => results.get(id)?.status ?? "unknown";
    let level = 0;
    for (const L of levelIds) {
      const atL = required.filter((c) => c.level === L);
      if (atL.length === 0) break;
      if (!required.filter((c) => (c.level as number) <= L).every((c) => statusAllowsLevel(statusOf(c.id)))) break;
      level = L;
    }
    const unconfirmed = required.some((c) => (c.level as number) <= level + 1 && statusUnconfirms(statusOf(c.id)));
    out[cat.id] = { level, levelState: unconfirmed ? "unconfirmed" : "confirmed" };
  }
  return out;
}

/** What the judge needs for one `agent-judgment` check: the shape of the agent-tasks judge input. */
export interface JudgmentRequest {
  checkId: string;
  rubric: Rubric;
  rubricText: string;
  skill: { name: string; version: string; content: string };
  /** `sha256` is bare hex, as a judgment records it. */
  files: Array<{ path: string; content: string; sha256: string }>;
  facts: Record<string, unknown>;
}

const factSelected = (patterns: string[], key: string) =>
  patterns.some((p) => (p.endsWith(".*") ? key.startsWith(p.slice(0, -1)) : key === p));

/**
 * The judge calls an evaluation still needs: each top-level `agent-judgment` check that evaluated to
 * `judge_not_run` (so its dependencies passed, it applies, and it has files). The assess process judges these, then
 * evaluates again with the outcomes (EvaluateOptions.judgments). Pure.
 */
export function judgmentRequests(pack: RulePack, factList: Fact[], evaluation: EvaluationResult): JudgmentRequest[] {
  const facts = new Map(factList.map((f) => [f.key, f]));
  const archetype = (facts.get("repo.archetype")?.value as string | undefined) ?? null;
  const pending = new Set(
    evaluation.results.filter((r) => r.status === "unknown" && r.evidence.judgePending === true).map((r) => r.checkId),
  );
  const out: JudgmentRequest[] = [];
  for (const check of pack.checks) {
    if (check.type !== "agent-judgment" || !pending.has(check.id)) continue;
    const r = resolveWith(check.with, pack.manifest, archetype);
    const parsed = r.ok && r.value ? checkTypes[check.type]?.withSchema.safeParse(r.value) : undefined;
    if (!parsed?.success) continue;
    const w = parsed.data as AgentJudgmentWith;
    const rubric = pack.rubrics[w.rubric];
    const skill = pack.skills[w.skill];
    if (!rubric || !skill) continue;
    const present = (facts.get("files.present")?.value ?? {}) as Record<string, string[]>;
    const captured = (facts.get("files.content_ref")?.value ?? {}) as Record<string, CapturedFile>;
    const selected: Record<string, unknown> = {};
    for (const f of [...facts.values()].sort((a, b) => a.key.localeCompare(b.key))) {
      if (f.confidence !== "unavailable" && factSelected(w.facts, f.key)) selected[f.key] = f.value;
    }
    out.push({
      checkId: check.id,
      rubric: rubric.rubric,
      rubricText: rubric.text,
      skill: { name: skill.name, version: skill.version, content: skill.content },
      files: judgedFiles(w, present, captured).map((f) => ({
        path: f.path,
        content: f.text,
        sha256: bareHash(f.hash),
      })),
      facts: selected,
    });
  }
  return out;
}
