# Spec: Infrastructure

Status: **Draft** · Code: `infra/`

Implements [ADR-0009](../adr/0009-azure-container-apps-existing-resource-group-bicep.md). The
subscription and resource group already exist; nothing here creates or changes them.

## Layout

```
infra/
  main.bicep                    targetScope = 'resourceGroup'
  modules/
    identity.bicep              user-assigned managed identity
    monitoring.bicep            Log Analytics (or existing)
    registry.bicep              ACR (or existing)
    keyvault.bicep              Key Vault, RBAC mode (or existing)
    storage.bicep               storage account: blobs litestream, artifacts, agent-artifacts; queues footing-jobs, agent-runs
    environment.bicep           Container Apps environment (or existing)
    server.bicep                container app footing-server (+ litestream sidecar, restore init container)
    runner.bicep                container apps job footing-runner (event-triggered)
    agent-host.bicep            container app footing-agent-host (internal ingress, + litestream) — POC, removable
    agent-sandbox.bicep         container apps job footing-agent-sandbox (event-triggered) — POC, removable
    roles.bicep                 role assignments (optional)
  env/
    dev.bicepparam
    prod.bicepparam
  README.md                     prerequisites, deploy, rollback, restore drill
```

## Parameters

| Parameter | Default | Notes |
| --- | --- | --- |
| `namePrefix` | `footing` | Resource names `<prefix>-<env>-<type>`; storage/ACR names sanitized. |
| `env` | — | `dev` \| `prod` |
| `location` | `resourceGroup().location` | |
| `tags` | `{}` | Merged onto every resource. |
| `existingLogAnalyticsWorkspaceId` | `''` | Reuse when set. |
| `existingContainerAppsEnvironmentId` | `''` | Reuse when set (must be in a region and VNet setup we can deploy into). |
| `existingAcrName` | `''` | Reuse when set; can be in another RG (resource id param). |
| `existingKeyVaultName` | `''` | Reuse when set. |
| `serverImage` / `runnerImage` | — | Full image refs with digest. |
| `deployAgentHost` | `true` | Phase 3 (Propose). `false` once Footing uses Sand / Agent Plane; then set `agentRunApiUrl`. |
| `agentHostImage` / `agentSandboxImage` | — | Full image refs with digest. |
| `agentRunApiUrl` | `''` | External Agent Run API base URL when `deployAgentHost = false`. |
| `agentSandboxMaxParallel` | `5` | KEDA max executions for sandboxes. |
| `entraClientId` | — | App registration for sign-in (created outside Bicep). |
| `entraClientSecretName` | `entra-client-secret` | Secret in Key Vault. |
| `allowedGroupIds` | `[]` | Optional: restrict sign-in to groups. |
| `createRoleAssignments` | `true` | `false` when the deployer can't write role assignments. |
| `runnerMaxParallel` | `10` | KEDA max executions. |
| `runnerCpu` / `runnerMemory` | `1.0` / `2Gi` | Per execution. |

## Resources

