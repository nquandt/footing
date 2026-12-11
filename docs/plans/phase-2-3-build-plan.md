# Build plan: Phase 2 (the judge) and Phase 3 (guided fix)

Status: **Proposed** · 2026-12-09 · Phases and exit criteria: [roadmap](../roadmap.md#phase-2-level-1-agent-readiness)

The owner's direction (2026-12-09): build Phases 2 and 3 on the platform that exists (Sand, Agent Plane,
Switchboard) and change those products where needed. Footing builds the directory and the list of opportunities
with a service identity (the managed identity for Azure DevOps, the GitHub App "Footing Reader" for GitHub). People
decide which opportunities they take up and which drafts become pull requests. A person's own login (OAuth) can be
part of propose and apply.

This plan changes two choices of [ADR-0018](../adr/0018-run-definition-and-owner-judge-direct-call.md) once the
owner approves them ([decisions](#decisions-for-the-owner)): a draft is the work of the agent `footing` on Agent
Plane, not the engineer's Copilot run, and Footing builds no pi host of its own
([ADR-0017](../adr/0017-pi-based-agent-host.md)).

## What exists (2026-12-09)

| Product | Has | Lacks for this plan |
| --- | --- | --- |
| Footing 0.1.1 | Rules engine v0.2 (`file-exists`, `file-content`, `fact`, `fact-age`, `all`, `any`), `footing-core` pack, Health, Inventory and Improve lenses on read endpoints, `discover`/`collect`/`assess`/`report` CLI, Reader App on Azure (`rg-footing`, identity `footing-id`). ADO with a managed identity is being built now (`feat/ado-managed-identity`). | `agent-judgment` check type, the judge, rubrics, calibration, `footing rules`, suggestions and proposals in the server (the Improve draft is a fake in the web app), the run contract package, the contributor App, apply. |
| Agent Plane 0.7.2 | Chats and threads, a registry of agents (identities, personas, grants, invoke lists), Sand agent-host sessions. | No run API, no output schema, no artifacts. People only: delegated scope `AgentPlane.Use`, no app role for a service. |
| Sand 0.22.0 | Service callers (preview), the agent host (`Sand.AgentHost`), `POST /v1/sessions` with `repos: [{ repo, ref, depth, filter, into }]` for GitHub and ADO (R1, R4: this is S1), agent Git policies that are read-only, agent model logins (`sand admin agent-login`), a model gateway for sandboxes, usage by label. | S2 (input files), S4 (tool profile, `submit_output`), S5 (server deadline), S6 (diff export), S7 (R5: per-sandbox read-only for a person's sandbox), inference for an agent from an Entra token (Sand `agent-host.md` §7 option 1, AP-5). A service cannot use the gateway. |
| Switchboard | MCP gateway. | Nothing needed for this plan. |
| Azure | `rg-footing` (Central US), `footing-id`, Key Vault, registry. | Nothing: no model resource is needed (D1 rejected). |

## Phase 2: the judge

### The judge is an agent run (owner direction, 2026-12-09)

> "we literally have agentplane and sand and sandboxes and our github copilot inference.. THATS what we should be
> using for any agentic/model work.. sure we could just do a simple chat completion.. but an agent can also do it.. i
> dont care that the work is fairly small."

The earlier recommendation of this plan, a direct call from the Footing server to an Azure OpenAI deployment of its
own (ADR-0018 decision 3, D1), is **rejected (2026-12-09)**. The judge is a run on Agent Plane, like the drafts:

- Agent `footing`, persona `reader` (platform ADR 0013 R-8), `identity: service`; inference is GitHub Copilot
  through Sand. Footing has no model resource and no model adapter: the `ModelCallClient` port and the
  `model-call-openai` / `model-call-fake` adapters were removed.
- The run has a typed input `{ rulePackId, repoUrl, branch?, ref }` and nothing else (no prompt, rubric or skill).
  The agent clones the repository at `ref` (the exact commit Footing assessed) in its sandbox with its own identity,
  and reads the pack from Footing's repo at the tag `rulepacks/<id>/v<version>`; Footing sends no file contents. One
  run grades every judged check of one pack; the agent sets the outputs `commit`, `rulePack`, `results[]` with the
  output tools Agent Plane injects (up to 3 hints, then the run fails as stuck), and Footing checks them again. A
  valid result of a run that failed is used (partial outputs). Proposed persona files: `docs/agents/footing`.
- The cache key is pack@version, rubric and skill versions, repo, commit and agent/persona; a second key with the
  graded files' hashes (from the facts, free) lets a new commit that leaves the graded files alone reuse the
  judgment.
- A daily **run cap** (`agent.judge.dailyRunCap`, 500 per UTC day) replaces the USD budget: Copilot inference has no
  per-call price. A run not ended by its `deadlineAt` + `agent.judge.staleMarginSeconds` is marked stale and left.
  Webhooks are optional (`agent.judge.callback`, the server's `/hooks/agent-runs`); polling stays the default.
- The `footing` agent identity needs read access to every judged repository (GitHub and Azure DevOps) and to
  `nquandt/footing`, and the Sand repository list must include those orgs. For testing it is `footing-id`, the
  Footing service's identity (decided 2026-12-09: no more identities in the ADO org; a config value a
  deployment can split later) (SG below covers the pilot orgs; widen it to every judged org).

The cost: a sandbox per pack and commit (minutes, not seconds) and a dependency on A1 to A4. Until Agent Plane has
`/v1/runs`, `agent.client.kind: none` and judged checks read `unknown` (they ship `required: false`).

### Footing slices (Phase 2)

| ID | Slice | Effort | Depends on |
| --- | --- | --- | --- |
| F2.1 | ~~Port `ModelCallClient`, adapters `model-call-fake` and `model-call-openai`.~~ Built, then removed on 2026-12-09 (D1 rejected). The judge uses `AgentRunClient` (`agent-run-http` with `footing-id`'s token for Agent Plane's audience, F3.1). Config `agent.client` and `agent.judge`. | S | — |
| F2.2 | `packages/agent-tasks`: the judge task as an Agent Plane run (typed input, one run per pack and commit, output keyed by check id, zod parse, every criterion once, score recomputed from weights, `judge_invalid_output` → `unknown`, stale runs), judgment cache table (by commit and by graded-file hashes), `usage_records` (one row per run), a pool of 10, the daily run cap (UTC day). The pool runs in the assess process: the CLI, which the server's schedule starts as a child process, because that is where checks are evaluated today. | M | F2.1 |
| F2.3 | Engine v0.3: the `agent-judgment` check type; `rubrics/agents-md.yaml` (as in [rule packs](../specs/rule-packs.md#rubrics)); skill `skills/agents-md-grader/SKILL.md` in the pack (≤ 32 KiB); check `agents-md.accurate`; pack schema for rubrics, skills and `calibration.minAgreement`. The engine stays pure: assess evaluates, judges the pending checks, and evaluates again with the recorded judgments; the files' text is the new fact `files.content_ref`. `agents-md.accurate` ships `required: false` until calibration passes (F2.4): with no model every repo reads `unknown`, which would hold the level at 0. | M | — (F2.2 to run it) |
| F2.4 | Calibration: `calibration/agents-md/<case>/` with ≥ 10 labelled cases from real repos (an agent drafts the labels; the owner or the rule-pack owners confirm them); `footing rules lint` and `footing rules calibrate` (agreement per case and criterion, report). | M | F2.2, F2.3; people for the labels |
| F2.5 | `footing rules publish` and `activate`; `POST /api/v1/admin/rulepacks` and `:activate` (rule-author role); activation refused below `minAgreement`; re-assessment on activate; audit. | S | F2.4 |
| F2.6 | Health lens: judged checks on the repo page (per-criterion score, quotes, rationale, model, rubric version), company and team views with trend (`/repos/{id}/assessments`, `/rollups/teams/{id}`), the `unknown` state; backlog candidates (archive candidates, single-contributor risk). | M | F2.2 (fake data first) |
| F2.7 | ~~Infra: `aoai-footing`, the deployments and the role in `main.bicep`.~~ **Dropped (2026-12-09):** no Azure OpenAI resource. Instead: `agent.client` in the POC image's config (Agent Plane URL, audience, `FOOTING_ID_CLIENT_ID`) once A2 is live. | S | A2+A4a, A3, F3.6 |
| F2.8 | Exit: first company and team snapshot; a sample of 20 judgments for the rule-pack owners. | S | F2.5, F2.7 |

## Phase 3: the guided fix

### The path

```mermaid
sequenceDiagram
  participant E as Engineer (browser)
  participant F as Footing server (footing-id)
  participant AP as Agent Plane (agent footing, persona author)
  participant S as Sand (agent-host session)
  participant G as GitHub / ADO
  E->>F: Draft for this opportunity
  F->>F: check E can read the repo (D4), team opted in, daily limit
  F->>AP: POST /v1/runs (MI token, app role AgentPlane.Invoke, requestedBy = E)
  AP->>S: session as agent:footing, repos [{repo, ref: baseSha, depth: 1}], instructions = skill
  S->>G: clone through the Git proxy, read-only Git policy
  S-->>AP: final message: output JSON (explanation, files with content)
  AP-->>F: GET /v1/runs/{id}?wait=25 → succeeded, output checked against the schema
  F->>F: build the patch against baseSha, validate (paths, size, applies), assess as after merge
  F-->>E: draft page: files, reasons, score banner; edit, leave out, draft again
  E->>F: Propose (apply)
  F->>G: branch, commit, PR as E (GitHub App user token / ADO OBO), trailer Generated-by
```

The draft is the work of the agent `footing` (owner `agent:footing`, platform ADR 0013 decision 3): the agent's
Copilot inference pays, the agent's read-only Git policy clones, the run is recorded for the agent's sponsors and
auditors. The engineer is the actor (`requestedBy`). The engineer decides whether a draft becomes a PR, and the PR
is theirs (Footing [ADR-0013](../adr/0013-change-request-identity-user-and-service.md)). This removes, for Phase 3,
each engineer's Sand account, Copilot login and grant to Footing, the Copilot licensing question (13), stored
Copilot tokens (35) and the dependency on Sand S7. A person-owned draft through Sand stays possible later (ADR-0018
decision 6), once S7 exists.

### Each hop

| Hop | Exists | Missing | Repo |
| --- | --- | --- | --- |
| Opportunities (suggestions) from failing checks, as the service | Checks and topics; the Improve lens reads them | Suggestions table, states (snooze, won't adopt, assign), the endpoints of [api.md](../specs/api.md) | Footing |
| Footing → Agent Plane | Nothing | A3: app role `AgentPlane.Invoke`, a service principal in an invoke list. A1: run personas in the registry. A2: `POST /v1/runs`, `GET ?wait=`, cancel, idempotency, metadata to Sand labels, problem+json. A4 (first cut): the output check against the schema, runs and outputs in SQLite. The agent `footing` in the registry. | Agent Plane, registry |
| Agent Plane → Sand | Agent-host sessions with `instructions` (≤ 32 KiB), `repos` at a commit (S1), read-only Git policy of the identity, interrupt, labels | Inference for `agent:footing` (D9). S2, S4, S5, S6 are not needed for the first pilot (below). | Sand |
| Sand → GitHub / ADO (clone) | The Git proxy with the App installation token (GitHub) or the managed identity (ADO) of the identity's Git policy | A read-only GitHub App for Sand's identities (`deploy-new-tenant.md`: "one read-only App") installed on the pilot orgs | Sand deploy (config) |
| Output back | Final message in the transcript | Agent Plane parses the JSON of the last message and checks it; one follow-up prompt if invalid (`no_output`, `output_invalid`). With S4, the `submit_output` tool replaces parsing. | Agent Plane |
| Draft in Footing | A clickable prototype (`fakeDraft.ts`) | `footing-proposer` task, proposals and revisions tables, poller, patch from per-file content, validation, the draft page on the API | Footing |
| Apply as the engineer | Nothing | GitHub: the "Footing Contributor" App, user authorization, encrypted refresh token, commit through the Git Data API, PR. ADO: OBO from the Easy Auth token to Azure DevOps, push and PR through REST. | Footing |
| Apply as the service | Nothing | Installation token of the contributor App, ADO contributor identity, team policy `changes.allowServiceForRequested`. Not in the pilot. | Footing |

**No diff export for the first pilot.** The two Phase 3 topics write one or two small files (`AGENTS.md`,
`CODEOWNERS`). The output schema carries the files: `{ explanation, files: [{ path, content, reason }] }`, at most
5 files and 64 KiB. Footing reads the same paths at `baseSha` through `content.read` and makes the patch itself, so
the patch it validates is one it built. Topics that change many files (lint fixes, CI) wait for S6 and the
`git-diff` artifact (A4 second cut). The input files (topic, facts, judgment, ownership) go into the prompt
(≤ 200,000 characters) until S2.

### What of platform ADR 0013 to build first

In order: **A3** (service role), **A1** (run personas, only what Sand supports today: limits, instructions,
repos), **A2 + A4 first cut** (run API over agent-host sessions, output from the last message). Then S4, S5, S6 in
Sand and A4's artifacts. A5 (OpenAPI) and the conformance suite in Agent Plane's CI come with A2. This is the order
ADR 0013 already asks for ("the run contract works first with what Sand has, then S1 to S8 one at a time").

**Move ADR 0013 to Accepted, with these amendments** (owner: [D2](#decisions-for-the-owner); this PR does not edit
platform ADRs):

1. Footing's first runs are agent-owned (`agent:footing`, personas `reader`, `author`); the person-owned route
   through Sand comes after S7. R-7 stays open.
2. The first cut of A2 and A4 takes the output from the last message; artifacts come with S6.
3. R-2: Judge is a run too (persona `reader`, typed input, no direct model call; 2026-12-09).
4. R-6: the caller always validates the change; the host may add checks, never instead.
5. R-4: keep runs and outputs 30 days (Footing copies what it needs).
6. AP-5 for Footing: the agent `footing` uses GitHub Copilot inference (an agent login), not a person's seat.

### Interim path: Footing calls Sand directly?

Footing could drive Sand itself, as the agent host of the identity `footing` (`Sand.AgentHost`), and skip Agent
Plane. **Not worth it.** The code is the same as Agent Plane's A2 (start a session, wait, parse, check), only in the
wrong product: the agent would have no registry entry, sponsors or invoke list (platform ADR 0006, 0007), and Sand
lets each identity have one host, so a later move is a reconfiguration. A3 + A1 + A2 is about the size of Footing's
own Phase 3 work (F3.2 to F3.4), which runs against `agent-run-fake` in the meantime. If Agent Plane slips, the pilot
uses the local path (`footing draft`, the engineer's own agent) and loses nothing on review and apply.

### Footing slices (Phase 3)

| ID | Slice | Effort | Depends on |
| --- | --- | --- | --- |
| F3.1 | `packages/agent-run-contract` (zod schemas from [agent-run-api.md](../specs/agent-run-api.md) plus `persona` and `requestedBy`, OpenAPI, conformance suite), `agent-run-fake`, `agent-run-http` (Entra: `footing-id` token for Agent Plane's audience). Send the package to Agent Plane. Built: the `AgentRunClient` port lives in the contract package (not `packages/ports`) so the suite runs from Agent Plane's repo; `GET /v1/agents` keeps Agent Plane's `{ agents: [{ id, personas }] }`; workspace files and artifacts are optional scenarios ([how Agent Plane runs it](../specs/agent-run-api.md#in-agent-planes-ci)). **Aligned with Agent Plane's typed runs (2026-12-09, agentplane PRs 24 to 26):** run personas, typed `input` only, `outputs`/`missing`/`invalid`, `resuming`, `deadlineAt`/`expiresAt`, Agent Plane's error codes and order of checks, Standard Webhooks; the suite runs the agent `conformance`, persona `sum`, whose registry files ship with the contract. | M | — |
| F3.2 | Suggestions (opportunities) in the server: built from failing checks by the service, states, assignee, the endpoints in [api.md](../specs/api.md); the Improve lens on them instead of `localStorage`. Built: the states of the [domain model](../specs/domain-model.md#suggestionstate) (open, snoozed, won't adopt, proposed, PR open, done, declined, resolved), derived by `footing assess`; tables `suggestions` and `audit_events`; plus `GET /api/v1/suggestions` for the lens across repos. The proposal drafts kept in `localStorage` (Home, repo page, draft view) move to the server with F3.3. | M | — |
| F3.3 | Propose: skills `agents-md-author` and `codeowners-author`; `footing-proposer` task; `proposals` and `agent_runs` tables; server poller; patch from per-file content; validation (paths, count, size, no binary, applies to `baseSha`); assess as after merge; edit and leave out per file; draft page on the API. | L | F3.1, F3.2 |
| F3.4 | Apply as the run's owner (ADR-0018 amendment 2026-12-11): a `publish` run of the agent pushes exactly the approved files on `agent/footing/<topic>/<short-id>` with the engineer's Git login in Sand, opens a draft PR with the template and the `Generated-by: footing-proposer@<version>` trailer; Footing compares the pushed tree with the approved files. No Footing GitHub App and no token store. | M | F3.3; Agent Plane on-behalf-of runs (R-7) |
| F3.5 | Apply on ADO as the engineer: OBO from the Easy Auth token (federated credential of `footing-id` on Footing's Entra app, no secret), push and PR through REST. | M | F3.3; ADO managed identity work; D7 |
| F3.6 | Register agent `footing` in the Agent Plane registry (proposed files: [docs/agents/footing](../agents/footing/README.md); for testing its environment identity is `footing-id`, a config value to split later): identity, read-only Git policy for the pilot orgs and ADO projects, personas `reader` and `author`, invoke list = Footing's service principal, sponsors, the declared elevation (ADR 0006). | S | A1, A3 |
| F3.7 | PR tracking: GitHub webhooks and ADO service hooks; merged → re-assess, closed → ask once. | M | F3.4 |
| F3.8 | Policy: team opt-in, per-repo daily limit (10), Draft only where D4 allows, budget for drafts. | S | F3.2 |
| F3.9 | CLI: `footing assess .`, `footing skill install|run`, `footing draft <topic>` (local path, download patch). | M | F2.3, F3.3 skills |
| F3.10 | Security review and the prompt-injection test repo (exit criterion); run it through the real path before the pilot. | M | F3.3, A2 |
| F3.11 | Service-mode apply (contributor installation token, ADO contributor identity, `changes.allowServiceForRequested`). | S | F3.4, F3.5; not needed for the pilot |

### Platform slices

| ID | Repo | Slice | Effort | Depends on |
| --- | --- | --- | --- | --- |
| A3 | Agent Plane | App role `AgentPlane.Invoke`; app-only tokens; service principals in invoke lists; same invoke check. | S | D2 |
| A1 | Agent Plane | Run personas in the registry schema (limits, instructions, an optional reviewed task); `agentplane check`. | S | D2 |
| A2+A4a | Agent Plane | `/v1/runs` (create with idempotency, get with `?wait=`, cancel), agent-host session with `repos` at `ref`, metadata to labels, output parsed from the last message and checked against the schema with one follow-up, runs table, problem+json, `GET /v1/agents` with personas; A5 OpenAPI; conformance suite in CI. | L | A1, A3, F3.1 |
| SI | Sand | GitHub Copilot inference for the agent identity `footing` (an agent login), usage per session. | S | D9 |
| SG | Sand (deploy) | A read-only GitHub App for agent identities, installed on every org Footing judges (not only the pilot orgs); ADO Reader for the identity's managed identity in every judged ADO org; those orgs in Sand's repository list. | S | D4 |
| S5 | Sand | Server deadline and turn limit for a session. | S | — |
| S4 | Sand | Tool profile for each session (no shell, no repo context files) and the `submit_output` tool. | L | D8 sets when |
| S6 + A4b | Sand, Agent Plane | Diff and named-file export with SHA-256; artifacts in blob storage; `git-diff` artifact. | M + M | after the pilot |
| S2 | Sand | Input files before the harness starts. | S | after the pilot |
| S7 | Sand | R5: per-sandbox repo list and read-only. Only for person-owned runs. | M | later |

Switchboard: no change.

## Identities and permissions

| Call | Identity | Permission | Records |
| --- | --- | --- | --- |
| Discover, collect (GitHub) | App "Footing Reader", installation token | Org-wide read | Footing ADR-0013 reader |
| Discover, collect (ADO) | `footing-id` (managed identity) in the ADO orgs | Reader | open question 19; in progress |
| Judge | `footing-id` → Agent Plane (run of `footing`/`reader`) | App role `AgentPlane.Invoke`; the agent's read access to every judged repo | Footing ADR-0018 (amended 2026-12-09); platform ADR 0006 (shared work runs as the service) |
| Footing → Agent Plane | `footing-id`, app-only token for Agent Plane's API | App role `AgentPlane.Invoke`; in the invoke list of `footing` | platform ADR 0013 decision 3, A3 |
| Agent Plane → Sand | Agent Plane's app, `Sand.AgentHost`, `x-sand-owner: agent:footing`, `x-sand-actor: user:<engineer>` | The host's identity list | Sand `service-callers.md`, agent host |
| Clone in the sandbox | Identity `footing`'s Git policy: read-only App installation token (GitHub), managed identity (ADO) | `access: read` on the pilot repos; a push is refused | platform ADR 0013 decisions 6, 7; ADR 0012 (a sandbox's repo list is a grant) |
| Model in the sandbox | `agent:footing` → GitHub Copilot inference (SI) | The agent's Copilot login | Sand `agent-host.md` §7; AP-5 |
| Apply (GitHub) | The engineer: user token of "Footing Contributor" | What both the App (installed on opted-in repos) and the engineer may do | Footing ADR-0013 user mode |
| Apply (ADO) | The engineer: OBO token from Footing's Entra app | The engineer's ADO rights; delegated `user_impersonation` | Footing ADR-0013; open question 31 |
| Service-mode apply | Contributor App installation; ADO contributor identity | Opted-in repos only; team policy | Footing ADR-0013 service mode; not in the pilot |

**Open security decisions** (owner): D4 (the agent reads repos the engineer may not), D6 (stored GitHub refresh
tokens), D7 (ADO delegated consent), D8 (shell and open egress in the pilot sandbox), D10 (repo content to Sand and
Copilot inference).

## Order and parallel work

Can start today, no owner decision:

1. **F2.2** the judge task as an agent run (against `agent-run-fake`).
2. **F2.3** `agent-judgment`, the rubric, the grader skill, `agents-md.accurate`.
3. **F3.1** the run contract package, fake, HTTP adapter, conformance suite.
4. **F3.2** suggestions in the server.

Also free to start: F2.6 (Health lens on fake judgments), F3.9 (`footing assess .`), Sand S5.

| Wave | Footing | Agent Plane | Sand | Gate |
| --- | --- | --- | --- | --- |
| 1 (now) | F2.1, F2.2, F2.3, F3.1, F3.2, F2.6 | — | S5 | — |
| 2 | F2.4, F3.3, F3.9 | A3, A1 | SI, SG | D2 (A*), D9 (SI) |
| 3 | F2.5, F2.7, F2.8 (Phase 2 exit), F3.4, F3.5, F3.6, F3.8 | A2+A4a | — | D5, D6, D7; App registrations |
| 4 | F3.7, F3.10, pilot | conformance in CI | S4 (if D8 asks for it before the pilot) | security review |
| later | F3.11 | A4b | S6, S2, S7 | — |

Phase 2 now needs Agent Plane's A3, A1 and A2+A4a and the agent `footing` (F3.6), like Phase 3. Phase 3's critical path is A3 → A1 → A2+A4a → F3.6 → F3.10 → pilot; Footing's F3.3 to F3.5
run beside it against the fake.

## Decisions for the owner

| # | Question | Recommendation |
| --- | --- | --- |
| D1 | ~~Create Azure OpenAI `aoai-footing` for the judge?~~ | **Rejected 2026-12-09** by the owner: the judge is an Agent Plane run on Copilot inference; no Azure OpenAI resource. |
| D2 | Accept platform ADR 0013, with the six amendments above? | Yes. It unblocks A1 to A4; the amendments cut the first cut to what Sand has. |
| D3 | ~~Drafts are the work of the agent `footing` on Agent Plane (Footing pays), not the engineer's Copilot run; no Footing pi host?~~ | **Answered 2026-12-11** by the owner, differently: a Draft an engineer starts is the engineer's work, an on-behalf-of Agent Plane run in the engineer's Sand context with the engineer's inference, and the PR is a draft PR opened as the engineer. The scheduled Judge stays service work of the agent `footing`. No pi host, no Copilot or GitHub login flow in Footing; `agent.propose.owner` stays a parameter (`on-behalf-of` default, `service`; team agent later). See [ADR-0018's amendment](../adr/0018-run-definition-and-owner-judge-direct-call.md#amendment-2026-12-11-an-engineers-draft-is-the-engineers-work). D6 is moot (Footing stores no user tokens); D7 waits for Azure DevOps drafts through Sand. |
| D4 | The agent `footing` reads every pilot repo. Who may ask it for a draft? | Only an engineer who can read the repo (checked with their GitHub user token or ADO OBO before the run), on repos of opted-in teams. Declare the elevation in the agent's registry file. |
| D5 | PR identity default? | The engineer (user mode), as Footing ADR-0013. Service mode only by team policy, not in the pilot. Lead batches: user mode in the pilot. |
| D6 | Store GitHub user refresh tokens, envelope-encrypted with a Key Vault key (open question 32)? | Yes; revocable in Footing and GitHub; deleted after 90 days unused. |
| D7 | Admin consent for Footing's Entra app to Azure DevOps `user_impersonation` (open question 31)? | Yes, for ADO user mode. Without it ADO drafts are download only. |
| D8 | May the pilot run with a shell and open egress in the sandbox before Sand S4? | Yes for 3 to 5 opted-in pilot teams, with the read-only Git policy, no secrets in the sandbox, Footing's own validation and the prompt-injection test passed first. S4 before a wider rollout. |
| D9 | How does `agent:footing` pay for the model in Sand? | GitHub Copilot inference through an agent login (Sand slice SI), not a person's seat (owner direction 2026-12-09). |
| D10 | Data handling for repo content read in Sand and sent to Copilot inference (open question 34)? | Same class as the code in GitHub and ADO; runs kept 30 days. |
