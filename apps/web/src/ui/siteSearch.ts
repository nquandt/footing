// The header search: one box that finds a repository, a team or a practice (agreed draft 2026-12-17). It searches the
// lists the app already loads (repos, teams, rule-pack topics), so it makes no extra call.

export type SearchHit = {
  kind: "repo" | "team" | "practice";
  id: string;
  label: string;
  detail: string;
};

type Sources = {
  repos: readonly { id: string; name: string; namespace: string; archived: boolean }[];
  teams: readonly { id: string; name: string; repos: number }[];
  topics: readonly { id: string; title: string; effort?: string | null }[];
};

const KIND_ORDER: Record<SearchHit["kind"], number> = { repo: 0, team: 1, practice: 2 };

/** 0: the label starts with the query; 1: a word of the label does; 2: the label has it; 3: only the detail has it. */
function score(hit: SearchHit, q: string): number | null {
  const label = hit.label.toLowerCase();
  const words = q.split(/\s+/).filter(Boolean);
  const hay = `${label} ${hit.detail.toLowerCase()} ${hit.id.toLowerCase()}`;
  if (!words.every((w) => hay.includes(w))) return null;
  if (label.startsWith(q)) return 0;
  if (label.split(/[\s\-_./]+/).some((w) => w.startsWith(words[0] ?? q))) return 1;
  if (label.includes(q)) return 2;
  return 3;
}

export function searchHits(query: string, src: Sources, max = 8): SearchHit[] {
  const q = query.trim().toLowerCase();
  if (q === "") return [];
  const all: SearchHit[] = [
    ...src.repos.map((r) => ({
      kind: "repo" as const,
      id: r.id,
      label: r.name,
      detail: r.archived ? `${r.namespace} · archived` : r.namespace,
    })),
    ...src.teams.map((t) => ({
      kind: "team" as const,
      id: t.id,
      label: t.name,
      detail: `${t.repos} repo${t.repos === 1 ? "" : "s"}`,
    })),
    ...src.topics.map((t) => ({ kind: "practice" as const, id: t.id, label: t.title, detail: t.effort ?? "" })),
  ];
  return all
    .map((hit) => ({ hit, s: score(hit, q) }))
    .filter((x): x is { hit: SearchHit; s: number } => x.s !== null)
    .sort(
      (a, b) => a.s - b.s || KIND_ORDER[a.hit.kind] - KIND_ORDER[b.hit.kind] || a.hit.label.localeCompare(b.hit.label),
    )
    .slice(0, max)
    .map((x) => x.hit);
}

/** The Understand path: the pages a person reads to understand the health (organization, team, repository). */
export function isUnderstandPath(pathname: string): boolean {
  return (
    pathname === "/" ||
    pathname === "/home" ||
    pathname === "/health" ||
    pathname === "/inventory" ||
    pathname.startsWith("/teams/") ||
    (pathname.startsWith("/repos/") && !pathname.includes("/draft/"))
  );
}
