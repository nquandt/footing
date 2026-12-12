# Spec: Ownership

Status: **Draft** · Port: `OwnershipSource` · Manual claims: `apps/server/src/ownership.ts`, stored by `packages/ports` and SQLite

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
| `manual` | declared | Contributor claims a repo without a CODEOWNERS default owner for themselves or one of their teams; admins may reassign or release; every transition is audited. |
| `codeowners` | declared | Owners of the `*` pattern (or the most general pattern). `@org/team` → Team; `@user` / email → Person. Unresolvable entries are recorded as `codeowners.errors`, not claims. |
| `catalog` | declared | Optional. Backstage `catalog-info.yaml` `spec.owner` in the repo, or the Backstage API. Off until configured. |
| `platform-teams` | mapped | GitHub teams with `admin` or `maintain` on the repo; ADO project teams; ADO required-reviewer policies. Ignores org-wide "all engineers" style teams via a configurable deny list. |
| `contributors` | inferred | Team with most commits from members in the last 12 months, if ≥ 50% share; else top person. Bots excluded. |

## Manual claims (implemented)

Footing's built ownership source is `manual`. A contributor can claim a repo only after CODEOWNERS facts were
collected and only when `codeowners.default_owners` is empty. The claim owner is the caller or one of their configured
teams (`teamsOf`). A partial unique index allows one active claim per repo; `repo_claims` keeps its claimant, owner,
timestamps and ended history. `user_handles` remembers the caller's last CODEOWNERS handle per platform.

Resolution order in the shipped inventory and ownership API is:

1. A CODEOWNERS default owner is the current declared owner and wins over an active manual claim. The claim remains
   in history and is still releasable by its claimant (or a member of its team) and by admins.
2. An active manual claim (`manual`, declared) makes an otherwise unowned repo owned immediately. A team claim also
   adds that team to the repo's team views; a person claim excludes it from the no-team count and inventory filter.
3. Configured team repo patterns remain the fallback ownership mapping.
4. No default owner, claim or matching pattern → no owner.

`GET /api/v1/repos/{id}/ownership` returns the declared owners, active claim, history, source, caller's available
actions, platform handle and claim-and-draft availability. Contributors may `POST /api/v1/repos/{id}:claim` for
themselves or one of their teams. The claimant (and members of a claiming team) may `:release`; admins may also
release or `:reassign` the active claim. Every transition records an `AuditEvent` against the repo.

With no declared CODEOWNERS owner, **Claim and draft CODEOWNERS** is available to contributors without team opt-in;
the existing per-repo daily Draft limit still applies. `POST /api/v1/repos/{id}:claim-and-draft` claims (unless the
caller already holds the claim), then starts the existing `codeowners` Draft with notes `* <handle>`. The handle is
validated by the same owner parser as CODEOWNERS and saved for that person/platform. GitHub accepts `@user` and
`@org/team`; the CODEOWNERS parser and author also accept an e-mail owner, which can be used on Azure DevOps. ADO
does not enforce GitHub CODEOWNERS semantics; the file remains a reviewed repository change.

While a repo has no declared default owner, a person claim opts in that person and a team claim opts in its members
for other Drafts (for example AGENTS.md). A later CODEOWNERS default owner takes precedence; the claim no longer
supplies opt-in.

### Draft availability

| Situation | Claim and draft CODEOWNERS | Other Drafts |
| --- | --- | --- |
| No CODEOWNERS default owner; facts collected; contributor; no active claim; agent host and daily limit available | Available without team opt-in. Claims the repo, then starts the `codeowners` Draft. | Other Drafts retain configured team opt-in. |
| Active claim held by the caller or a member of its team | Available as a CODEOWNERS Draft without creating another claim. | The person owner or members of a claiming team are opted in. |
| Active claim held by another person or team | Unavailable to the caller. | The claim opts in only its person owner or team members; configured team opt-in still applies. |
| No contributor role, facts not collected, no agent host, or daily Draft limit reached | Unavailable. | The existing role, collection, host and opt-in rules apply. |

The per-repo daily Draft limit applies to the claim-and-draft action. A manual claim alone does not start a Draft.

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
