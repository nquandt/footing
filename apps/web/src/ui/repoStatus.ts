import type { RepoListItem, RulePackDto } from "@footing/api-contract";

// What a repo should do next, in plain words: shared by the home, team and repo pages.

type CheckDef = RulePackDto["checks"][number];

export interface NextStep {
  /** at-goal: every required check up to the goal passes; below: `check` is the next one to adopt. */
  state: "at-goal" | "below" | "not-assessed";
  goal: number;
  check: CheckDef | null;
  /** Other opportunities: checks that don't block the goal. */
  others: CheckDef[];
}

export function nextStep(r: RepoListItem, defs: CheckDef[], goal: number): NextStep {
  if (!r.assessment) return { state: "not-assessed", goal, check: null, others: [] };
  const failing = r.assessment.checks
    .filter((c) => c.status === "fail")
    .map((c) => defs.find((d) => d.id === c.checkId))
    .filter((d): d is CheckDef => d !== undefined);
  const blocking = failing
    .filter((d) => d.required && d.level !== null && d.level <= goal)
    .sort((a, b) => (a.level ?? 0) - (b.level ?? 0));
  const others = failing.filter((d) => !blocking.includes(d));
  if (r.assessment.level >= goal || blocking.length === 0) return { state: "at-goal", goal, check: null, others };
  return { state: "below", goal, check: blocking[0] ?? null, others: [...blocking.slice(1), ...others] };
}

/** Turns engine reason codes into a sentence; rendered explain texts pass through. */
export function humanReason(reason: string, titles: Map<string, string>): string {
  const dep = /^dependency_not_met:(.+)$/.exec(reason);
  if (dep?.[1]) return `Skipped until "${titles.get(dep[1]) ?? dep[1]}" passes.`;
  if (reason === "not_applicable") return "Doesn't apply to this repo.";
  if (/^fact_unavailable:/.test(reason)) return "Couldn't be checked: the data wasn't collected.";
  if (/^[a-z_]+(:[\w.-]+)?$/.test(reason)) return reason.replace(/_/g, " ");
  return reason;
}

/** The goal for a repo: the highest target among its teams, else level 1. */
export function goalFor(r: Pick<RepoListItem, "teams">, teams: Array<{ id: string; targetLevel: number }>): number {
  const goals = teams.filter((t) => r.teams.includes(t.id)).map((t) => t.targetLevel);
  return goals.length ? Math.max(...goals) : 1;
}
