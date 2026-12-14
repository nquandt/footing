# Roadmap

Status: **Proposed** · Each phase has exit criteria; the next starts when they're met and the rule-pack owners
agree.

## Phase 0: Specs (this PR)

Docs, ADRs, specs, roadmap, open questions. Send the [Agent Run API spec](specs/agent-run-api.md) to
the platform team (first draft of their ADR 0013) and give feedback on their ADR 0013. Exit: PR
reviewed; ADRs accepted or amended; answers to the blocking [open questions](open-questions.md)
(marked **B0**).

## Phase 0.5: Local-first skeleton

Decided 2026-12-08: see results on real repos before anything is deployed. Runs on a laptop.

- Monorepo scaffold (Bun workspaces, TS project refs, Biome, dependency-cruiser layer rules, `bun test`).
- `domain`, `ports`, `store-sqlite` (migrations), `queue-inprocess`, `secrets-env`, `identity-dev`.
- GitHub connector and ADO connector: `repos.list` and `content.read`, PAT auth for local use.
- Analyzers `files`, `tech-detect`, `codeowners`; first deterministic checks (`agents-md.present`,
  `codeowners.present`, `activity.recent-change`) in a draft `footing-core` pack.
- CLI: `footing discover`, `footing assess`, `footing report`. Server on localhost with `/healthz` and
  `/api/v1/repos`; web inventory table.
- Test repos: small dummy apps in one GitHub account and one ADO project, with varied health.

Exit: on a laptop, Footing lists and assesses the test repos of one GitHub account and one ADO project, and the
results show in the web table.

Added 2026-12-08: the full web app over the local store, ahead of its phases, so the data can be seen: Health
(company and namespace views, repo page), Inventory (facets in the URL, CSV), Improve (read-only: opportunities
and topic text; drafting waits for Phase 3), Migration (the Azure DevOps list; status tracking waits for Phase 4)
and Admin (read-only). Read endpoints in [api.md](specs/api.md); `bun run demo` builds a demo database.

## Phase 0.6: Walking skeleton on Azure

- Infra: `main.bicep` deploying server with Litestream and Container Apps auth into the existing RG;
  GitHub App auth for the connector. Done 2026-12-08: `auth.type: app` reads as an installation of "Footing
  Reader", its key a non-exportable Key Vault key that signs the App JWT ([deploy](deploy.md#github-app)).
- Spike results recorded as ADR amendments: Litestream + MI on Blob; a Foundry structured-output
  call from the server via managed identity; a Container Apps Job started from a Storage queue.

Exit: a signed-in user sees the live repo list of one GitHub org on Azure; the server restarts and
restores from Litestream with no data loss.

## Phase 1: Inventory and basic health

- GitHub connector complete for collection capabilities; ADO connector (`repos.list`, `content.read`,
  `history.read`, `pulls.read`, `teams.read`).
- Runner as Container Apps Job with Storage queue; collect job; analyzers: `files`, `tech-detect`,
  `archetype`, `codeowners`.
- Ownership chain (`manual`, `codeowners`, `platform-teams`, `contributors`); teams and people merge.
- Inventory lens complete (owner confidence, unowned filter, tech tags, CODEOWNERS present, last
  changed, CSV). Admin: connections, jobs.

Exit: every repo in the connected GitHub orgs and ADO orgs listed with owner (or `unowned`), tech tags,
CODEOWNERS presence and last changed date; "unowned repos" list shared with the rule-pack owners.

## Phase 2: Level 1 agent readiness

Build plan for Phases 2 and 3 on Sand and Agent Plane, slices and owner decisions:
[plans/phase-2-3-build-plan.md](plans/phase-2-3-build-plan.md) (2026-12-09).

- Rule engine + `footing-core@0.1.0` (agents-md.present, agents-md.accurate, codeowners.*,
  activity.*); `footing rules lint|calibrate|publish|activate`.
- `agent-tasks` judge (`footing-judge`) as an Agent Plane run (no direct model call; 2026-12-09),
  in the assess process with concurrency 10 and a daily run cap; `agents-md-grader` skill + rubric + calibration
  set (≥ 10 labelled examples from real repos). Needs Agent Plane's `/v1/runs` and the agent `footing`
  ([ADR-0018](adr/0018-run-definition-and-owner-judge-direct-call.md), amended 2026-12-09).
- Health lens: company, team, repo views; trend.
- Backlog candidates: archive candidates, single-contributor risk.

Exit: first company and team snapshot published; calibration agreement ≥ 0.85; the rule-pack owners reviewed a sample
of 20 judgments.

## Phase 3: Guided fix (first teams)

Decided 2026-12-11 ([ADR-0018 amendment](adr/0018-run-definition-and-owner-judge-direct-call.md#amendment-2026-12-11-an-engineers-draft-is-the-engineers-work)): a Draft that an engineer starts is the engineer's work, an
on-behalf-of Agent Plane run in the engineer's Sand context with the engineer's inference, and the PR is a draft PR
opened as the engineer. The Judge stays service work of the agent `footing`. Footing builds no pi host and no
Copilot or GitHub login flow; the run owner stays a parameter (`agent.propose.owner`).

- Topics + skills: `agents-md-author`, `codeowners-author`; personas `author` (Git read) and `publish` (push
  `footing/…` branches, draft PRs) of the agent `footing`.
- Shared proposal checks for the CLI and the server (`checkProposal`, `checkPushedTree` in `@footing/rules`).
- Server propose task: `agent_runs` and `proposals` tables, poller, limits (5 at once, 10 per repo per day, expiry
  after 14 days); apply run → draft PR with the `Generated-by` trailer; the pushed tree is checked against the
  approved files.
- Improve lens: Draft (with notes for `draft-with-input` topics), proposal page (status, diff, explanation, still to
  do, validation), apply; suggestion states and assignee; PR tracking (poll) moves suggestions to done or declined.
- Policy: team opt-in (`drafts`), snooze / won't adopt.
- UI: filters, search, sort, sticky headers, empty and loading states, clear errors, light and dark themes.
- Security review + prompt-injection fixture repo and tests (exit criterion).
- Platform: Agent Plane runs on behalf of a person (R-7) gates Draft on the deployment; Sand S7 (read-only
  per-sandbox repo list) hardens it. Azure DevOps drafts follow GitHub.
- CLI: `footing assess .`, `footing skill install|run`.

Exit: 3–5 volunteer teams opened PRs through the flow; merged/declined feedback collected; no unreviewed
change reached any repo.

## Phase 4: Wider health and level 2

- Level 2 checks: skills, MCP configs, architecture docs.
- Deploy events (push endpoint + Azure Pipelines template), `deploy.*` facts; Azure Pipelines pull
  source if push adoption is low.
- Dependency drift (`deps.*`), migration lens (ADO → GitHub).
- Backlog candidates: merge-to-deploy, EOL runtimes, security tooling, CI basics, stale PRs.

## Phase 5+

Levels 3–4, skills registry distribution, opt-in maintenance bot
([sketch](specs/maintenance-bot.md)), project-level view, software-factory readiness. SQLite only (decided
2026-12-14): no move to Postgres.
