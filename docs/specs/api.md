# Spec: HTTP API

Status: **Draft** · Server: `apps/server` · Contract: `packages/api-contract`

REST + JSON, OpenAPI 3.1 generated from zod schemas (`@hono/zod-openapi`). The web SPA and the CLI use
the generated typed client. Version prefix `/api/v1`; breaking changes get `/api/v2` alongside.

## Conventions

- Auth: Entra via Container Apps auth for `/api/*` ([ADR-0010](../adr/0010-entra-id-identity-port.md));
  bearer tokens for `/api/events/*`; job tokens for `/internal/*`; platform signatures for `/api/webhooks/*`.
- Pagination: cursor (`?cursor=&limit=`, max 200), `{ items, nextCursor }`.
- Filtering: explicit query params, no generic query language.
- Errors: RFC 9457 problem+json.
- Every mutating endpoint writes an `AuditEvent`.

## Open endpoints (no sign-in)

Easy Auth excludes these paths only ([infra/main.bicep](../../infra/main.bicep)); all are read-only. The first two
carry no data; `/cli/download` answers only to a download ticket ([The CLI release](#the-cli-release)).

| Method & path | Answer |
| --- | --- |
| `GET /healthz` | `{ status: "ok", version }`: `version` is `FOOTING_VERSION` as set (the image tag, `v0.4.0`), else `dev`. The liveness and startup probes and the deploy read it. |
| `GET /v1/version` | `{ version, api, requires }`, the shape of the platform's other products (Sand, Agent Plane, Switchboard, Orchestra). `version`: the image tag without the `v` (`0.4.0`), else the version in `package.json`. `api`: the version of this API (`/api/v1`), 1; a breaking change increments it. `requires`: what this version needs from other products; with `agent.client.kind: http` it is `{ agentplane: { version: ">=0.8.0", api: 1 } }`, else `{}`. The platform dashboard reads it (its register step and the compatibility check; nquandt/platform ADR 0009). |

| `GET /cli/download?ticket=<ticket>` | One file of the CLI release, for a terminal command. The ticket is the only permission: the server reads no principal on this path. 401 for a missing, changed or ended ticket. |

## The CLI release

The release workflow builds `footing` for each target and uploads it, with `SHA256SUMS` and `manifest.json`, to the
private Blob container `cli` as `<version>/`; `latest.json` is a copy of the newest manifest
([deploy](../deploy.md#the-cli-release)). The server reads the container with its managed identity and gives the files
to anyone with a Footing role (viewer or more: the `/api/*` rule below). The CLI binary is not secret (the repository
is public and the GitHub release has it too); the sign-in keeps the deployment's own channel to its people.

| Method & path | Answer |
| --- | --- |
| `GET /api/v1/cli` | `{ configured, latest }`: `configured` false when the deployment serves no CLI; `latest` the manifest of `latest.json` (`{ schema: 1, version, commit, builtAt, files: [{ target, name, sha256, size }] }`, `CliManifest` in `packages/api-contract`), null before the first upload. A `latest.json` that is not a manifest is a 500. |
| `GET /api/v1/cli/{version}/{file}` | The file as an attachment; a program has `x-footing-sha256`. `version` is semver without `v`; `file` is one of `footing-windows-x64.exe`, `footing-linux-x64`, `footing-darwin-arm64`, `footing-darwin-x64`, `SHA256SUMS`, `manifest.json`, and a program must be listed in that version's `manifest.json`. Anything else is 404 and never reaches the store: no client path is ever passed through. |
| `POST /api/v1/cli/{version}/{file}/ticket` | 201 `{ path, expiresAt }`: `path` is `/cli/download?ticket=<ticket>`, good for 10 minutes (any number of downloads in that time). The ticket is `<claims>.<HMAC-SHA256>` (version, file, end) sealed with a random key of the server process: the server keeps no list, and a restart or a new revision ends the open tickets (the page makes a new one). |

Settings of the server: `FOOTING_CLI_ACCOUNT` and `FOOTING_CLI_CONTAINER` (the Blob container, read with an Entra
token of `FOOTING_ID_CLIENT_ID`, Storage Blob Data Reader), or `FOOTING_CLI_DIR` (a folder with the same layout: local
runs and tests). Neither: `configured` is false.

`footing update` cannot download: the downloads need the browser's sign-in and the CLI has none to a Footing server.
With `--url <address>` (or `FOOTING_URL`) it compares its version with the open `GET /v1/version` (exit 0 the same,
10 different) and points to the page `/cli`.

## Public endpoints (v1, by phase)

| Method & path | Purpose | Role | Phase |
| --- | --- | --- | --- |
| `GET /api/v1/me` | identity, roles, teams, linked platform authorizations | viewer | 1 |
| `GET /api/v1/repos` | inventory with teams and active manual claims; filters: `connection`, `namespace`, `team`, `owner_confidence`, `archetype`, `tech`, `archived`, `level`, `q` | viewer | 1 |
| `GET /api/v1/repos/{id}` | repo detail: facts summary, ownership claims, latest assessment | viewer | 1 |
| `GET /api/v1/repos/{id}/ownership` | declared CODEOWNERS owners, active manual claim and history, actions, remembered handle and claim-and-draft availability | viewer | 1 |
| `POST /api/v1/repos/{id}:claim` `{ team? }` | claim for the caller or one of their teams when CODEOWNERS has no default owner; `201` with ownership, `403` for non-contributors or a non-member team, `409` when facts are missing, an owner exists or the repo is already claimed | contributor | 1 |
| `POST /api/v1/repos/{id}:release` | end the active claim; writes history and audit event | claimant / team member / admin | 1 |
| `POST /api/v1/repos/{id}:reassign` `{ to: { kind: "person", id, name? } | { kind: "team", id } }` | end the old claim and create the new active claim; admins only | admin | 1 |
| `POST /api/v1/repos/{id}:claim-and-draft` `{ team?, handle, notes? }` | claim (unless already claimed by the caller/team), then start the `codeowners` Draft with default notes `* <handle>`; no team opt-in, but contributor role and daily limit apply; `202` with ownership and proposal | contributor | 1 |
| `GET /api/v1/repos/{id}/assessments` | history | viewer | 2 |
| `GET /api/v1/teams` / `{id}` | teams, owned repos, contacts | viewer | 1 |
| `GET /api/v1/rollups/company` | level distribution, health signals, trend | viewer | 2 |
| `GET /api/v1/rollups/teams/{id}` | team rollup | viewer | 2 |
| `GET /api/v1/rulepacks` / `{id}/{version}` | packs, checks, topics (each with `remedy` and `draftable`: Footing can draft it) | viewer | 2 |
| `GET /api/v1/topics/{id}` | topic content (Learn step) | viewer | 3 |
| `GET /api/v1/repos/{id}/suggestions` | opportunities | viewer | 3 |
| `GET /api/v1/suggestions?state=&topic=&repo=` | opportunities across repos (the Improve lens) | viewer | 3 |
| `POST /api/v1/suggestions/{id}:snooze` · `:wont-adopt` · `:reopen` · `:assign` · `:unassign` | suggestion state; assignee = the person owning the improvement | contributor | 3 |
| `POST /api/v1/repos/{id}/proposals` `{ topicId, notes? }` | start a Draft: an agent run owned per `agent.propose.owner` (`on-behalf-of` the engineer by default). `202` with the proposal; `403 not_opted_in` when no team with `drafts: true` owns the repo and the caller has no manual claim, `429 limit_reached` at the per-repo daily limit, `400` for notes over 2,000 characters (notes are optional for every topic: the agent asks the engineer when it needs input), `409 not_open` when the suggestion is not open, `503 no_agent_host` when the deployment has no agent host | contributor | 3 |
| `GET /api/v1/repos/{id}/drafts` | can the caller start a Draft here: `{ available, reason, detail, owner, remaining }`; manual claims opt in their claimant or team members while CODEOWNERS has no default owner | viewer | 3 |
| `GET /api/v1/proposals` (`?repo=`, `?status=`, `?mine=true`) | proposals, newest first | viewer | 3 |
| `GET /api/v1/proposals/{id}` | status, run status, explanation, files with Footing's diff and reason, files left out, still to do, validation problems, PR | viewer | 3 |
| `GET /api/v1/proposals/{id}/patch` | the validated change as a unified diff, for the local path | viewer | 3 |
| `POST /api/v1/proposals/{id}:apply` | start the apply run: push `<branchPrefix><topic>/<short-id>` (`agent/footing/` on Agent Plane) and open a draft PR as the run's owner | contributor (the requester) | 3 |
| `POST /api/v1/proposals/{id}:discard` | drop a proposal that is not applied; the suggestion opens again | contributor (the requester) | 3 |
| `POST /api/v1/proposals/{id}:answer` `{ questionId, answer }` or `{ questionId, answers }` | answer the author agent's open question (the Draft's `waiting`); the same run goes on. A question with `parts` takes `answers`, one for each part in order. `400 invalid_answer` when the question allows only its options, `409 not_open` when the question is not open any more, `503 agent_unavailable` when the host takes no answers | contributor (the requester) | 3 |
| `GET /api/v1/migration` | ADO → GitHub status rollup and list | viewer | 4 |
| `PUT /api/v1/repos/{id}/migration` | manual status / link | admin | 4 |
| `GET/PUT /api/v1/policies/{scope}` | org / team / repo policy | admin / team contributor for own team | 3 |
| `GET/POST/PATCH /api/v1/admin/connections` | connections | admin | 1 |
| `POST /api/v1/admin/connections/{id}:discover` | trigger discovery | admin | 1 |
| `GET /api/v1/admin/jobs` | job status | admin | 1 |
| `POST /api/v1/admin/rulepacks` · `:activate` | publish / activate | rule-author | 2 |
| `GET /api/v1/admin/usage` | agent runs and their usage (tokens and cost when a run reports them), including Judge runs | admin | 2 |
| `GET /api/v1/admin/agent-runs` | Propose runs: status, owner (`identity`), definition, external run id, duration, usage | admin | 3 |
| `POST /api/events/deployments` | deploy events | source token | 4 |
| `POST /api/webhooks/github/{connectionId}` | GitHub App webhooks | signature | 1 |
| `POST /api/webhooks/azure-devops/{connectionId}` | ADO service hooks | shared secret | 1 |

Implemented so far (2026-12-08): `/api/v1/me` (person, roles, teams, pins, dev users),
`PUT|DELETE /api/v1/me/pins/{repoId}` (204; 404 for an unknown repo), `/api/v1/teams`, `/api/v1/repos` (each with
its `teams`), `/api/v1/repos/{id}` (with checks,
evidence, facts, level history, collect jobs, and `teamViews`: the newest result of each team pack), `/api/v1/rollups/company?connection=&namespace=&team=` (also the
namespace and team rollups; includes each team's goal and repos at it), `/api/v1/rulepacks`, `/api/v1/topics/{id}`, `/api/v1/migration`, `/api/v1/admin/connections`,
`/api/v1/admin/jobs?status=&connection=`, `/api/v1/admin/usage` (collect jobs' API calls, git requests, bytes).
`/api/*` answers `401` with no principal and `403` to a principal with no role (an app-only token always; a person no
app role or allow list names); `/api/v1/admin/*` answers `403` without the admin role. A `500` is
`{ title: "Internal error", detail: "request id <id>", requestId }` with the header `x-request-id`; the error itself
is only in the server log.

Manual ownership is implemented in the same API: `/api/v1/repos` and `/api/v1/repos/{id}` include active claims;
`GET /api/v1/repos/{id}/ownership` returns the ownership source, declared owners, claim history, available actions,
caller handle and claim-and-draft availability. Contributors can claim or claim-and-draft without team opt-in when
CODEOWNERS has no default owner. Claimants (and members of claiming teams) can release; admins can release or
reassign. Each transition writes an audit event. Team claims are included in team counts; person claims are excluded
from the inventory's no-team filter and count.

Suggestions (2026-12-09, build plan F3.2): `GET /api/v1/repos/{id}/suggestions` and `GET /api/v1/suggestions`
return `{ items: SuggestionDto[] }`; `state` is a comma-separated list or `all` (default: all but `done` and
`resolved`); a snooze past its date reads `open`. Each item carries `actions`, the moves its state allows. The
`POST` methods take JSON: `:snooze` `{ until: "2027-01-15" | date-time, reason? }` (in the future), `:wont-adopt`
`{ reason }` (required, at most 500 characters), `:reopen` `{ reason? }`, `:assign` `{ userId? }` (default the
caller), `:unassign` (no body). They answer 200 with the suggestion, 400 for a bad body, 403 without the
contributor role, 404 for an unknown suggestion or method, 409 for a move its state does not allow. Each writes an
`AuditEvent` (`suggestion.<method>`, the actor, from and to states, the body).
Shapes are the zod schemas in `packages/api-contract`. Roles are checked as above (viewer for `/api/*`, contributor for
the suggestion moves, admin for `/api/v1/admin/*`); where they come from: [deploy](../deploy.md#who-can-use-footing).
Local dev switches between mock users (each with its `roles`) with the `footing_dev_user` cookie.

## Internal (runner) endpoints

Excluded from Container Apps auth (`excludedPaths`) and authenticated by the server with a per-job token
(HMAC, 1 h TTL, bound to `jobId` + `attempt`). Runners call the server over the environment's internal
FQDN.

| Method & path | Purpose |
| --- | --- |
| `POST /internal/jobs/{id}:claim` | claim; returns payload + scoped credentials |
| `POST /internal/jobs/{id}:heartbeat` | extend lease |
| `POST /internal/jobs/{id}/snapshot` | upload facts (collect) |
| `POST /internal/jobs/{id}/assessment` | deterministic check results + judgment cache misses (assess) |
| `POST /internal/jobs/{id}:complete` · `:fail` | terminal state |
| `PUT /internal/blobs/{sha256}` | content-addressed blob upload |

Agent work is not on this API. The server is a *client* of the [Agent Run API](agent-run-api.md) for
Judge and Propose
([ADR-0018](../adr/0018-run-definition-and-owner-judge-direct-call.md)).
