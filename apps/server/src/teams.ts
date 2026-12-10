import type { RepoListItem } from "@footing/api-contract";
import type { TeamConfig } from "@footing/config";
import type { Principal } from "@footing/ports";

// Team ownership and membership for the web app (docs/specs/ownership.md, first cut). A repo belongs to a
// team when its CODEOWNERS default owners name one of the team's handles (declared), or when its key matches
// one of the team's repo patterns (configured). A person is in a team through a `team:<id>` group (local dev
// mock users) or one of the team's Entra groups.

export function patternToRegex(pattern: string): RegExp {
  const esc = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${esc}$`, "i");
}

export function teamMatcher(teams: TeamConfig[]): (item: Pick<RepoListItem, "key" | "codeowners">) => string[] {
  const compiled = teams.map((t) => ({
    id: t.id,
    owners: new Set(t.owners.map((o) => o.toLowerCase())),
    patterns: t.repos.map(patternToRegex),
  }));
  return (item) =>
    compiled
      .filter(
        (t) =>
          (item.codeowners?.defaultOwners ?? []).some((o) => t.owners.has(o.toLowerCase())) ||
          t.patterns.some((re) => re.test(item.key)),
      )
      .map((t) => t.id);
}

export function teamsOf(principal: Principal, teams: TeamConfig[]): TeamConfig[] {
  const groups = new Set(principal.groups);
  return teams.filter((t) => groups.has(`team:${t.id}`) || t.groups.some((g) => groups.has(g)));
}
