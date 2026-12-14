# Architecture overview

Status: **Proposed** · 2026-12-07

> **Built so far.** This map is the target. Built today: `apps/server`, `apps/cli` and `apps/web` in one
> container app (one replica; the server runs `discover` and `assess` on a timer, no runner job or queue), SQLite with
> Litestream, the connectors `github`, `azure-devops` and `local`, the judge as a run of the agent `footing` on
> Agent Plane (Sand, GitHub Copilot inference), Drafts as runs of the same agent for the engineer who starts them
> (persona `author` drafts, persona `publish` opens the draft pull request), and the local runs of `footing judge` and
> `footing propose` ([ADR-0022](../adr/0022-local-judge-and-propose.md)). Not built: `apps/runner`, `apps/agent-host`,
> `apps/agent-sandbox`, `packages/agent-worker`, the deploy-events connector, the queue and Key Vault secret adapters,
> and the top-level `agents/` and `skills/` folders ([build plan](../plans/phase-2-3-build-plan.md)). Deploy: [deploy](../deploy.md),
> [ADR-0021](../adr/0021-poc-deploys-like-the-platform-products.md). `bun run dev` is the server with hot reload.

Footing is a repo health platform: **See** (inventory), **Assess** (maturity + health), **Improve**
(guided, reviewed PRs). This document is the map; decisions are in [`docs/adr`](../adr), contracts in
[`docs/specs`](../specs).

## Design goals

1. **Swap parts without a rewrite.** The SCM platforms, deploy systems, ownership sources, inference
   providers, storage and hosting all sit behind ports. The core never imports an SDK for any of them.
2. **Rules are data.** Levels, checks, thresholds, topic content and rubrics ship as a versioned
   *rule pack*. Changing practice means publishing a pack, not deploying code
   ([ADR-0006](../adr/0006-rule-packs-as-versioned-data.md)).
3. **Federated from day one.** Many GitHub orgs, many ADO orgs and projects, later GHES / GitLab /
   Bitbucket. Every repo is addressed through a *connection*, never a hard-coded host
   ([ADR-0004](../adr/0004-ports-and-adapters-connector-spi.md)).
4. **Facts decouple collection from judgment.** Connectors and analyzers produce typed *facts*;
   checks only read facts. A new platform needs a new connector, not new rules
   ([ADR-0005](../adr/0005-facts-as-the-collection-assessment-contract.md)).
5. **Same skill, many ways in.** The skills that write an AGENTS.md in the web flow are the same
   skills an engineer runs locally in pi, Claude Code or Copilot
   ([ADR-0016](../adr/0016-skills-and-content-by-reference.md)).
6. **Least privilege, opt-in writes.** Reading is broad; writing (opening PRs) only happens on repos
   that opted in: as the engineer when a person asks, as a service identity only for automation, and
   never with credentials an agent can see
   ([ADR-0013](../adr/0013-change-request-identity-user-and-service.md)).
7. **Agents are a service, not a library.** Judge (grading) and Propose (drafting changes) are runs on
   an async Agent Run API, hosted by Agent Plane (agent `footing`, personas `reader` and `author`) on
   Sand with GitHub Copilot inference. Footing makes no direct model call (owner direction 2026-12-09)
   ([ADR-0007](../adr/0007-agent-work-through-async-agent-run-api.md),
   [ADR-0017](../adr/0017-pi-based-agent-host.md),
   [ADR-0018](../adr/0018-run-definition-and-owner-judge-direct-call.md)).

## System context