| Resource | Config |
| --- | --- |
| Managed identity `footing-<env>-id` | Used by server, runner, agent host and sandbox. (A separate identity for the agent pieces is an easy split if security asks for it.) |
| Storage account | `allowBlobPublicAccess: false`, `minimumTlsVersion: TLS1_2`, shared key access disabled unless Litestream needs it (see risk). Containers `litestream`, `cli` (the CLI release: footing-id has Storage Blob Data Reader on it, the release's deploy app Storage Blob Data Contributor; [deploy](../deploy.md#the-cli-release)), `artifacts`, `agent-artifacts`; queues `footing-jobs`, `agent-runs`. |
| Key Vault | RBAC authorization; soft delete + purge protection. Secrets listed below. |
| `footing-server` container app | `activeRevisionsMode: Single`, `minReplicas: 1`, `maxReplicas: 1`, external ingress, Container Apps auth (Entra) with `excludedPaths: ["/internal/*", "/api/events/*", "/api/webhooks/*", "/healthz", "/v1/version"]` and the **token store** enabled (Blob) so the server can do Entra OBO to Azure DevOps for user-mode PRs. Containers: `server` (Bun), `litestream` sidecar. Init container: `litestream restore -if-replica-exists -if-db-not-exists`. Volume: `EmptyDir` at `/data`. Health probes on `/healthz` (liveness) and `/readyz` (DB open + Blob lease held). Env: `AGENT_RUN_API_URL` (agent host internal FQDN, or `agentRunApiUrl`). |
| `footing-runner` container apps job | `triggerType: Event`, KEDA `azure-queue` scaler on `footing-jobs` (MI auth), `parallelism: 1`, `replicaCompletionCount: 1`, `maxExecutions: runnerMaxParallel`, `replicaTimeout: 1800`. Env: `FOOTING_SERVER_URL` (internal FQDN). No model keys. The runner image includes `git` (collect clones repos, [ADR-0019](../adr/0019-collect-content-from-a-clone.md)); a clone lives in the execution's temporary storage and is deleted when the job ends, so ephemeral storage must cover `collect.concurrentClones` × the largest repo under `collect.maxRepoBytes`. |
| `footing-agent-host` container app (POC, Phase 3) | Same single-writer pattern as the server (1 replica, single revision, `EmptyDir` + Litestream to `litestream/agent-host/`). **Internal ingress only**. Serves Propose only. Env: Key Vault refs for `agent-host-api-key`, `agent-github-pat`, `agent-ado-pat`, `agent-host-login-key` (encrypts engineers' Copilot logins). |
| `footing-agent-sandbox` container apps job (POC, Phase 3) | `triggerType: Event`, KEDA `azure-queue` scaler on `agent-runs`, one execution per run, `replicaTimeout: 1800`, `maxExecutions: agentSandboxMaxParallel`. Env: `AGENT_HOST_URL` (internal FQDN), Foundry endpoint, Key Vault ref for the Foundry key. On-behalf-of runs get the engineer's Copilot token from the host at claim, not from env. |
| Role assignments | MI → AcrPull (ACR), Storage Blob Data Contributor, Storage Queue Data Contributor (storage), Key Vault Secrets User and Key Vault Crypto User (vault; the latter signs the GitHub App JWT with the non-exportable App key). |

## Key Vault secrets (created outside Bicep, by name)

`github-reader-private-key`, `github-contributor-private-key`, `github-contributor-client-secret` (user
authorization), `github-webhook-secret`, `ado-service-hook-secret`, `entra-client-secret`,
`footing-job-token-key` and `user-token-encryption-key` (generated at first deploy if missing). Agent
host (POC): `agent-host-api-key`, `agent-github-pat`, `agent-ado-pat`, `agent-host-login-key`,
`foundry-api-key` (sandbox, Phase 3 POC host only; Judge makes no model call, 2026-12-09).

## Prerequisites (outside the template)

1. Resource group exists; deployer has **Contributor** on it (plus **Role Based Access Control
   Administrator** or Owner if `createRoleAssignments=true`).
2. Entra app registration for sign-in (redirect URI = server FQDN + `/.auth/login/aad/callback`), with
   delegated **Azure DevOps `user_impersonation`** permission and admin consent (user-mode PRs via OBO).
3. GitHub Apps registered (reader, contributor) on each GitHub host; reader installed on target orgs;
   contributor app with user authorization enabled and callback URL set.
4. ADO: the managed identity (`footing-id`, or an existing user-assigned identity attached with
   `azureDevOpsIdentityId`) added to each ADO organization with Basic access (Stakeholder has no Repos in private
   projects) and in the Readers group of the target projects ([deploy](../deploy.md#azure-devops-with-a-managed-identity)).
5. Agent Plane for Judge (no model resource, 2026-12-09): assign `AgentPlane.Invoke` to the identity selected by
   `agentPlaneIdentityId` (or `footing-id` when empty); the separate Sand agent identity `footing` needs read access to
   every judged repository (GitHub and ADO), with those orgs in Sand's repository list
   ([configuration](configuration.md#deployment-configuration)).
6. POC agent host: read-only GitHub fine-grained PAT and ADO PAT (Code: read) from a service account,
   stored in Key Vault.

## Deploy

```bash
az deployment group create \
  --resource-group <existing-rg> \
  --template-file infra/main.bicep \
  --parameters infra/env/dev.bicepparam \
  --parameters serverImage=<acr>/footing-server@sha256:... runnerImage=<acr>/footing-runner@sha256:...
```

`what-if` runs first in CI. Outputs: server FQDN, MI client id, and, when
`createRoleAssignments=false`, the list of required role assignments.

## CI/CD (described, not in the docs PR)

GitHub Actions with OIDC federated credentials to an Entra app scoped to the resource group: build →
test → image build and scan → push to ACR → `what-if` → deploy (manual approval for prod). Adding
workflow files may need a person with workflow push rights.

## Risks

- **Single replica:** brief downtime on deploy/restart (single revision mode, writer lease). Accepted for
  the POC ([ADR-0003](../adr/0003-sqlite-single-writer-with-litestream.md)).
- **Litestream + managed identity on Azure Blob:** to verify in the first infra spike. Fallback: enable
  shared key on the storage account and give Litestream the key from Key Vault.
- **Existing Container Apps environment** may be VNet-injected with egress rules that block GitHub, ADO
  or Foundry. Check before reusing.
