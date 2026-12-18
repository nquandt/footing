import type { CheckDetailDto, RepoDetail } from "@footing/api-contract";

// Understand: the health of one repository per rule pack (the main pack, then each team pack), and the check filter.

export type PackView = {
  key: string;
  packId: string;
  level: number;
  levelState: string;
  checks: CheckDetailDto[];
  /** The team ids for a team pack; empty for the main pack. */
  teamIds: string[];
};
export type CheckFilter = "open" | "pass" | "all";
export type PackCounts = { pass: number; open: number; other: number };

export function packViews(r: RepoDetail): PackView[] {
  const views: PackView[] = [];
  if (r.assessment)
    views.push({
      key: "main",
      packId: r.assessment.packId,
      level: r.assessment.level,
      levelState: r.assessment.levelState,
      checks: r.checks,
      teamIds: [],
    });
  for (const t of r.teamViews ?? [])
    views.push({
      key: `team:${t.packId}`,
      packId: t.packId,
      level: t.level,
      levelState: t.levelState,
      checks: t.checks,
      teamIds: t.teamIds,
    });
  return views;
}

/** "Open" is a check to act on: an opportunity (fail) or a warning. */
export const isOpen = (c: CheckDetailDto) => c.status === "fail" || c.status === "warn";

export function packCounts(checks: CheckDetailDto[]): PackCounts {
  const out = { pass: 0, open: 0, other: 0 };
  for (const c of checks) {
    if (c.status === "pass") out.pass++;
    else if (isOpen(c)) out.open++;
    else out.other++;
  }
  return out;
}

/** The checks to show: open first by level, then the rest by level; checks that count toward no level go last. */
export function filterChecks(checks: CheckDetailDto[], filter: CheckFilter): CheckDetailDto[] {
  const shown = checks.filter((c) => filter === "all" || (filter === "open" ? isOpen(c) : c.status === "pass"));
  const rank = (c: CheckDetailDto) => (isOpen(c) ? 0 : 1) * 1000 + (c.level ?? 999);
  return [...shown].sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title));
}

/** The evidence of a check as text for a person, cut to `max` characters. Null when there is none. */
export function evidenceText(evidence: unknown, max = 2000): string | null {
  if (evidence === null || evidence === undefined) return null;
  if (typeof evidence === "object" && Object.keys(evidence as object).length === 0) return null;
  const text = typeof evidence === "string" ? evidence : JSON.stringify(evidence, null, 2);
  return text.length > max ? `${text.slice(0, max)}\n…` : text;
}
