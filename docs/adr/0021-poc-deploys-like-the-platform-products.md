# ADR-0021: The POC deploys like the platform's products: its own resource group, tag releases

- Status: Accepted
- Date: 2026-12-08

## Context

[ADR-0009](0009-azure-container-apps-existing-resource-group-bicep.md) is written for a company install: a
resource group someone else made, bring-your-own shared resources, Contributor at most. Before that, Footing
needs a deployment we can use every day, against the test repos. The owner's other products (Sand, the platform
dashboard, and the rest) already run in a shared pay-as-you-go subscription, each in the same shape (platform
ADR 0008 and 0010): its own resource group, its own deploy app trusted only for its repository's `poc`
environment, `infra/main.bicep` driven by `scripts/deploy.ts`, and a release on each `v<version>` tag. The
work subscription and its resource groups are not used.

## Decision

- **Shape.** Footing joins the shared subscription the way the products do: everything in `rg-footing`
  (`footing-id`, `footing-env`, `footing-logs`, the registry `footing<suffix>`, the storage account
  `footingst<suffix>`, the container app `footing`), where the suffix is the first 8 hex of
  sha256("<subscription>/<group>"). Nothing is shared with the other products' groups. Footing depends on them
  only through their APIs (later: the platform dashboard's registration, Sand or Agent Plane for agent runs).
- **Two modes**, as the platform dashboard. The owner runs `bun scripts/deploy.ts --base-only` once (and after a
  change to the base): it creates the group, the registry, the identity and its AcrPull, the environment, logs and
  storage. Each release deploys only the container app, from GitHub Actions (`.github/workflows/deploy.yml`) with
  OIDC as `footing-deploy`, which is Contributor of `rg-footing` and nothing else. GitHub Actions never creates the
  group: that would need rights at subscription scope.
- **Release.** Tag `v<version>` (the root `package.json` version) runs the checks, builds the image, deploys, and
  waits for `/healthz` to report the new version. A manual run redeploys a tag. *Amended 2026-12-09:* the image is
  built by GitHub Actions (job `image` of `deploy.yml`: a GitHub-hosted runner, `docker/build-push-action` with the
  GitHub Actions cache) and pushed to the registry, which only stores images; it was `az acr build`, an ACR Task
  whose build time is billed. The deploy script builds nothing: a missing image stops it, unless `--build local`
  (the local `docker buildx`, for a computer with no CI). Before each deploy the workflow deletes old images (newest
  10 version tags, the tag being deployed and the live image stay), so the Basic registry stays under its 10 GB.
  *Amended 2026-12-13 ([ADR-0023](0023-images-in-ghcr.md)):* the images are in GHCR; no Azure registry, no cleanup step.
- **One container app, one replica, always on.** The server serves the API and the web app and runs
  `discover` + `assess` on a timer (`schedule.everyHours`) as child processes of the CLI. No runner job yet
  ([ADR-0008](0008-stateless-runners-in-container-apps-jobs.md) stays the plan when collection outgrows this).
- **Database per [ADR-0003](0003-sqlite-single-writer-with-litestream.md).** SQLite in WAL mode on the replica's
  EmptyDir; an init container restores it from Blob storage with Litestream, and a Litestream sidecar replicates
  every change. Not on Azure Files (the platform dashboard's choice): WAL needs shared memory a file share can't
  give, and the CLI and server both write.
- **Sign-in** with Container Apps authentication (Entra app "Footing (POC)"); only `/healthz` is open. The server
  reads the person from `X-MS-CLIENT-PRINCIPAL` (`identity.kind: easyauth`).
- **Secrets.** The GitHub read token is a secret of the `poc` environment, passed as a secure template
  parameter into a container app secret. The storage key goes from `listKeys()` into a container app secret.
  No Key Vault in the POC. *Amended 2026-12-10:* GitHub is read as a GitHub App whose key is a non-exportable Key
  Vault key (the vault `footingkv<suffix>`); the token is only a fallback. The `poc` environment holds its settings as
  secrets, accepts tag refs only, and every job runs on a GitHub-hosted runner ([deploy](../deploy.md#the-poc)).

## Consequences

- Deploying is a tag, as for the other products; the owner's one-time setup is in [docs/deploy.md](../deploy.md).
- About one always-on 0.5 vCPU replica plus a Basic registry and a little storage: a small monthly cost (not
  measured yet). Scale to zero would stop the schedule and the Litestream sidecar.
- Litestream gives a copy at most seconds old; a lost replica restores from it on the next start. Two replicas
  would corrupt the database: `maxReplicas` is 1 and the revision mode single. A deploy briefly overlaps two
  revisions; the old one's last writes may be lost (acceptable for a POC whose data is rebuilt by the next assess).
- To check on the first deploy: that a client can't send its own `X-MS-CLIENT-PRINCIPAL` past Easy Auth, that
  Litestream's `abs://` replica restores, and that the image's `git` clones through the app's network.
- ADR-0009 still holds for company installs; this deployment is not that template.

## Alternatives considered

- **Deploy into the work subscription** per ADR-0009: not ours to use for the POC.
- **Create the resource group from GitHub Actions**: needs a deploy app with rights at subscription scope,
  which the products' shape avoids.
- **SQLite on Azure Files** (the platform dashboard): only with journal mode delete and one process; Footing's
  CLI and server write the same file.
- **Postgres** now: more cost and a second store adapter before the POC needs it.
