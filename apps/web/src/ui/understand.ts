// The Understand path on the repository page (agreed draft 2026-12-17): Organization › Team › repository, with the
// repositories of that team on the left and the open checks of each one.

type Repo = {
  id: string;
  name: string;
  archived: boolean;
  teams: readonly string[];
  assessment: { checks: readonly { status: string }[] } | null;
};

/** The team the page is about: the one in the address when the repo belongs to it, else the repo's first team. */
export function contextTeam(repoTeams: readonly string[], fromSearch: string | undefined): string | null {
  if (fromSearch && repoTeams.includes(fromSearch)) return fromSearch;
  return repoTeams[0] ?? null;
}

/** Open checks: the ones that fail or warn (the same count as the pack cards). Null when not assessed. */
export function openCount(r: Pick<Repo, "assessment">): number | null {
  if (!r.assessment) return null;
  return r.assessment.checks.filter((c) => c.status === "fail" || c.status === "warn").length;
}

/** The team's repositories by name; archived ones last. */
export function teamRepos<R extends Repo>(repos: readonly R[], teamId: string): R[] {
  return repos
    .filter((r) => r.teams.includes(teamId))
    .sort((a, b) => Number(a.archived) - Number(b.archived) || a.name.localeCompare(b.name));
}
