# Spec: Deploy events

Status: **Draft** · Server: `apps/server/src/deployments` · Sources: `packages/connectors/deploy-events`

Implements [ADR-0011](../adr/0011-standard-deploy-event.md).

## Event: `footing.deployment.v1`

CloudEvents 1.0, structured JSON mode.

```json
{
  "specversion": "1.0",
  "type": "footing.deployment.v1",
  "source": "azure-pipelines/contoso/Payments",
  "id": "c3f7c1e2-…",
  "time": "2026-12-07T14:03:11Z",
  "datacontenttype": "application/json",
  "data": {
    "repository": {
      "key": "azure-devops:dev.azure.com/contoso/Payments/payments-api",
      "url": "https://dev.azure.com/contoso/Payments/_git/payments-api"
    },
    "commitSha": "9f1c2ab…",
    "environment": { "name": "prod-eastus", "class": "production" },
    "status": "succeeded",
    "startedAt": "2026-12-07T13:55:02Z",
    "finishedAt": "2026-12-07T14:03:09Z",
    "version": "2026.12.7.3",
    "artifacts": [{ "kind": "container-image", "ref": "acr.example.io/payments-api@sha256:…" }],
    "pipeline": {
      "system": "azure-pipelines",
      "instance": "dev.azure.com/contoso/Payments",
      "runId": "4711",
      "attempt": 1,
      "url": "https://…"
    }
  }
}
```

| Field | Required | Notes |
| --- | --- | --- |
| `repository.key` or `repository.url` | one of | URL is normalized to a canonical key. |
| `commitSha` | recommended | Needed for merge-to-deploy time. |
| `environment.name` | yes | |
| `environment.class` | no | `production` \| `non-production`. If absent, classified by the source's mapping, then by name convention (`prod`, `production`, `live`, `prd`). |
| `status` | yes | `started` \| `succeeded` \| `failed` \| `cancelled`. Only `succeeded` updates `deploy.*.last_at`. |
| `startedAt` / `finishedAt` | `finishedAt` for terminal status | |
| `pipeline.system` | recommended | `azure-pipelines`, `github-actions`, `octopus`, `codepipeline`, … |
| `pipeline.instance` | with `runId` | Where run ids are unique: ADO `org/project`, GitHub `host/owner/repo`, Octopus `server/space`, AWS `account/region/pipeline`. |
| `pipeline.runId` | recommended | The system's run / release / deployment id. With `system` + `instance` it gives an exact de-duplication key. |
| `pipeline.attempt` | no | Default `1`. A re-run of a stage is a new attempt and a separate deployment. |

## Push endpoint

```
POST /api/events/deployments
Content-Type: application/cloudevents+json        (or application/cloudevents-batch+json, max 100)
Authorization: Bearer <source token>              or  X-Footing-Signature: sha256=<hmac of body>
```