```mermaid
flowchart LR
  eng([Engineer]) -->|browser, Entra SSO| footing
  lead([Rule-pack owners]) -->|browser| footing
  eng -->|footing CLI, pi / Claude Code + shared skills| local[(Local repo)]

  subgraph footing[Footing]
    direction TB
    web[Web SPA]
    server[Server]
    runner[Runner jobs]
  end

  subgraph agents[Agent Run API: Agent Plane on Sand]
    host[Runs + sandboxes]
  end

  footing <-->|GitHub App: read all, write opted-in| gh[GitHub orgs]
  footing <-->|Entra SP / MI| ado[Azure DevOps orgs]
  pipelines[Azure Pipelines / CodePipeline / Octopus / ...] -->|deploy events| footing
  footing -->|Propose: submit run, poll, fetch result| agents
  footing -->|Judge: run with typed input, MI| agents
  agents -->|clone: platform-managed read-only credentials| gh
  agents -->|clone| ado
  agents -->|GitHub Copilot through Sand| llm[Inference]
```

## Containers

```mermaid
flowchart TB
  subgraph aca[Azure Container Apps environment]
    subgraph server[footing-server · 1 replica]
      api[HTTP API + webhooks]
      sched[Scheduler]
      disp[Dispatcher]
      poll[Agent run poller]
      db[(SQLite · local disk)]
      ls[Litestream sidecar]
      api --- db
      sched --- db
      disp --- db
      poll --- db
      ls -. replicate .- db
    end
    runner[footing-runner · ACA Job · 0..N]
    subgraph agenthost[footing-agent-host · 1 replica · internal]
      runapi[Agent Run API]
      adb[(SQLite: runs)]
    end
    sandbox[footing-agent-sandbox · ACA Job · 1 per run]
  end
  web[Web SPA static assets] --> api
  disp -->|enqueue| q[[queue: footing-jobs]]
  q -->|KEDA trigger| runner
  runner -->|results via internal API| api
  ls -->|WAL frames| blob[(Blob)]
  runner -->|clone, read-only token| scm[(SCM)]
  poll -->|POST /v1/runs, GET /v1/runs/id| runapi
  runapi -->|enqueue| aq[[queue: agent-runs]]
  aq -->|KEDA trigger| sandbox
  sandbox -->|claim, result| runapi
  sandbox -->|clone with PAT| scm
  sandbox -->|pi SDK| llm[(Copilot engineer / Foundry)]
  api -->|Judge: run on Agent Plane, MI| runapi
  api -->|apply PR, write token| scm
  api --> kv[(Key Vault)]
```

| Container | Runs | Owns | Notes |
| --- | --- | --- | --- |
| `apps/server` | Bun, Hono | SQLite (sole writer), schedules, job state, API, webhooks, PR creation | One replica. Serves the SPA's static files too. |
| `apps/runner` | Bun | nothing persistent | Stateless. Clones, analyzes, evaluates deterministic checks. No LLM, no write credentials. |
| `apps/agent-host` | Bun, Hono | SQLite (runs, encrypted Copilot logins) | POC implementation of the [Agent Run API](../specs/agent-run-api.md) for Propose. Footing-agnostic; replaced by Sand / Agent Plane run hosts later. |
| `apps/agent-sandbox` | Bun, pi SDK | nothing persistent | One execution per agent run: clone, run pi with the requested skills, return output + artifacts ([agent host](../specs/agent-host.md)). |
| `apps/web` | React, built by Bun | nothing | SPA with *lenses* over one API ([ADR-0014](../adr/0014-one-spa-with-lenses-over-a-shared-api.md)). |
| `apps/cli` | Bun | nothing | `footing assess .`, `footing skill run …`: the local way in, no server needed. |

Why one writer: SQLite is the store ([ADR-0003](../adr/0003-sqlite-single-writer-with-litestream.md)).
Runners send results back through the server's internal API, so only one process ever writes the
database. That also gives the runner a small, auditable interface.

## Layers and dependency rule

```
apps/*                 composition roots: wire adapters into ports, read config
  ├─ adapters/*        Store (SQLite), AgentRunClient (HTTP), WorkQueue, Secrets, Identity, Blob
  ├─ connectors/*      GitHub, Azure DevOps, deploy-events, ... (implement connector SPI)
  ├─ analyzers         platform-agnostic fact derivation (tech tags, CODEOWNERS parse, pinning)
  ├─ rules             rule-pack loader, check-type registry, scoring, suggestion derivation
  ├─ agent-tasks       judge and propose → agent runs; output validation
  ├─ ports             interfaces only
  └─ domain            entities, ids, zod schemas, state machines; no I/O
```

