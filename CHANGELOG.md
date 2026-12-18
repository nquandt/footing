# Changelog

Footing's releases. A release is a tag `v<version>` (the version in `package.json`); the POC deploys it
([deploy](docs/deploy.md#the-poc)). Rule packs have their own tags, `rulepacks/<id>/v<version>`.

## Unreleased

## 0.15.0

- Web: Improve has the layout of the agreed draft. The practices are a list on the left, most repos first. The chosen practice is on the right: its title and effort, the repos that could adopt it (with the bulk bar), then "About this practice". The Sort choice orders the repos.
- Web: the repository page follows the Understand path. A breadcrumb shows Organization › Team › repository, and a list on the left shows the team's repositories with the open checks of each (the team you came from, `?team=`, else the repo's first team). "At its goal" no longer breaks into narrow lines.
- Web: the header has the two paths of the agreed draft, Understand and Improve, then Guide and CLI. Understand opens Home and stays marked on the organization, team, repo list and repository pages (their addresses do not change). One search box in the header finds a repository, a team or a practice (arrow keys and Enter, or a click).
## 0.14.0

- Dev: `bun run dev` and `bun run demo` show the app again. The dev server has no hot reload: Bun's HMR bundle loaded the router out of order, and the page was blank (`Cannot read properties of null (reading 'replaceRouteChunk')`). Production is not changed.
- Web: the Migration page is gone; the app is about repositories and their health. `GET /api/v1/migration` stays.
- Web: the repository page has Snooze 30 days and Won't adopt (with a reason) on each open opportunity, the same as Improve. First step of the Understand and Improve screens (`docs/design/screens/2026-12-17-understand-improve/`).
- Web: Improve acts on many repositories at once. Select rows of a practice (or all), then Draft, Snooze 30 days or Won't adopt (one reason for all). A bulk Draft asks once more before it starts the agent runs. Footing makes one call per repository and reports what was done, what failed and what was left out (and why).
- Web: the repository page shows the health per rule pack (the main pack and each team pack: level, pass and open counts). The checks of the chosen pack have the filter Open, Pass or All. Each check opens to its evidence, why it matters, and, when open, Draft, Snooze and Won't adopt.

## 0.13.1

- A Draft takes no required notes: the notes box is optional for every practice. With no notes, the agent uses what it finds in the repository; for a practice that needs the team's input (for example CODEOWNERS), it asks the engineer, or says what is missing. The engineer's answers are kept with the Draft (`answers` in the proposal API) and count like the notes in the checks: a CODEOWNERS owner that a person answered is valid. The local CLI (`footing propose`) still needs `--notes` for these practices, because it cannot ask.
- `footing-core` 0.3.0-draft.4: the `codeowners-author` skill (0.2.0) asks for the default owner when the notes do not name one.
## 0.13.0

- Engine 0.4: `file-exists` takes `expect: absent` (pass when no file matches, for example a committed personal agent settings file) and `minBytes` (a smaller file is a stub and counts as missing: `too_small`). Its `with` keys are strict. The `files` analyzer (0.4.0) records `files.sizes`. `footing-core` 0.3.0-draft.3 needs engine 0.4 and has no other change.
- An example team pack, `examples/rulepacks/agent-ready-team`, and a guide, `docs/guides/team-rule-packs.md`: root context files with content, a security policy with a private channel, no personal agent settings in git. It is not bundled.
- Team packs: `teams[].packs` names a team's own rule packs. `footing assess` evaluates a team pack only for the repositories the team owns (CODEOWNERS default owners or `repos` patterns) and stores it as a `policy` assessment; the canonical level, the history and the suggestions do not change. `footing assess <path>` prints the team view, and `GET /api/v1/repos/{id}` gives `teamViews`. A config with a team pack that is not loaded, or with no canonical pack, is refused.
- `footing pack preview <dir> [--team <id>]`: evaluate a rule pack over the stored snapshots, with no collect and no write. It prints the level of each repository and, for each check, the count of each result.

## 0.12.2

- A Draft question with sub-questions or form fields shows each part: one sub-question shows as the question with its options; several parts show one answer box (or choice) each, and `:answer` takes `answers` (one for each part, in order). Before, Footing showed the joined text with no options. Found in the POC test of the questions.

## 0.12.1

- The Draft page links to the Sand session of its run ("Watch the agent in Sand"), when the agent host gives the link (Agent Plane `session.url`). The proposal keeps the https link of its last run (`sessionUrl`). This is the first step of the embedded session view.

## 0.12.0

- The Draft agent can ask the engineer (Agent Plane `questions.owner`, on-behalf-of Drafts only). The Draft then shows "The agent waits for your answer" with the question, its options and a text box; the person who started the Draft answers (`POST /api/v1/proposals/{id}:answer`) and the same run goes on. The Draft waits up to 7 days; while it waits, Footing does not give up on the run at its deadline. Without the feature, the agent decides as before.
- The author instructions have a "Questions" section: ask only when the answer changes the files, once and early, never for secrets.
- The agent-run contract has the run's `questions` (route and open questions), the client methods `questions` and `answer`, and the codes `invalid_answer`, `not_open` and `unanswered`. The fake host can script a question (`ask`).

## 0.11.0

- A Draft can start from any finding, not only from `agents-md` and `codeowners` (ADR-0022 amendment 2). A topic's `proposalPaths` are now an optional limit: without them, the agent chooses the files, and Footing keeps its checks (text, size, count, secrets) and never writes CI definitions, CODEOWNERS or `.gitmodules`. `footing propose` follows the same rules.
- The author run gets each check's evidence with its reason (`checks[].evidence`).
- The agent can answer "no change" with a reason (`noChange`: `outside-repo`, `already-met`, `no-useful-change`). The Draft is then "No change": it shows why, has nothing to publish, and the engineer can draft again with notes.
- A practice fixed outside the repository still has no Draft; the refusal now says why.
- The propose task is `footing-proposer@1.1.0` (additive input and output fields).
- A Draft is verified before approval: the pack's deterministic checks run at the base commit and again with the Draft's files over it. The Draft page shows, per check, improved, regressed, unresolved or unchanged, and one result (resolves the finding, partly, does not, makes a check worse). Judged checks show "not checked" for now. A passing result is not approval: only "Open draft pull request" publishes.

## 0.10.3

- Two Footing CLI runs at the same time in one repository no longer fail with "database is locked".

## 0.10.2

- The GitHub App installation token asks for Pull requests: read too, so Footing can read the state of its draft pull requests (before, every token had Contents and Metadata only, and each read got 403). An App without that permission still gets a token for Contents and Metadata.
- A failed read of a pull request state (for example a 403) waits `prPollMinutes` before the next read; before, the poller sent it again at each tick (about every 2 seconds).
- docs/deploy.md: the GitHub App needs Pull requests: Read-only too (Footing reads the state of its draft pull requests).

## 0.10.1

- The deploy takes `store.url` also from the environment variable `FOOTING_STORE_URL` when the profile has no `store`; the POC workflow passes the secret `FOOTING_STORE_URL` (docs/deploy.md, "The sqliteless store").

## 0.10.0

### Added

- A second store: sqliteless over Hrana (`packages/adapters/store-libsql`, `@libsql/client/web`), selected by
  `FOOTING_DB_URL` and `FOOTING_DB_TOKEN` (docs/specs/storage.md, "The sqliteless store"). The SQLite file with
  Litestream stays the default and does not change. With the URL set, the server starts no handoff and no Litestream;
  it does not start when a file-store setting (`FOOTING_STORE__PATH`, `FOOTING_DB_REPLICA_*`, `LITESTREAM_REPLICA_URL`)
  is set too. A reset connection or a 502/503/504 of the service answers 503 with `Retry-After`. The same migrations;
  the inventory is one request; the proposal list reads its runs in one query (also on the file store).
- The deploy can run Footing on sqliteless: the optional profile field `store: { "url": "https://<host>/<db>/" }`
  (HTTPS, no credentials, query or fragment, a path that ends with `/`; a token field is refused). The token comes only
  from the environment variable `FOOTING_DB_TOKEN` (the release workflow: the secret `FOOTING_DB_TOKEN` of the
  environment, for the Deploy step only); with `store` and no token the deploy stops with exit 2. The app then gets the
  secret `footing-db-token`, `FOOTING_DB_URL` and `FOOTING_DB_TOKEN`, and no Litestream or replica variables, no
  storage key and no data volume. The storage account stays (the CLI release, and the Litestream copy for a rollback).
  A profile without `store` sends the same parameters as before (docs/deploy.md, "The sqliteless store").
- CI: the job `test-sqliteless` runs the tests again on a sqliteless server (`FOOTING_TEST_SQLITELESS_URL`).

### Upgrade

A deployment that keeps the file store needs nothing. To move one to sqliteless (docs/deploy.md, "Move a deployment
to sqliteless"):

1. Stop Footing (deactivate its active revision): the writer does its last sync to Blob Storage at the stop.
2. Get the current database: `litestream restore -o footing.db abs://<storage account>@litestream/footing-handoff`
   (Litestream 0.5, with a key of the storage account in `LITESTREAM_AZURE_ACCOUNT_KEY`).
3. Import it into the Footing database of sqliteless with `warden import` (the sqliteless README has the arguments).
4. Set the secret `FOOTING_DB_TOKEN` in the environment of the deploy, and add
   `"store": { "url": "https://<host>/footing/" }` to the profile.
5. Deploy, then check `GET /healthz` and the start line (`store: sqliteless https://<host>/footing/`).

Rollback: remove `store` from the profile and deploy. The file store restores its last copy from Blob Storage (the one
of step 1): the writes made on sqliteless are not in it.

## 0.9.0

### Changed

- Store: the Litestream 0.3.13 sidecar is gone. The server uses the store handoff library of Sand and Orchestra
  (Litestream 0.5.18, a Blob lease for one writer, a write gate, the last sync at a stop, a handover record). A
  restart no longer loses the writes after the last sync. Tested on real Azure Blob Storage
  (`scripts/handoff-litestream.ts`).

### Upgrade

- The server replaces the Litestream sidecar with the handoff library. On the first deploy, the server imports the old
  Litestream 0.3 replica once, checks its integrity, and writes to `footing-handoff`; keep the old replica path.

## 0.8.1

- Updates (major versions, were held in 0.8.0): hono 5.0.1 and TypeScript 7.0.2. No code change was necessary. Litestream
  stays on 0.3 (the replica's auth changes; deploy guide, "Not yet").
- Fix: the dependency rules are checked again. With TypeScript 7.0.2, dependency-cruiser 18.9 (it needs TypeScript
  7.1) cruised 0 modules and `bun run lint:deps` passed; it now parses with swc (`@swc/core`, `parser: "swc"`; 228
  modules), and `scripts/lint-deps.ts` fails the step when dependency-cruiser reports an environment issue, cruises
  0 modules or leaves out a source file of `apps/` or `packages/`.
- Docs: SQLite only, decided 2026-12-14. No move to Postgres; for SQLite beyond one file, see nquandt/sqliteless.

## 0.8.0

- Updates: Bun 1.4.5 (CI, deploy, image `oven/bun:1.4.5`), hono 4.13.26, @tanstack/react-router 1.171.0, Biome 2.6.11
  (its new formatting of union types in three files). Held: TypeScript 7 and hono 5 (major versions), Litestream 0.5
  (the replica's auth changes; deploy guide, "Not yet").
- Dependabot (`.github/dependabot.yml`): Bun packages weekly, the Dockerfile's images and the GitHub Actions monthly,
  as the platform proposes for each product.
- Dead code removed: `RUNNERS` (the CLI's runner list; `runnerName` checks the names itself), `SUGGESTION_STATES`,
  `SET_ASIDE_STATES` and `MeDto` had no reader.
- Fix (Agent Plane 0.10): `GET /v1/version` requires Agent Plane `>=0.10.0` when Drafts run as the engineer
  (`agent.propose.owner: on-behalf-of`, the default; a run for a person is in Agent Plane 0.10.0), else `>=0.8.0`.
  A Draft that Sand refuses with `grant_required` or `policy_required` says what to do; `unsupported_feature` names
  Agent Plane 0.10.0. The proposed registry file `docs/agents/footing/footing.yaml` gives `author` and `publish` their
  `repositories` list, as the agents registry has it (Agent Plane refuses a run for a person without one).
- Contract: the run error codes of a run for a person (`grant_required`, `login_required`, `policy_required`,
  `forbidden`; Agent Plane 0.10.0) are in `RUN_ERROR_CODES`, `ERROR_CODES` and the spec's table.
- Docs: README "Compatibility": what Footing needs from Agent Plane, Sand, Switchboard and Orchestra.
- Docs: README, AGENTS.md, the architecture overview and the deploy guide match the code: no "proof of concept (0.3)"
  status, Drafts and the local runs are built, the web app's lenses as the navigation has them, no stateless runner,
  the CLI commands and adapters as they are. `footing --help` names `propose --force`; the unused `no-branch` flag
  is removed from the local flags.
- Fix: fewer git processes in `footing judge`, `footing propose` and the local connector, and none that blocks: the
  local connector reads the branch, the head and the last commit with two git processes at once (was three, one at a
  time, with `execFileSync`); `localRepo` uses three at once (was five, one at a time); propose reads the staged change
  with one `git diff --cached --raw` (was two) and runs the diff and the index of HEAD at once. A judge test runs 11 git
  processes (was 21), the author's propose test 22 (was 37). On a busy Windows computer a git process costs 100 ms to
  1.5 s, so the tests of these commands passed their 5 s. The tests make their git history before they start and set
  `maintenance.auto false`.
- Tests: no test starts a git process, so a busy computer cannot push one past its 5 s. The refusals and paths of
  `footing judge` and `footing propose` run over a fake git (`apps/cli/test/fake-git.ts`, behind the `exec` seam;
  two new cases: a diff that does not apply, a change with no kept file); three commands run real git end to end when
  the file loads, each in its own copy of one repository, and their tests check what they left. The judge-in-assess
  tests and `test/e2e.test.ts` use the local connector's new `localGit` seam; each test has its own checkout. In the
  CLI: the local connector asks git through `localGit`, and `judge`/`propose` hand it the answers `localRepo` already
  has (the assessment starts no git process); propose commits the kept files with `git commit -- <paths>` (no
  `git reset`), takes the stat from the checked diff, and removes the worktree and the unused branch at once
  (`update-ref -d`). The author's real propose run and its checks start 19 git processes (was 24), the real
  judge run 8 (was 12).

## 0.7.1

- POC images: `ghcr.io/nquandt/footing` in the GitHub Container Registry, not Azure Container Registry (ADR-0023).
  The image job pushes with the workflow's token; the Bicep template has no registry and no AcrPull role; the deploy
  deletes no images and the container app pulls with no credential (the package is public).

## 0.7.0

- Ownership: contributors can claim repos without a CODEOWNERS default owner for themselves or one of their teams.
  Claims are audited and retained across releases and admin reassignment; CODEOWNERS defaults take precedence.
  Claimants and members of claiming teams are opted in to other Drafts. **Claim and draft CODEOWNERS** starts the
  existing CODEOWNERS Draft without team opt-in and remembers the person's handle per platform. The repo page,
  Improve lens and inventory no-team view now expose the ownership flow.
- POC: the short-term `footing-test` team (0.6.2) is removed; the test repos are unowned until someone claims them.

## 0.6.2

- POC config: the team `footing-test` owns the footing-test repos (GitHub and Azure DevOps) and opts in to drafts, so the Draft button shows on them.

## 0.6.1

- Fix (image): 0.6.0 did not start ("Cannot find module '@footing/agent-run-contract'"): apps/server had the package as a dev dependency, and the image installs with `--production`. It is now a dependency. The new test `test/production-deps.test.ts` fails when the server, or a workspace package that it uses, imports a package that is not in its `dependencies` or `optionalDependencies`.

## 0.6.0

- Deploy: an optional `agentPlaneIdentityId` attaches a separate user-assigned identity for Agent Plane calls and sets
  `FOOTING_AGENT_PLANE_CLIENT_ID`; the POC prefers it and falls back to `FOOTING_ID_CLIENT_ID` when it is unset.

## 0.5.0 (2026-12-11)

The `footing` CLI on the developer's computer: `judge` and `propose` with the worktree or Docker runner, and the CLI
release served by the deployment (install page, download tickets, `footing update`).

- CLI: `--runner docker` for `footing judge`/`propose` ([ADR-0022 amendment 1](docs/adr/0022-local-judge-and-propose.md#amendment-1-2026-12-11-a-docker-runner-proposal-paths-notes-judge-concurrency);
  [local runs](docs/specs/local-runs.md#runner-docker)): Copilot in a hardened local container (`--read-only`,
  `--cap-drop=ALL`, `no-new-privileges`, `--pull=never`, a tmpfs `/tmp`, no logs, a kill timeout), from an image
  built once from an embedded Dockerfile (base by digest, Copilot CLI 1.0.125). The repository is mounted
  read-only; the output tools run inside as an embedded Node script, so runs stay typed; the prompt goes on stdin;
  the container is removed on failure, cancel and the end. Credentials: `footing login --runner docker` (device
  code, into the volume `footing-copilot-auth`) or `COPILOT_GITHUB_TOKEN` passed by name; tokens are redacted from
  errors. `worktree` stays the default (`FOOTING_RUNNER` to change it); `footing doctor` checks both runners.
- CLI: `footing propose` commits only a topic's new `proposalPaths` (refused without them; no `.`/`..`/`.git`
  parts, regular files only, no case-only clash with HEAD), after text checks (64 KiB, UTF-8, no control
  characters, a final new line) and `git apply --check` against HEAD. `remedy: draft-with-input` needs `--notes`;
  for `codeowners` they must name the default owner, and every owner must come from them or the existing
  CODEOWNERS. `--patch <file>` writes the commit as a patch too. The `author` output has an optional
  `files[].content` (a file's text, for a read-only copy).
- CLI: `footing judge` runs at most 3 runs at once, shows progress on stderr, cancels cleanly on Ctrl-C (exit 130,
  no worktree or container left), and prints the full report (deterministic and judged checks, level).
- Rule pack `footing-core` 0.3.0-draft.2: `proposalPaths` for `agents-md` and `codeowners`; `codeowners` is
  `draft-with-input`; new skills `agents-md-author` and `codeowners-author`.
- Fix: the compiled CLI opens its store (the SQL migrations are embedded, `migrations.generated.ts`); before, a
  standalone `footing judge` failed with "no such file ... migrations".
- The CLI release ([deploy](docs/deploy.md#the-cli-release)): a release builds standalone `footing` programs for
  windows-x64, linux-x64, darwin-arm64 and darwin-x64 (`scripts/build-cli.ts`, `bun build --compile --target`, with
  `SHA256SUMS` and `manifest.json`). The release workflow's new job `cli` (after `image`, before `deploy`) uploads them
  to the private Blob container `cli` as `<version>/` and points `latest.json` at them, signed in with OIDC (no
  account key), and attaches them to the GitHub release; a failed upload stops the deploy. Not in the image.
- Server: `GET /api/v1/cli` (the latest release), `GET /api/v1/cli/<version>/<file>` (streamed from Blob storage with
  footing-id's token) and `POST /api/v1/cli/<version>/<file>/ticket`, for anyone with a Footing role; only the known
  files of a valid version reach the store. `GET /cli/download?ticket=` serves one file for 10 minutes without
  sign-in, for a terminal command; Easy Auth now lets that one path through ([api](docs/specs/api.md#the-cli-release)).
- Web: the page **CLI** (`/cli`): a one-line install command per system (PowerShell or `curl`; it checks the SHA-256
  before it installs), the download and the hash, the prerequisites and a quick start of `judge` and `propose`.
- CLI: `footing update [--url <address>]` compares with a deployed Footing's `GET /v1/version` (exit 0 the same, 10
  different) and points to its install page; the CLI has no sign-in to Footing, so it does not download.
- Infra: the base deploy makes the container `cli` with Storage Blob Data Reader for footing-id and, with
  `FOOTING_CLI_UPLOADER_PRINCIPAL_ID` (profile `cliUploaderPrincipalId`), Storage Blob Data Contributor for the
  release's deploy app, both on the container only. The app gets `FOOTING_CLI_ACCOUNT` and `FOOTING_CLI_CONTAINER`.
  **Before the next release:** run the base deploy once with the uploader (docs/deploy.md, "One-time grant").
- CLI: `footing judge <path>` and `footing propose <path> --practice <topic>` run Footing's judge and a new author
  agent on the developer's computer, for any git checkout (GitHub, Azure DevOps, another remote or none), with no
  server, config, Agent Plane or Azure ([ADR-0022](docs/adr/0022-local-judge-and-propose.md), Proposed;
  [local runs](docs/specs/local-runs.md)). A local Agent Run host (`packages/adapters/agent-run-local`) serves the
  same typed runs (schemas, output tools over MCP, partial outputs, hints) with the GitHub Copilot CLI as the agent,
  signed in as the developer, in a git worktree (`--runner worktree`; `sand` is reserved). `judge` saves
  `judge.md`/`judgments.json` under `~/.footing/runs/`; `propose` commits the change on a new branch
  `footing/<topic>-<id>` without touching the checkout, with optional `--push` and `--pr` (gh). Also `footing doctor`,
  `footing login` and `footing --version`. New persona `author` in `docs/agents/footing` (to register in the agents
  repository). The agent definitions and the bundled rule packs are embedded in the CLI (`bun run embed`), so
  `bun build --compile` gives a standalone binary.

## 0.4.0 (2026-12-11)

Footing on the platform dashboard: `GET /v1/version`, deploy registration and live status; long tables that keep
their bearings.

- Docs: no real IDs or work context in the docs: the proposed `footing` agent definition and its README use a
  placeholder for footing-id's client ID; the test-repos README and the platform report no longer name the Azure
  DevOps organization, its board or the platform's resource groups; dated "owner decision" notes read "decided".
- `GET /v1/version` (no sign-in, like `/healthz`): `{ version, api, requires }`, the shape of the platform's other
  products. `version` is the image tag without the `v` (`0.4.0`; locally the version in `package.json`), `api` is 1,
  and `requires` is `{ agentplane: { version: ">=0.8.0", api: 1 } }` with an `http` agent client, else `{}`. Easy Auth
  excludes `/v1/version` next to `/healthz` (infra/main.bicep). `/healthz` is unchanged.
- Optional: Footing on the platform dashboard (nquandt/platform ADR 0009), as Sand, Switchboard, Agent Plane and
  Orchestra are. The deploy workflow registers each deploy (`apps/server/src/vendor/platform-status.ts register`)
  when the `poc` environment has `PLATFORM_DASHBOARD_URL` (and `PLATFORM_DASHBOARD_AUDIENCE`); the step never fails
  a deploy. With `PLATFORM_STATUS_KEY` and `PLATFORM_DASHBOARD_IDS` the server answers the dashboard's live status
  over iroh (`apps/server/src/status.ts`; checks: rule packs, the judge's Agent Plane, the schedule; it calls no
  other product). `@number0/iroh` 1.2.0 is an optional dependency of the server; without it the status is off. The
  deploy passes the key as the Container Apps secret `platform-status-key` (docs/deploy.md, "The platform dashboard").
- Docs: brought up to date with 0.3.0 and the public repository: status 0.3 in the README and AGENTS.md; API spec
  no longer says roles are unchecked; config example uses the real `identity` keys; ADR-0010, ADR-0015 and ADR-0021
  amended (access by app role or allow list, Key Vault App key, tag-only `poc` environment); a manual redeploy runs
  from the tag (`--ref v<version>`); the federated credential is `footing-poc-public`; the architecture overview says
  what is built; broken links fixed (roadmap, improve flow).
- Web: long and wide tables keep their bearings. The Repos table scrolls inside its own box (as tall as the window
  below the app header, scrolling both ways): its header row stays on top and the pin and repository columns stay
  on the left, with opaque backgrounds in light and dark and on row hover. Long repository names end in an
  ellipsis; the full name is in the tooltip. The same box (`ui/ScrollTable.tsx`) holds the long tables on
  Organization (teams, namespaces), Improve, Migration, the repo page (facts, collect jobs) and Admin
  (connections, collect jobs, usage, rule pack checks). The box is a labelled region you can focus and scroll
  with the arrow keys; the tables are unchanged for screen readers.

## 0.3.0 (2026-12-10)

The first release from the public repository: access by app role only, and fixes from a security review.

### Security

Fixes from a security review before the repository goes public.

- **Signing in no longer gives a role.** Easy Auth lets in anyone of the tenant with a token for the sign-in app.
  Before, every principal with an `oid` was viewer and contributor, app-only tokens included. Now a person's roles
  come from the sign-in app's app roles (`Footing.Viewer`, `Footing.Contributor`, `Footing.Admin`) or from new
  config allow lists: `identity.allowedPrincipals` (Entra object ids) and `identity.allowedGroups` (Entra group ids)
  give viewer and contributor. `identity.allowAnyTenantUser` (default `false`) brings back the old rule for people.
  `/api/*` answers `403` to a principal with no role.
- **App-only tokens are refused on `/api/*`.** A token with `idtyp: app`, or with a client claim (`azp`/`appid`)
  and no delegated `scp`, gets no role on the person API, whatever app roles it holds. Services call only
  `/hooks/*`, which keeps its own check (`allowedCallers`, `Footing.Webhook`).
- **The admin endpoints need the admin role.** `/api/v1/admin/connections`, `/api/v1/admin/jobs` and
  `/api/v1/admin/usage` answered every signed-in person; now `403` without admin.
- **Admin by object id.** `identity.admins` (`FOOTING_ADMINS`) takes Entra object ids. A UPN still works in this
  release, matched to `preferred_username` or `upn` only (no longer `email` or the principal name header), and the
  server warns at startup; the next release drops it. `scripts/deploy.ts` accepts object ids and UPNs.
- **Errors don't reach clients.** A `500` answers `Internal error` with a request id (`requestId`, header
  `x-request-id`); the message and stack go to the log under that id.
- **The webhook body limit holds while reading.** `/hooks/agent-runs` refuses a `Content-Length` over 64 KiB before
  reading and stops reading once the body passes 64 KiB (`413`), instead of reading the whole body first.

Upgrade (operator steps; [deploy](docs/deploy.md#who-can-use-footing)):

1. Decide who may use Footing before you deploy this release: without an app role or an allow list, a person gets
   `403`. The POC's sign-in app has the three app roles, and its config sets `allowAnyTenantUser: false`.
2. Entra (an owner of the sign-in app): add the app roles `Footing.Viewer`, `Footing.Contributor` and `Footing.Admin`
   (allowed member types: users/groups) and assign people or groups. Or list them in `identity.allowedPrincipals` /
   `identity.allowedGroups` (groups need the `groups` claim). Then remove `allowAnyTenantUser`.
3. Optional (Entra): turn on "Assignment required" (`appRoleAssignmentRequired`) on the sign-in app's enterprise app,
   so people without an assignment can't sign in at all.
4. Admins: set `FOOTING_ADMINS` (the deploy profile's `admins`) to Entra object ids (`az ad user show --id <upn>
   --query id -o tsv`), or assign `Footing.Admin`. UPNs work in this release with a startup warning.
5. After the deploy, check the log for `warning: identity` lines and that `/api/v1/admin/*` is `403` for a non-admin.

## 0.2.0 (2026-12-09)

Another organization can deploy Footing without a fork ([deploy](docs/deploy.md)).

- **The config is no longer in the image.** The deploy reads the Footing config file the profile names
  (`footingConfig`), checks it with Footing's loader, and gives it to the container app as the secret
  `footing-config`, mounted at `/etc/footing/footing.config.yaml` (`FOOTING_CONFIG`). The image has no
  `FOOTING_CONFIG` and no `deploy/poc/` (`.dockerignore`). `FOOTING_CONFIG_SHA256` makes a changed config a new
  revision.
- **`scripts/deploy.ts` has no POC defaults.** Every deployment-specific value comes from a profile (`--profile
  <file>`; `--config` still works), a flag or an environment variable: resource group, region, tenant, sign-in app,
  config file, admins, GitHub App ids, Azure DevOps identity, webhook callers. A missing required value stops the
  deploy with a list of what is missing and where to set it. The POC's profile is `deploy/poc/profile.json`; the
  deploy workflow passes it. `--build local` (docker buildx, push to the deployment's registry) is the documented
  path for deployments without CI.
- **`webhookCallerClientIds`** (profile, or `FOOTING_WEBHOOK_CALLER_CLIENT_IDS`) now reaches the Bicep parameter of
  that name (Easy Auth's `allowedApplications`).
- **Rule packs from config.** `agent.judge.rulePacks.repo` (required with `agent.client`) and `.tag` (default
  `rulepacks/{id}/v{version}`) name where the judge reads a pack. Footing sends them in each run's typed input as
  `rulePackRepo` and `rulePackRef`, two new optional fields of the `reader` input schema; the preamble reads the pack
  from them (the agents repository has the same files). The Agent Run contract is unchanged (`input` is the
  persona's), and the conformance suite passes.
- Docs: generic deploy, GitHub App and Easy Auth steps with placeholders and a table of where each value comes from;
  the judge's shared identity with Sand's token audience deny list; one Basic Azure DevOps managed identity shared by
  Sand's Git proxy and Footing's inventory, which may live in another resource group (what Sand supports).
- This changelog.
- **`footing assess --rejudge`** skips the judgment cache lookup for that assessment: each `agent-judgment` check
  that applies goes to a new Agent Plane run, and the new judgments replace the cached ones. The pool and the daily run
  cap apply. It does not collect again (`--force` does; the two combine). In the CLI help, the
  [agent tasks spec](docs/specs/agent-tasks.md#judge-footing-judge), the assessment spec and the README.
- **Git does no background maintenance in a clone:** every git command runs with `maintenance.auto=false` and
  `gc.auto=0`, so a fetch no longer starts `git maintenance run --auto --detach` (on Linux it outlived the command in
  the clone collect deletes next; on Windows it was one more process per fetch).
- Tests: two flaky tests on Windows fixed. The git-cli adapter test and the clone-collect CLI test ran real git over
  the local transport (several processes per command: seconds on Windows, more on a busy machine) inside Bun's
  5-second test limit; the test timed out and Bun stopped its git. Their git work now runs once in an untimed setup
  and the tests check the results. The `@footing/git-cli/testing` fixtures write commits with one `git fast-import`
  into the bare repo (no work tree, no fetch, no push).

**The next POC deploy needs:** the deploy workflow as changed here (it passes `--profile deploy/poc/profile.json` and
runs `bun install`); `deploy/poc/footing.config.yaml` with `agent.judge.rulePacks.repo:
https://github.com/nquandt/footing` (in this change); the agents registry with the new `reader` input schema published
before Footing sends the new fields (an older schema refuses them: `additionalProperties: false`).

## 0.1.3 (2026-12-09)

The judge as an Agent Plane run in the POC (#20).

- The judge is a run of the agent `footing`, persona `reader`, on Agent Plane: Footing sends only the typed input
  `{ rulePackId, repoUrl, branch, ref }` and checks the outputs again; no direct model call (#16, #17).
- The Agent Run contract matches Agent Plane's typed runs; optional run webhooks with an app-only Entra token through
  Easy Auth, signature optional (#17, #18). Registry persona paths are relative to the agent's folder (#19).
- Suggestions in the server (state machine, derived by assess, endpoints, audit events) and the Improve lens (F3.2,
  #15). Engine 0.3 `agent-judgment`, the agents-md rubric and grader skill (#14); judgment cache, usage records, run
  pool, daily run cap (#12); the `agent-run-contract` package and its conformance suite (#13).
- POC: `agent.client` calls Agent Plane as `footing-id` (`FOOTING_ID_CLIENT_ID`); the rule pack tag
  `rulepacks/footing-core/v0.3.0-draft.1`.

## 0.1.2 (2026-12-09)

Azure DevOps read as a managed identity (#11).

- The Azure DevOps connector reads as a managed identity, no PAT (#8); the POC connection `ado-nquandt` reads the
  project `footing-test` as `footing-id` (#9).
- A model-call client with shared managed-identity tokens (#10; later replaced by the agent run).

## 0.1.1 (2026-12-08)

The GitHub App (#6).

- The GitHub connector reads as the GitHub App "Footing Reader", its key a non-exportable key in Key Vault (#4).
- The web app: one centred 1440 px container, larger text, Guide cards in two columns (#5).
- deploy.md: the federated credential subject with ids; replacing an image under a tag (#3).

## 0.1.0 (2026-12-08)

The first POC deploy: Footing in Azure Container Apps in its own resource group (ADR-0021), SQLite with Litestream,
Easy Auth sign-in, the scheduled discover and assess, the POC config, and the local-first inventory and assessment
slice (#1, #2).
