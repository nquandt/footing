import type { RepoListItem } from "@footing/api-contract";
import type { TeamConfig } from "@footing/config";
import type { RepoClaim } from "@footing/domain";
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

/**
 * Draft opt-in: a configured team with `drafts: true` owns the repo, or (only while CODEOWNERS has no default owner)
 * the caller owns the manual claim. A team claim opts in its members; a person claim opts in that person.
 */
export function draftsOptIn(
  teams: TeamConfig[],
  inventory: () => Promise<Array<{ repo: { id: string; key: string }; facts: Record<string, unknown> }>>,
  claimFor?: (repoId: string) => Promise<RepoClaim | null>,
): (repoId: string, principal: Principal) => Promise<boolean> {
  const optedIn = teams.filter((t) => t.drafts);
  const match = teamMatcher(optedIn);
  return async (repoId, principal) => {
    const row = (await inventory()).find((r) => r.repo.id === repoId);
    if (!row) return false;
    const owners = row.facts["codeowners.default_owners"];
    const defaultOwners = Array.isArray(owners) ? (owners as string[]) : [];
    if (match({ key: row.repo.key, codeowners: { path: null, defaultOwners } }).length > 0) return true;
    if (defaultOwners.length > 0 || !claimFor) return false;
    const claim = await claimFor(repoId);
    if (!claim) return false;
    return claim.owner.kind === "person"
      ? claim.owner.id === principal.userId
      : teamsOf(principal, teams).some((t) => t.id === claim.owner.id);
  };
}
