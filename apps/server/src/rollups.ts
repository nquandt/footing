import type { RepoListItem, RollupDto } from "@footing/api-contract";
import type { AssessmentPoint } from "@footing/ports";

// Read-side aggregation for the health lens (docs/specs/web-ui.md#health-phase-2). Pure functions over the
// inventory rows and the assessment history, so they are tested without a store.

const day = (iso: string) => iso.slice(0, 10);

function addDays(d: string, n: number): string {
  const t = new Date(`${d}T00:00:00.000Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

/** Repos at each level per day, from the first assessment day to `today`, carrying each repo's latest level forward. */
export function levelTrend(history: AssessmentPoint[], repoIds: Set<string>, today: string): RollupDto["trend"] {
  const points = history.filter((p) => repoIds.has(p.repoId));
  if (points.length === 0) return [];
  const byDay = new Map<string, AssessmentPoint[]>();
  for (const p of points) {
    const d = day(p.createdAt);
    const list = byDay.get(d) ?? [];
    list.push(p);
    byDay.set(d, list);
  }
  const first = day(points[0]?.createdAt ?? today);
  const end = [today, first].sort()[1] ?? today; // the later of the two ISO dates
  const current = new Map<string, number>();
  const out: RollupDto["trend"] = [];
  // Cap the window so a long history stays a small payload; the latest year is enough for the POC.
  const yearAgo = addDays(end, -365);
  let d = [first, yearAgo].sort()[1] ?? first; // the later of the two ISO dates
  for (const p of points) if (day(p.createdAt) < d) current.set(p.repoId, p.level);
  for (; d <= end; d = addDays(d, 1)) {
    for (const p of byDay.get(d) ?? []) current.set(p.repoId, p.level);
    const levels: Record<string, number> = {};
    for (const level of current.values()) levels[String(level)] = (levels[String(level)] ?? 0) + 1;
    out.push({ date: d, levels, assessed: current.size });
  }
  return out;
}

export function packMarkers(history: AssessmentPoint[], repoIds: Set<string>): RollupDto["packMarkers"] {
  const seen = new Map<string, RollupDto["packMarkers"][number]>();
  for (const p of history) {
    if (!repoIds.has(p.repoId)) continue;
    const k = `${p.packId}@${p.packVersion}`;
    if (!seen.has(k)) seen.set(k, { date: day(p.createdAt), packId: p.packId, version: p.packVersion });
  }
  return [...seen.values()];
}

const status = (r: RepoListItem, checkId: string) => r.assessment?.checks.find((c) => c.checkId === checkId)?.status;

export function rollup(
  items: RepoListItem[],
  history: AssessmentPoint[],
  titles: Map<string, string>,
  scope: RollupDto["scope"],
  today: string,
  teamList: Array<{ id: string; name: string; targetLevel: number }> = [],
): RollupDto {
  const active = items.filter((r) => !r.archived);
  const assessed = active.filter((r) => r.assessment);
  const maxLevel = Math.max(0, ...assessed.map((r) => r.assessment?.level ?? 0));
  const levels = Array.from({ length: Math.max(maxLevel, 4) + 1 }, (_, level) => ({
    level,
    confirmed: assessed.filter((r) => r.assessment?.level === level && r.assessment.levelState === "confirmed").length,
    unconfirmed: assessed.filter((r) => r.assessment?.level === level && r.assessment.levelState === "unconfirmed")
      .length,
  }));

  const checkCounts = new Map<string, Record<string, number>>();
  for (const r of assessed)
    for (const c of r.assessment?.checks ?? []) {
      const counts = checkCounts.get(c.checkId) ?? {};
      counts[c.status] = (counts[c.status] ?? 0) + 1;
      checkCounts.set(c.checkId, counts);
    }

  const nsMap = new Map<string, RollupDto["namespaces"][number]>();
  for (const r of active) {
    const k = `${r.connection.id}\u0000${r.namespace}`;
    const n = nsMap.get(k) ?? {
      connection: r.connection.id,
      namespace: r.namespace,
      repos: 0,
      assessed: 0,
      atLevel1: 0,
      opportunities: 0,
    };
    n.repos++;
    if (r.assessment) {
      n.assessed++;
      if (r.assessment.level >= 1) n.atLevel1++;
      n.opportunities += r.assessment.checks.filter((c) => c.status === "fail").length;
    }
    nsMap.set(k, n);
  }

  const ids = new Set(active.map((r) => r.id));
  return {
    scope,
    repos: active.length,
    assessed: assessed.length,
    archived: items.length - active.length,
    levels,
    checks: [...checkCounts.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([checkId, counts]) => ({ checkId, title: titles.get(checkId) ?? checkId, counts })),
    signals: {
      noCodeowners: active.filter((r) => r.codeowners && r.codeowners.path === null).length,
      noDefaultOwner: active.filter((r) => r.codeowners?.path && r.codeowners.defaultOwners.length === 0).length,
      noAgentsMd: active.filter((r) => status(r, "agents-md.present") === "fail").length,
      quiet: active.filter((r) => status(r, "activity.recent-change") === "fail").length,
      notAssessed: active.length - assessed.length,
    },
    trend: levelTrend(history, ids, today),
    packMarkers: packMarkers(history, ids),
    teams: teamList.map((t) => {
      const mine = active.filter((r) => r.teams.includes(t.id));
      return {
        id: t.id,
        name: t.name,
        targetLevel: t.targetLevel,
        repos: mine.length,
        assessed: mine.filter((r) => r.assessment).length,
        atTarget: mine.filter((r) => (r.assessment?.level ?? 0) >= t.targetLevel).length,
      };
    }),
    namespaces: [...nsMap.values()].sort(
      (a, b) => a.connection.localeCompare(b.connection) || a.namespace.localeCompare(b.namespace),
    ),
  };
}
