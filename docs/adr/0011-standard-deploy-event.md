# ADR-0011: One standard deploy event, with pull adapters mapping into it

- Status: Proposed
- Date: 2026-12-07

## Context

"Last deployed" needs data from Azure Pipelines, AWS CodePipeline, Octopus Deploy and others. A
connector per system is a lot of code and credentials; asking every pipeline to call us is a change in
every pipeline. We need both, but must not end up with N data models.

## Decision

- Define one **`footing.deployment.v1`** event, wrapped in a **CloudEvents 1.0** envelope (JSON),
  carrying repo identity (canonical key *or* clone URL), commit SHA, environment name, environment
  class (`production` | `non-production`), status, timestamps and an optional version/artifact.
- **Push path:** `POST /api/events/deployments`, authenticated with a per-source token (HMAC
  signature or bearer token stored hashed). We publish a tiny pipeline task / script for Azure
  Pipelines, GitHub Actions and Octopus that sends it.
- **Pull path:** a `DeploySignalSource` adapter per system (Azure Pipelines environments API first,
  when needed) that polls and emits the same event shape into the same ingestion code.
- Ingestion normalizes events into `Deployment` rows and updates the `deploy.*` facts for the repo.
  Unknown repos are kept in a quarantine list for admins to map, not dropped.
- **Push and pull may both report the same deploy, so ingestion de-duplicates in two layers:**
  1. *Delivery:* every event is stored once as an **observation**, idempotent on CloudEvents
     `source` + `id`. This handles retries and redelivery from one path.
  2. *Identity:* each observation resolves to a **deployment key**. Observations with the same key
     merge into one `Deployment`. The key is exact when the event carries the run identity
     (`pipeline.system`, `pipeline.instance`, `pipeline.runId`, `pipeline.attempt`, normalized
     environment). Push templates and pull adapters for the same system must emit identical values,
     enforced by a contract test per system. Without a run identity, a **heuristic** match is used:
     same repo + commit SHA + environment, finished within ±15 minutes, and never across conflicting
     run ids. Heuristic merges are labelled as such.
- When observations disagree, the system of record (pull) wins for status and timestamps, push fills
  fields pull lacks (commit SHA, version, artifacts), and a terminal status is never overwritten by
  `started`. Disagreements are recorded on the deployment for admins.
- `deploy.*` facts and every count (frequency, last deployed) are computed from `Deployment` rows,
  never from observations, so running both paths can't double count.
- Environment classification is per source: a mapping from environment names to classes, with
  `production` matched by convention (`prod*`, `production`, `live`) unless configured.

Schema: [deploy-events spec](../specs/deploy-events.md).

## Consequences

- One code path for every deploy source; adding a system is either a script in its pipeline or a pull
  adapter.
- Push only covers pipelines that adopt the step. Coverage itself becomes a visible signal
  (`deploy.signal_present`), shown as "unknown" rather than "never deployed".
- Merge-to-deploy time (backlog, Phase 4) falls out of commit SHA + PR merge facts.
- Teams can run push and pull side by side, e.g. while rolling out the pipeline step. The admin lens
  shows each source's overlap rate (share of deployments seen by both paths) so one path can be
  switched off once the other is trusted.
- The run identity fields become effectively required for exact matching. Senders that can't supply
  them still work but rely on the heuristic, which can mis-merge two deploys of the same commit to
  the same environment within 15 minutes. Accepted: both are real deploys of the same code, and the
  last-deployed date is unaffected.

## Alternatives considered

- **Pull connectors only:** needs credentials to every deploy system in the company.
- **Push only:** misses teams that never edit their pipelines.
- **Allow only one path per repo (no de-duplication):** simpler, but blocks gradual rollout of the
  push step and silently loses data when a team's configuration drifts.
