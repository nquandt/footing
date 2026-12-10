# Spec: Ownership

Status: **Draft** · Port: `OwnershipSource` · Resolver: `apps/server/src/ownership`

Implements [ADR-0012](../adr/0012-ownership-resolution-chain.md).

## Port

```ts
export interface OwnershipSource {
  id: string;                                  // "codeowners", "platform-teams", "backstage", ...
  confidence: "declared" | "mapped" | "inferred";
  claims(repo: RepoRef, facts: FactReader): Promise<OwnershipClaimInput[]>;
}
```

## Built-in sources

| Source | Confidence | Logic |
| --- | --- | --- |
| `manual` | declared | Assertions made in Footing by admins or by a team member ("this is ours"), with audit trail. |
| `codeowners` | declared | Owners of the `*` pattern (or the most general pattern). `@org/team` → Team; `@user` / email → Person. Unresolvable entries are recorded as `codeowners.errors`, not claims. |
| `catalog` | declared | Optional. Backstage `catalog-info.yaml` `spec.owner` in the repo, or the Backstage API. Off until configured. |
| `platform-teams` | mapped | GitHub teams with `admin` or `maintain` on the repo; ADO project teams; ADO required-reviewer policies. Ignores org-wide "all engineers" style teams via a configurable deny list. |
| `contributors` | inferred | Team with most commits from members in the last 12 months, if ≥ 50% share; else top person. Bots excluded. |

## Resolution

1. Gather claims from all sources (each recorded as an `OwnershipClaim`).
2. Pick the highest-confidence group present (`declared` > `mapped` > `inferred`).
3. Within it, use configured source order; ties produce multiple owners (shown as co-owned).
4. Nothing → `unowned`.
5. **Conflict flag** when the declared owner and the inferred owner differ and the declared owner has
   no commits in 12 months. This drives the CODEOWNERS freshness suggestion later.

## Teams and people

- Teams are merged across sources by explicit mapping (admin UI or `teams.yaml` import), and
  automatically when the GitHub team slug equals the ADO team name in a configured namespace pairing.
  Automatic merges are flagged for review.
- People are linked across platforms by verified email and Entra object id. Unlinked identities show
  as the platform login.
- Contacts for a team: configured contacts first, then team maintainers from the platform.

## Privacy

Contributor data is used for ownership and contact routing. The UI shows the top contributors on a
repo page (names and last commit date, not counts) and never aggregates per-person statistics across
repos.
