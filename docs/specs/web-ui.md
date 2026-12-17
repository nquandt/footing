# Spec: Web UI

Status: **Draft** · App: `apps/web`

Implements [ADR-0014](../adr/0014-one-spa-with-lenses-over-a-shared-api.md).

## Built so far (2026-12-08)

Every lens exists over the read API, ahead of its phase, so the local data can be seen. Routes:

| Route | Lens | Notes |
| --- | --- | --- |
| `/home?pinned=&q=&sort=` | Home (the landing page) | your teams' progress toward their goal, your repos (pinned and team) with the next step, search and sorting; an admin with no team sees the teams directory ([route](../../apps/web/src/router.tsx#L64), [controls](../../apps/web/src/lenses/home/HomeLens.tsx#L96-L124)) |
| `/teams/{id}` | Team | goal, progress and trend, repos, practices adopted |
| `/guide` | Guide | levels, repo health, result meanings, goals and comparisons |
| `/cli` | Install the CLI | the deployment's CLI release (`GET /api/v1/cli`): a button per system, a one-line install command made with a download ticket (PowerShell on Windows, `curl` elsewhere; it checks the SHA-256 before it installs), the download link and the hash, the prerequisites (`git`, the Copilot CLI and a plan; `footing doctor`, `footing login`) and a quick start of `judge` and `propose`. Without a release it shows the build from a clone ([api](api.md#the-cli-release)) |
| `/health?connection=&namespace=` | Organization | only live levels (levels with checks); teams table in name order |
| `/repos/{id}` | Repo | where it stands against its goal and the one next step; checks split into level and repo health; technical details collapsed; manual claim, claim-and-draft, release and history when CODEOWNERS has no default owner |
| `/inventory?q=&platform=&connection=&namespace=&level=&owner=&team=&pinned=&check=&status=&archived=&sort=&dir=` | Repos | quick filters (pinned, my teams, no owner…), claimed ownership state and a link into claim-and-draft from the no-team view; CSV export |
| `/improve?topic=&scope=&q=&sort=` | Improve | scope `mine` (default), a team id, or `all`; personal claims are in `mine`; unowned CODEOWNERS opportunities link to claim-and-draft |
| `/admin/{connections,jobs,usage,rulepacks}` | Admin (read-only) | |

People and teams: the header has a "view as" picker over the mock users in `identity.users` (local dev
only). Pins are per person. Teams come from config ([configuration](configuration.md)); a team's goal
(`targetLevel`) changes what Footing suggests to it, never a score. UX review and open decisions:
[2026-12-08 UX review](../research/2026-12-08-ux-review.md).

No component library yet ([open question 25](../open-questions.md)): plain CSS with custom properties in
`ui/styles.css`. The shell selector offers system, light and dark and persists the preference in local storage
([selector and persistence](../../apps/web/src/shell/Shell.tsx#L43-L86)); CSS tokens follow `data-theme` and the
system media preference ([palette](../../apps/web/src/ui/styles.css#L3-L84)). Level colors are one blue ramp,
checked for contrast and step distance in both modes; level 0 is gray. TanStack Router is pinned to 1.169.0: in
1.171 its core has an import cycle that Bun's development bundler can't load.

## Stack

React, TypeScript, bundled by Bun. TanStack Query for server state, TanStack Router for typed routes,
the generated API client from `packages/api-contract`. Monaco diff editor in the improve lens only
(lazy-loaded). Component library: to decide in the first UI PR (see
[open questions](../open-questions.md)); Fluent UI is the default candidate given Microsoft-centric
tooling.

## Structure

```
apps/web/src/
  shell/            layout, nav, auth context, error boundaries
  ui/               shared components (tables, level badges, confidence chips, charts)
  api/              generated client + query hooks
  lenses/
    inventory/      Phase 1
    health/         Phase 2  (company / team / repo views)
    improve/        Phase 3
    admin/          Phase 1+ (connections, jobs, policies, rule packs, usage)
```

A lens may import `ui/`, `api/` and its own files only.

## Lenses

### Inventory (Phase 1)

- Table of all repos: name, namespace/org, platform, owner (`CODEOWNERS`, `claimed`, no default or unknown), tech tags, archetype, last changed, open PRs, archived, CODEOWNERS present, level (Phase 2+), migration status (Phase 4).
- Facets on every column; saved views in the URL. CSV export.
- The table scrolls in its own box (window height below the app header, both directions): the header row and the pin and name columns stay in view; long names end in an ellipsis with the full name as a tooltip. Other long or wide tables use the same box (`ui/ScrollTable.tsx`).
- **Unowned** and **inferred-only** quick filters: finding owners is a Phase 1 outcome. Manual claims leave the no-team view immediately; a team claim appears in that team's repo list.

### Health (Phase 2)

- **Company:** repos per level (stacked bar), % at each level, trend line with rule-pack-version markers,
  health signal tiles (no CODEOWNERS, quiet > N days, no deploy signal).
- **Team:** same for the team's repos, plus "what's working" (topics adopted by teams at higher
  levels, with contacts) and improvements in progress ("AGENTS.md: in progress by <assignee>"). No
  ranking tables, no "worst teams" views ([ADR-0015](../adr/0015-visibility-and-canonical-scoring.md)).
- **Repo:** each check: status, reason, evidence; judgment details (criteria, quotes, model);
  ownership claims; facts with sources and timestamps; history; assignee per open suggestion.

### Improve (Phase 3)

See [improve flow](improve-flow.md). Before the first on-behalf-of proposal, the lens shows a **link
GitHub Copilot** step: it shows the device code and verification link from
`POST /api/v1/me/model-login`, then polls `GET /api/v1/me/model-login` until the state is `linked`
(states: not linked, pending, linked, expired). The engineer can unlink it from the same place.

### Migration (removed)

The web app has no Migration page: Footing is about repositories and their health, on GitHub and Azure DevOps
alike. The API keeps `GET /api/v1/migration` (the Azure DevOps repos with project, last change and owner) for
scripts and the CSV export.

### Admin

Connections (create, test, discover now), jobs (queue, failures, retry), agent runs (Propose: status,
owner, definition, errors, usage), rule packs (versions, active, calibration report), policies, deploy
sources (tokens, overlap rate, conflicts), usage and cost (Judge and Propose agent runs).

## Language and tone

Copy follows the brief: "opportunities", "suggestions", "your team's settings". No red "failing"
banners on team pages; check-level status uses neutral colors with icons. Each check shows *why it
matters* inline (from the topic summary).

## Accessibility

WCAG 2.2 AA: keyboard navigable, charts have table equivalents, color never the only signal. A scrolling table
box is a labelled region that takes focus, so the arrow keys scroll it.