- Source tokens are created in the admin lens per deploy source, shown once, stored hashed.
- Idempotent on CloudEvents `source` + `id` (delivery layer). Cross-path de-duplication is described
  [below](#de-duplication).
- Responses: `202` accepted; `400` schema errors listed; `401`; `409` duplicate (treated as success
  by the senders).
- Events for repos Footing doesn't know are stored in quarantine with the reason; admins map or discard.

## Sender snippets (shipped in `integrations/`)

- Azure Pipelines: a template step (`templates/footing-deploy-event.yml`) using `curl`, reading
  `Build.Repository.Uri`, `Build.SourceVersion`, `Environment.Name`, and for the run identity
  `System.CollectionUri` + `System.TeamProject` (instance), `Build.BuildId` (runId),
  `System.StageAttempt` (attempt).
- GitHub Actions: a composite action `footing/deploy-event` using `github.repository`, `github.sha`, the
  job's `environment`, and `github.run_id` / `github.run_attempt`.
- Octopus: a step template (PowerShell/bash) using `Octopus.Release.Number` and package metadata to
  find the commit, and `Octopus.Deployment.Id` (runId) within `Octopus.Web.ServerUri` + space (instance).
- Generic: a 10-line shell script.

## Pull sources (when push isn't adopted)

| Source | API | Phase |
| --- | --- | --- |
| Azure Pipelines | Environments → deployment records (`_apis/distributedtask/environments/{id}/environmentdeploymentrecords`) | 4 |
| GitHub Deployments | `GET /repos/{o}/{r}/deployments` + statuses | 4 |
| Octopus | `/api/{space}/deployments` + releases' build information | later |
| AWS CodePipeline | `ListPipelineExecutions` with source revisions | later |

Each emits `footing.deployment.v1` into the same ingestion function, with the same `pipeline.*`
values the push template for that system sends, so push and pull reports of one deploy match exactly.

## De-duplication

A deploy can be reported more than once: retries of one push, redelivery, and the same deploy seen
by both a push step and a pull adapter (e.g. while a team rolls out the pipeline step). Ingestion
keeps every report, and counts each real deploy once.

### Model

- **`DeploymentObservation`**: one row per received event. Unique on (`source`, `id`). Keeps the raw
  payload (blob ref), path (`push` \| `pull`), source id, received time and match result.
- **`Deployment`**: one row per real deploy. Unique on `deploymentKey`. Fields resolved from its
  observations. Facts and rollups read only this table.

### Matching (in order)

1. **Exact:** if the observation has `pipeline.system`, `pipeline.instance` and `pipeline.runId`:

   ```
   deploymentKey = sha256(system | lower(instance) | runId | attempt | normalizedEnvironment)
   ```

   `normalizedEnvironment` = lowercased, trimmed environment name after the source's alias mapping
   (e.g. pull reports environment id `12` → `prod-eastus`). Same key → same deployment.
2. **Heuristic:** otherwise, find a deployment for the same repo with the same `commitSha` and
   normalized environment whose `finishedAt` (or `startedAt` for `started` events) is within ±15
   minutes. Never match a deployment whose observations carry a *different* exact run identity. If
   exactly one candidate matches, merge and mark `matchQuality: heuristic`; if several match, take the
   closest in time and record the ambiguity.
3. **New:** no match → new deployment. Its key is the exact key when available, else
   `sha256(repoKey | commitSha | env | observationId)`.

A later observation with an exact key can *upgrade* a heuristic deployment: if the deployment has no
exact key yet, it adopts the new one and `matchQuality` becomes `exact`.

All matching for one repo runs inside one write transaction on the single-writer server
([ADR-0003](../adr/0003-sqlite-single-writer-with-litestream.md)), so concurrent push and pull reports
can't create two rows.

### Field resolution

| Field | Rule |
| --- | --- |
| `status` | Terminal (`succeeded`, `failed`, `cancelled`) beats `started`. Two different terminal values: pull wins (system of record); conflict recorded. |
| `startedAt`, `finishedAt` | Pull first, then push; earliest `startedAt`, latest `finishedAt` within the same path. |
| `commitSha`, `version`, `artifacts` | First non-null; push usually supplies these when pull can't. Different non-null `commitSha` values on one deployment are a conflict: keep the pull value and flag it. |
| `environment.class` | Source mapping, then convention; recorded per observation, resolved once per deployment. |

Conflicts appear on the deployment in the admin lens; they never block ingestion.

### Contract tests

For each system with both a push template and a pull adapter, a fixture run is fed through both. The
test asserts both produce the same `deploymentKey`. That guarantee is what makes running both safe.

### Overlap metric

Per deploy source: share of deployments in the last 30 days with observations from both paths. Shown
in the admin lens to decide when one path can be switched off.

## Facts updated

`deploy.signal_present`, `deploy.production.last_at`, `deploy.production.last_sha`; later
`deploy.merge_to_deploy_p50_days`. A repo with no signal shows "deploy data not connected", never
"never deployed".