Dependencies point down only. `domain` and `ports` import nothing but `zod`. `rules`, `analyzers` and
`agent-tasks` depend on `domain` + `ports`. Adapters and connectors depend on `ports` and their own
SDKs. Only `apps/*` know which adapters exist. pi may be imported only by `packages/agent-worker`,
`apps/agent-sandbox` and `apps/cli`. This is enforced in CI with a dependency lint
(see [repo layout](#repository-layout)).

## Core data flow

```mermaid
sequenceDiagram
  participant S as Scheduler
  participant C as Connector
  participant R as Runner
  participant A as Analyzers
  participant E as Rule engine
  participant DB as Store
  participant AG as AgentRunClient (Agent Plane)
  S->>C: discover namespaces + list repos (incremental)
  C-->>DB: upsert Repository, Namespace
  S->>R: CollectJob(repo)
  R->>C: platform facts via API; content + history from a shallow clone
  R->>A: FileSource + raw platform data
  A-->>R: Facts
  R-->>DB: Snapshot + Facts (via server API)
  S->>R: AssessJob(repo, snapshot, rulePack@version)
  R->>E: evaluate deterministic checks over facts
  E-->>DB: Assessment (pending judgments), CheckResults
  S->>AG: a judge run per pack for cache misses (concurrency 10)
  AG-->>DB: judgments → final Assessment, Suggestions
```

1. **Discover.** Each enabled *connection* lists its namespaces (orgs, ADO projects) and repos.
   Discovery and platform facts from the API; content and history from a shallow, blob-limited clone
   ([ADR-0019](../adr/0019-collect-content-from-a-clone.md)). Incremental where the platform allows.
2. **Collect.** Per repo, build a *snapshot*: facts from platform APIs plus analyzers run over a
   `FileSource` over a shallow, blob-limited clone (API tree reads for repos over the size limit). An
   unchanged repo is skipped (`pushedAt`, `git ls-remote` head, weekly refresh spread by repo).
3. **Assess.** Evaluate the active rule pack over the snapshot. Deterministic checks are pure
   functions of facts. `agent-judgment` checks become *judge* runs on Agent Plane: one run per pack and
   commit, typed input `{ rulePackId, repoUrl, branch, ref }`, the agent clones the repo itself; cached by pack,
   rubric and skill versions, repo and commit (or the graded files' hashes)
   ([ADR-0018](../adr/0018-run-definition-and-owner-judge-direct-call.md), amended 2026-12-09).
4. **Suggest.** Failing checks with a `topic` produce *suggestions*. Team policy decides which are
   shown or nudged; it never changes the canonical score
   ([ADR-0015](../adr/0015-visibility-and-canonical-scoring.md)).
5. **Improve.** An engineer selects suggestions → the server submits a *propose* run on the Agent Run
   API (the topic's skill, a read-only clone, owned `on-behalf-of` the engineer) → validates the
   returned patch → engineer edits in the browser → server commits as the engineer and opens the PR →
   PR state is tracked by webhook.

Re-scoring after a new rule pack is step 3 only. Re-collection only happens when the pack needs a
fact the snapshot lacks.

## Extension points

| To add… | Implement | Registered in | Spec |
| --- | --- | --- | --- |
| An SCM platform (GHES, GitLab, Bitbucket) | `ConnectorModule` | `apps/server` + `apps/runner` composition | [connectors](../specs/connectors.md) |
| A new org / ADO project | nothing; add a *connection* (config) | admin UI / config | [connectors](../specs/connectors.md) |
| A deploy system | `DeploySignalSource`, or have the pipeline send the standard event | composition | [deploy-events](../specs/deploy-events.md) |
| An ownership source (Backstage, HR feed) | `OwnershipSource` | composition | [ownership](../specs/ownership.md) |
| A fact | analyzer + fact definition | `packages/analyzers` | [facts](../specs/facts.md) |
| A check | YAML in a rule pack (existing check type) | rule pack | [rule-packs](../specs/rule-packs.md) |
| A check *type* | `CheckType` implementation | `packages/rules` | [rule-packs](../specs/rule-packs.md) |
| A level / topic / rubric | YAML + Markdown in a rule pack | rule pack | [rule-packs](../specs/rule-packs.md) |
| A skill | `skills/<name>/SKILL.md` | repo / skills registry | [agent-tasks](../specs/agent-tasks.md#skills) |
| An agent platform (e.g. Sand / Agent Plane) | a platform run host for `AgentRunClient`: base URL + auth per owner; pass the conformance suite | config | [agent-run-api](../specs/agent-run-api.md) |
| An agent definition, model or provider (POC host) | `agents/*.yaml` | agent host | [agent-host](../specs/agent-host.md) |
| A front-end lens | route module in `apps/web` or a separate app on the API | web | [web-ui](../specs/web-ui.md) |
| A store / queue / secret backend | adapter for the port | composition | [storage](../specs/storage.md) |

Plugins are registered statically at the composition root for the POC: no runtime plugin loading.
Every module declares a `kind` and a semver `version` so dynamic loading can be added later without
changing the contracts.

## Repository layout

```
footing/
  apps/
    server/            Bun + Hono: API, webhooks, scheduler, dispatcher, agent run poller, SQLite owner
    runner/            Bun: stateless job executor (collect, assess)
    web/               React SPA (lenses: inventory, health, improve, migration, admin)
    cli/               footing CLI: local assess, local skill runs
    agent-host/        POC Agent Run API for Propose (Footing-agnostic; replaced by Sand / Agent Plane run hosts later)
    agent-sandbox/     sandbox job entrypoint: one agent run per execution
  packages/
    domain/            entities, ids, zod schemas, state machines
    ports/             Store, Connector SPI, AgentRunClient, WorkQueue, Secrets, Identity, Clock
    analyzers/         fact catalog + platform-agnostic analyzers
    rules/             rule-pack loader, check types, scoring, suggestions
    agent-tasks/       footing-judge / footing-proposer: request builders, output schemas, validation
    api-contract/      OpenAPI document + typed client (shared by web and cli)
    agent-run-contract/  Agent Run API schemas, OpenAPI, conformance suite
    agent-worker/      pi execution core (used by agent-sandbox and cli)
    connectors/
      github/
      azure-devops/
      deploy-events/
    adapters/
      store-sqlite/
      agent-run-http/   agent-run-fake/   agent-run-local/
      queue-inprocess/  queue-azure-storage/
      secrets-env/      secrets-keyvault/
      identity-dev/     identity-easyauth/
  rulepacks/
    footing-core/      the first rule pack (levels, checks, topics, rubrics)
  agents/              agent definitions for the POC agent host (repo-reader, repo-author)
  skills/              shared agent skills (SKILL.md), sent with agent runs and used by engineers locally
  infra/               Bicep, resource-group scope
  docs/
```

## Local development

`bun install && bun run dev` starts server + web + agent host with in-process queues, the dev identity
stub, SQLite under `.data/`, the runner and agent sandbox invoked as subprocesses. Credentials (GitHub /
ADO PATs, model keys) come from env vars. No Azure needed. See [configuration](../specs/configuration.md).

## Cross-cutting

- **Security:** [security spec](../specs/security.md). Repo content is untrusted input to agents.
- **Observability:** structured JSON logs to stdout → Log Analytics; OpenTelemetry traces once
  there's more than one hop worth tracing (Phase 2+).
- **Time:** every fact and result carries `observedAt`; the `Clock` port makes tests deterministic.
- **IDs:** ULIDs internally; canonical repo key `<connectionKind>:<host>/<path>` externally
  ([domain model](../specs/domain-model.md)).
