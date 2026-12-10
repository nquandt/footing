# ADR-0009: Deploy to Azure Container Apps in an existing subscription and resource group, with Bicep

- Status: Proposed (for company installs; the POC deploys per [ADR-0021](0021-poc-deploys-like-the-platform-products.md))
- Date: 2026-12-07 (revised 2026-12-08 by [ADR-0018](0018-run-definition-and-owner-judge-direct-call.md): the server calls Foundry for Judge; agent host from Phase 3)

## Context

The target subscription and resource group are created outside this project and already exist. The
deploying identity may have Contributor on the resource group but not Owner, and probably can't create
Entra app registrations. Some shared infrastructure (Log Analytics, Container Apps environment,
container registry, Foundry resource) may already exist and should be reused rather than duplicated.

## Decision

- Infrastructure as code in **Bicep**, `targetScope = 'resourceGroup'`. The templates never create or
  modify the resource group or anything at subscription scope.
- Deploy with `az deployment group create -g <rg> -f infra/main.bicep -p infra/env/<env>.bicepparam`.
- **Bring-your-own for shared resources.** Each of these is either created or referenced by an
  `existing*` parameter: Log Analytics workspace, Container Apps environment, Azure Container Registry,
  Key Vault, Foundry (Azure AI Services) endpoint.
- **Always created:** user-assigned managed identity, storage account (blobs `litestream`, `artifacts`,
  `agent-artifacts`; queues `footing-jobs`, `agent-runs`), `footing-server` container app,
  `footing-runner` container apps job, and, from Phase 3 (Propose), the POC agent host
  (`footing-agent-host` container app, internal ingress; `footing-agent-sandbox` container apps job),
  removable once Footing moves to Sand / Agent Plane ([ADR-0017](0017-pi-based-agent-host.md),
  [ADR-0018](0018-run-definition-and-owner-judge-direct-call.md)).
- **Role assignments** (AcrPull, Storage Blob Data Contributor, Storage Queue Data Contributor, Key Vault
  Secrets User, and a Foundry role for the server, which calls Foundry for Judge) are created when
  `createRoleAssignments = true`. If the deployer lacks
  `Microsoft.Authorization/roleAssignments/write`, set it to `false`; the deployment outputs the exact
  assignments an administrator must create.
- **Prerequisites done outside Bicep** and passed in as parameters or Key Vault secrets: Entra app
  registration for sign-in (with delegated Azure DevOps permission for user-mode PRs), GitHub Apps and
  private keys, ADO service principal access, agent host PATs, Foundry deployment (key only as fallback).
- Public ingress with Container Apps built-in authentication (Entra) for the POC. VNet integration and
  private endpoints are a later, additive change.

Details: [infrastructure spec](../specs/infrastructure.md).

## Consequences

- Works with the least privilege we can expect on a pre-made resource group.
- More parameters than a greenfield template. Mitigated with one `.bicepparam` file per environment
  and sensible defaults.
- CI/CD (GitHub Actions with OIDC federated credentials to Azure) is described in the spec but not
  added in the docs PR.

## Alternatives considered

- **Terraform:** good, but needs a state backend in the subscription; Bicep needs nothing extra and
  matches Azure-native ops.
- **`azd`:** convenient, but defaults to creating resource groups; we'd fight its conventions.
