# Deploy Footing

Footing runs in a resource group of its own, like the platform's other products
([ADR-0021](adr/0021-poc-deploys-like-the-platform-products.md)). Any organization can deploy it from this repository
without a fork: everything that belongs to one deployment is in a **profile** and a **config file** that the
deployment keeps (best outside this repository). The image holds no deployment's values.

| What | Where |
| --- | --- |
| Azure resources | [`infra/main.bicep`](../infra/main.bicep), driven by [`scripts/deploy.ts`](../scripts/deploy.ts) |
| Image | [`Dockerfile`](../Dockerfile): Bun, `git`, Litestream 0.5.18 and its VFS. No config: the deploy mounts it |
| The deployment's values | a [profile](#the-profile) (JSON) and a [Footing config](#the-config) (YAML) |
| Build and deploy by hand | `bun scripts/deploy.ts --profile <file> --build local`: Docker buildx builds the image here and pushes it to `ghcr.io/nquandt/footing` (after `docker login ghcr.io`), then the deploy runs. No CI needed |
| The POC | [`deploy/poc/`](../deploy/poc): its profile and config, an example for others. Its workflow [`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml) deploys a tag `v*` ([The POC](#the-poc)) |
| Checks | [`.github/workflows/ci.yml`](../.github/workflows/ci.yml): `bun run check` and a Bicep compile; the job `test-sqliteless` runs the tests again on a sqliteless server |
| The CLI | standalone `footing` programs in the storage account's private container `cli`, served by the web app's "Install the CLI" page ([The CLI release](#the-cli-release)); never in the image |

## What a deployment needs

Placeholders: `<rg>` the resource group, `<sub>` the subscription ID, `<FQDN>` the app's host name (known after the
first deploy), `<suffix>` the first 8 hex of `sha256("<sub>/<rg>")` (the script prints the names).

| Value | Where it comes from | Profile field (environment variable) | Config |
| --- | --- | --- | --- |
| Resource group, region | your choice; the base deploy makes the group | `resourceGroup`, `location` | |
| Tenant ID | the Entra tenant of the subscription: `az account show --query tenantId -o tsv` | `tenantId` (`FOOTING_TENANT_ID`) | |
| Sign-in app client ID | the Entra app people sign in with ([Sign-in app](#sign-in-app)) | `clientId` (`FOOTING_CLIENT_ID`) | |
| Admins | Entra object IDs of the people who get the admin role (or the app role `Footing.Admin`; UPNs are deprecated) ([Who can use Footing](#who-can-use-footing)) | `admins` (`FOOTING_ADMINS`) | `identity.admins` |
| Who may use Footing | app roles of the sign-in app, or Entra group and object IDs ([Who can use Footing](#who-can-use-footing)) | | `identity.allowedGroups`, `identity.allowedPrincipals` |
| The Footing config | a YAML file you write from [`deploy/poc/footing.config.yaml`](../deploy/poc/footing.config.yaml) ([The config](#the-config)) | `footingConfig`, a path relative to the profile (flag `--footing-config`) | |
| Agent Plane URL and audience | the Agent Plane deployment that runs the judge ([Identities](#identities)) | optional `agentPlaneUrl` (`FOOTING_AGENT_PLANE_URL`): replaces `agent.client.baseUrl`, so a config in a repository can hold a placeholder (a `.invalid` host, which stops the deploy until the URL is given) | `agent.client.baseUrl`, `agent.client.auth.audience` |
| Agent Plane identity | existing user-assigned identity for `AgentPlane.Invoke`; the POC uses `footing-agentplane-id`; empty: `footing-id` | optional `agentPlaneIdentityId`, resource ID (`FOOTING_AGENT_PLANE_IDENTITY_ID`) | `agent.client.auth.clientId` tries `env:FOOTING_AGENT_PLANE_CLIENT_ID`, then `env:FOOTING_ID_CLIENT_ID` |
| Rule-pack repository | the repository that holds `rulepacks/<id>/` and its tags `rulepacks/<id>/v<version>` | | `agent.judge.rulePacks.repo` (and `.tag`) |
| GitHub App ID, key id, installation ID | your GitHub App ([GitHub App](#github-app)) | `githubAppId`, `githubAppKeyId`, `githubAppInstallationId` (`FOOTING_GITHUB_APP_*`) | a `github` connection with `auth: { type: app }` |
| Azure DevOps identity | the shared Basic managed identity ([Azure DevOps](#azure-devops-with-a-managed-identity)); empty: `footing-id` | `azureDevOpsIdentityId`, a resource ID (`FOOTING_AZURE_DEVOPS_IDENTITY_ID`, flag `--azure-devops-identity`) | an `azure-devops` connection with `auth: { type: managed-identity }` |
| Webhook callers | the client ID of Agent Plane's managed identity, only with run webhooks ([Run webhooks](#run-webhooks-from-agent-plane)) | `webhookCallerClientIds` (`FOOTING_WEBHOOK_CALLER_CLIENT_IDS`) | `agent.judge.callback.allowedCallers` |
| GitHub token (fallback) | a secret: only while there is no App | environment `GITHUB_READ_TOKEN`, never in a profile | `credentialRef: env:GITHUB_TOKEN`, `fallbackToPat: true` |
| The store (optional) | a sqliteless database ([The sqliteless store](#the-sqliteless-store)); absent: the SQLite file with Litestream | `store: { "url": "https://<host>/<db>/" }`; its token only from the environment `FOOTING_DB_TOKEN`, never in a profile | |

## The profile

A JSON object with the fields of the table; `$comment` is allowed. Identifiers only, never a credential. Each value
comes from the flag, else the profile, else its environment variable. The script has **no defaults** for any of
them: without `--profile` it stops, and it lists every required value that is missing with where to set it.
Required: `resourceGroup`, `location`, `tenantId`; for an app deploy also `clientId` and `footingConfig`.

```json
{
  "resourceGroup": "rg-footing",
  "location": "westeurope",
  "tenantId": "<tenant ID>",
  "clientId": "<client ID of the sign-in app>",
  "footingConfig": "footing.config.yaml",
  "admins": ["<your Entra object ID>"],
  "githubAppId": "<App ID>",
  "githubAppKeyId": "https://footingkv<suffix>.vault.azure.net/keys/footing-reader/<version>",
  "azureDevOpsIdentityId": "/subscriptions/<sub>/resourceGroups/<identity rg>/providers/Microsoft.ManagedIdentity/userAssignedIdentities/<name>",
  "agentPlaneIdentityId": "/subscriptions/<sub>/resourceGroups/<identity rg>/providers/Microsoft.ManagedIdentity/userAssignedIdentities/<name>",
  "webhookCallerClientIds": []
}
```

The POC's is [`deploy/poc/profile.json`](../deploy/poc/profile.json); its tenant, sign-in app, admins, GitHub App,
Agent Plane URL and optional Agent Plane identity come from the workflow's environment.

## The config

The Footing config ([configuration](specs/configuration.md)) is not in the image. The deploy reads the profile's
`footingConfig`, checks it with Footing's own loader (an invalid file stops the deploy before any change), and passes
its text as the secure Bicep parameter `footingConfig`. The template keeps it as the container app secret
`footing-config`, mounts it read-only (a Secret volume) at `/etc/footing/footing.config.yaml`, and sets
`FOOTING_CONFIG` to that file. `FOOTING_CONFIG_SHA256` carries the file's hash, so a changed config makes a new
revision (a changed secret alone does not).

Keep secrets out of the file: refer to them (`env:`, `kv:`), as the example does. A deployment writes its own file
from [`deploy/poc/footing.config.yaml`](../deploy/poc/footing.config.yaml): change the connections, the Agent Plane
`baseUrl` and `audience`, and `agent.judge.rulePacks.repo`. With `agent.client` set, `agent.judge.rulePacks.repo` is
required: Footing sends it, and the pack's tag (`agent.judge.rulePacks.tag`, default `rulepacks/{id}/v{version}`), in
each judge run's input, and the judge reads the pack there. Every pack version Footing assesses with must have that
tag in that repository ([rule packs](specs/rule-packs.md)).

For the POC, `agent.client.auth.clientId` uses ordered `env:` refs: `FOOTING_AGENT_PLANE_CLIENT_ID` first, then
`FOOTING_ID_CLIENT_ID`. Existing config files that refer only to `env:FOOTING_ID_CLIENT_ID` keep their current behavior.

To run the image elsewhere, mount a config and set `FOOTING_CONFIG` (see the [`Dockerfile`](../Dockerfile)).

## The sqliteless store

By default the app keeps its SQLite file on the replica's disk (an EmptyDir) and Litestream copies it to the storage
account (the handoff, [storage](specs/storage.md#backup-and-restore)). A deployment can instead keep the database in
a [sqliteless](https://github.com/nquandt/sqliteless) service (platform ADR 0017): the app then talks to it over Hrana
(HTTP) and has no file, no Litestream and no disk. Add to the profile:

```json
"store": { "url": "https://<sqliteless host>/footing/" }
```

- `store.url` is HTTPS with no credentials, query or fragment, and its path names the database and ends with `/`.
  Any other field of `store` is refused; a `token` (or `authToken`) field is refused: the token is a secret.
- The token (the bearer token of that database) comes only from the environment variable `FOOTING_DB_TOKEN` of the
  deploy. With `store` and no `FOOTING_DB_TOKEN` the deploy stops before any change, with exit code 2. The POC's
  workflow passes the secret `FOOTING_DB_TOKEN` of its environment to the Deploy step only.
- The URL can also come from the environment variable `FOOTING_STORE_URL` when the profile has no `store` (the profile
  field wins). The POC's workflow passes the secret `FOOTING_STORE_URL`, so that its public profile does not name the
  host of the database.
- The template then gives the app the secret `footing-db-token`, `FOOTING_DB_URL` (the URL) and `FOOTING_DB_TOKEN`
  (a reference to that secret). It sets no `FOOTING_DB_REPLICA_*` and no `LITESTREAM_*` variable, keeps no `storage-key`
  secret, and mounts no `data` volume. Still exactly one replica: the schedule, the proposal poller and the write queue
  of the store live in the server process.
- The storage account stays: the [CLI release](#the-cli-release) is there, and so is the Litestream copy, for a
  rollback. The base deploy does not change.
- A profile without `store` deploys as before: the same parameters, byte for byte (`scripts/deploy.test.ts`).

The server refuses to start with `FOOTING_DB_URL` and any setting of the file store (`FOOTING_STORE__PATH`,
`FOOTING_DB_REPLICA_*`, `LITESTREAM_REPLICA_URL`). It applies the migrations at start, as with the file. When the
service cannot be reached for a moment (a restart, a cold start: a reset connection or a 502, 503 or 504), a request
gets 503 with `Retry-After: 1`. To run the image with sqliteless elsewhere, set the two variables and no volume.

### Move a deployment to sqliteless

1. Stop Footing, so that nothing writes: deactivate the app's active revision. The writer does its last sync to Blob
   Storage at the stop and releases the lease.
2. Get the current database: `litestream restore -o footing.db abs://footingst<suffix>@litestream/footing-handoff`
   (Litestream 0.5, with `LITESTREAM_AZURE_ACCOUNT_KEY` set to a key of the storage account).
3. Import it into the Footing database of sqliteless with `warden import` (the sqliteless README has the arguments).
   The `schema_migrations` table comes with it, so the server applies only newer migrations.
4. Set the secret `FOOTING_DB_TOKEN` in the environment of the deploy (the POC: the `poc` environment of the
   repository), and add `"store": { "url": "https://<host>/footing/" }` to the profile.
5. Deploy (the release workflow, or `FOOTING_DB_TOKEN=... bun scripts/deploy.ts --profile <profile>`). The start line
   says `store: sqliteless https://<host>/footing/`; check `GET /healthz` and the inventory.

To go back: remove `store` from the profile and deploy. The file store then restores its last copy from Blob Storage
(the one of step 1): the writes made on sqliteless are not in it. To keep them, restore the sqliteless database to a
file first and import it in place of the Litestream copy, or accept their loss.

## First setup

Signed in with `az` as an owner of the subscription (or of the resource group), from a checkout of this repository
(`bun install` once).

1. **Base resources.**

   ```bash
   bun scripts/deploy.ts --profile <profile> --base-only --dry-run   # shows the changes
   bun scripts/deploy.ts --profile <profile> --base-only
   ```

   It creates the group, the identity `footing-id`, the logs, the
   environment `footing-env`, and the storage account with the blob containers `litestream` and `cli` (with
   footing-id's Storage Blob Data Reader on `cli`; [The CLI release](#the-cli-release)). Rerun it after a change
   to the base resources in `infra/main.bicep`. Add `--key-vault` for the [GitHub App](#github-app)'s key. With
   `FOOTING_CLI_UPLOADER_PRINCIPAL_ID=<object id>` (or the profile field `cliUploaderPrincipalId`) it also gives that
   service principal, the one that uploads the CLI release, Storage Blob Data Contributor on `cli`.

2. <a id="sign-in-app"></a>**Sign-in app.** An Entra app (for example "Footing") with ID tokens on and the redirect
   URI `https://<FQDN>/.auth/login/aad/callback` (add it after the first deploy). Its client ID is the profile's
   `clientId`. Container Apps authentication (Easy Auth) uses it: issuer `https://login.microsoftonline.com/<tenant
   ID>/v2.0`, audiences `api://<clientId>` and `<clientId>`; every path but `/healthz`, `/v1/version` and the ticket download
   `/cli/download` needs a sign-in. Signing in
   gives no role: add the app roles and assign people ([Who can use Footing](#who-can-use-footing)).

3. **The config and the identities.** Write the config ([The config](#the-config)); set up the
   [identities](#identities), the [GitHub App](#github-app) and [Azure DevOps](#azure-devops-with-a-managed-identity).

4. **First deploy**, from a clean checkout, with Docker and buildx:

   ```bash
   bun scripts/deploy.ts --profile <profile> --build local
   ```

   It builds `ghcr.io/nquandt/footing:v<version>-<commit>` for linux/amd64 with `docker buildx`, pushes it after `docker login ghcr.io`,
   deploys it, prints the URL and waits for `/healthz` to report the version. `--tag <tag>` names the image (for
   example a release tag); a tag already in GHCR is not built again. Add the redirect URI of step 2, then
   open the URL and sign in. `--dry-run` shows the changes (`az deployment group what-if`) and changes nothing.

The deploy builds no image in Azure. Without `--build local` the image must already be in GHCR, else the script stops
before any change and says how to get it. The image is public, so the app pulls it with no credential. The app deploy
needs Contributor of the group; the base deploy makes role assignments, so it needs Owner (or User Access Administrator).

### Upgrade from the sidecar

The first deploy removes the Litestream sidecar and restore init container. It keeps the old replica at `footing.db` and
uses the new `footing-handoff` path. When the new path has no replica, the server checks the old 0.3 `generations/`
layout, restores it with the pinned Litestream 0.3.13 binary and runs `PRAGMA integrity_check` before opening the writer.
Litestream 0.5.18 then writes only to the new path. Keep the old path until the imported database is verified; the deploy
does not delete it. The account key remains the credential, so no storage role change is needed. The old revision has no
write gate or handover record; the handoff guarantee starts when the new server takes the lease.

## Identities

| Identity | What it does | Where it lives |
| --- | --- | --- |
| `footing-id` | The container app's base identity: pulls the image, signs with the GitHub App key in Key Vault, reads the CLI release, and reads Azure DevOps when no separate ADO identity is set. It remains the Sand `footing` agent identity in the POC. | Footing's resource group (base deploy) |
| Agent Plane identity | The container app's identity for `agent.client.auth`; its client ID gets a token for the `AgentPlane.Invoke` app role. The POC uses `footing-agentplane-id`. | Existing user-assigned identity, optionally in another resource group |
| The judge's identity | The Sand identity the agent `footing` (persona `reader`) runs as: it clones the judged repositories and the rule-pack repository | One **shared** identity, `footing-id` style (below) |
| The Azure DevOps identity | Reads Azure DevOps for the inventory and, through Sand's Git proxy, for the judge's clones | One managed identity with a **Basic** seat, shared with Sand (below); may be in another resource group |

**The judge runs as one shared identity.** The agent `footing` has one environment identity
(`environments.<env>.entraAgentId` and the Sand identity it maps to, in the Agent Plane registry): in the POC this is
`footing-id`. It needs read access to every judged repository and to the rule-pack repository, and those organizations
in Sand's repository list. Because a sandbox of that identity could otherwise get a token for Agent Plane and start
runs as the Footing service, Sand's deployment denies Agent Plane's audience to every sandbox: the Sand deploy profile's
`tokenAudienceDeny` (`SAND_TOKEN_AUDIENCE_DENY`) lists Agent Plane's audience in both forms, its identifier URI and its
app ID (Sand `docs/agent-identity.md`, "Token audiences"). The agent definition records it with
`sandDeniesAgentPlaneAudience: true`.

**Agent Plane calls use a separate service identity.** Set `agentPlaneIdentityId` to the resource ID of the existing
user-assigned identity; the template attaches it and sets `FOOTING_AGENT_PLANE_CLIENT_ID`. Assign `AgentPlane.Invoke`
to that identity. Empty: the POC's config falls back to `footing-id` through `FOOTING_ID_CLIENT_ID`. Like the Azure
DevOps identity, it may live in another resource group; the deploy principal needs "Managed Identity Operator" on it.

**One Basic Azure DevOps identity serves Sand and Footing.** No second seat: the same user-assigned managed identity
is Sand's Azure DevOps Git credential and Footing's inventory reader.

- In Azure DevOps (once per organization, by an administrator): the identity is a user with access level **Basic**
  (Stakeholder has no Azure Repos in a private project), and a member of **Readers** in each project to assess. That
  is all Footing and the `reader` persona need (they clone and read). A later persona that pushes branches needs
  Contribute and Create branch in a group Sand's Git policies limit further; Footing itself never writes.
- In Footing: the profile's `azureDevOpsIdentityId` (its resource ID). The template attaches it next to `footing-id`
  and sets `FOOTING_AZURE_DEVOPS_CLIENT_ID` to its client ID ([Azure DevOps](#azure-devops-with-a-managed-identity)).
- In Sand: a named credential in the identities file, `"gitApps": { "<name>": { "host": "dev.azure.com",
  "managedIdentity": "<client ID>" } }`, and the judge identity's Git policy for `dev.azure.com` names it with
  `"app": "<name>"` (Sand `docs/azure-devops-design.md`, section 6). Sand's deploy assigns it to its control plane.

**The identity may live in another resource group** than Footing's or Sand's:

- Footing: yes. `azureDevOpsIdentityId` is a full resource ID; [`infra/main.bicep`](../infra/main.bicep) reads it as
  `existing` in its own group and subscription (`resourceGroup(<sub>, <group>)`) and attaches it. The principal that
  deploys the app needs `Microsoft.ManagedIdentity/userAssignedIdentities/*/assign/action` on it: "Managed Identity
  Operator" on the identity.
- Sand (checked at Sand `main` c5ad7c5): yes, within Sand's subscription. Its `scripts/deploy-control.ts` finds each `gitApps` managed identity by
  client ID with `az identity list --subscription <sub>` (all resource groups of that subscription; function
  `identityResourceIds`, lines 557-571), and passes the resource IDs to `infra/control.bicep` as
  `gitIdentityIds` (`deploy-control.ts` line 1007; `control.bicep` lines 65-66), which attaches them to the control plane (lines 226-230 and 392). An identity in
  another subscription is not found (the deploy stops: "the subscription has no user-assigned managed identity with
  that client ID"). Sand's default Azure DevOps credential (`--azure-devops-git-identity`) is different: the deploy
  makes `<prefix>-ado-git-id` in Sand's own group (lines 221-224) and sets `SAND_AZURE_DEVOPS_GIT_CLIENT_ID` to it
  (line 452), so a shared identity from elsewhere goes through `gitApps`, not the default. Sand's docs do not say
  which role the deployer needs on an identity in another group; Azure requires the same assign action ("Managed
  Identity Operator").

## GitHub App

Footing reads GitHub as an installation of a GitHub App, not with a person's token
([ADR-0013](adr/0013-change-request-identity-user-and-service.md)): read-only, limited to the repositories the App is
installed on, with tokens that last an hour. The App's private key is a non-exportable key in Key Vault: Footing sends
Key Vault the digest of the App JWT and Key Vault signs it, so the key never exists as a secret. `footing-id` has "Key
Vault Crypto User" on the vault (sign, no export). Footing then asks GitHub for an installation token (read-only
Contents and Metadata), keeps it until 5 minutes before it ends, lists repositories with `GET
/installation/repositories` and clones with `x-access-token:<token>`.

The example config has no token fallback: without `githubAppId` its connection fails with `no GitHub App id`. A
deployment that has no App yet can set `fallbackToPat: true` and `credentialRef: env:GITHUB_TOKEN` in its own config
and deploy with `GITHUB_READ_TOKEN` in the environment.

Cost: a standard Key Vault has no monthly fee; a software-key operation costs about $0.03 per 10,000. Footing signs
once per installation token: under 1,000 a month.

| Placeholder | Meaning |
| --- | --- |
| `<owner>` | the GitHub account or organization that owns the App and the repositories (`<owner>` in the config's `user:` or `org:`) |
| `<app name>` | the App's name, unique on GitHub, for example `Footing Reader (<owner>)` |
| `<homepage>` | any URL, for example your Footing's `https://<FQDN>` or your team's page |
| `<kv>` | the vault `footingkv<suffix>` |

Setup, once (an owner of the subscription; on github.com an owner of `<owner>`):

1. **Key Vault.** `bun scripts/deploy.ts --profile <profile> --base-only --key-vault` (`--dry-run` first). It makes
   `<kv>` (RBAC, standard, purge protection, soft delete 7 days) and gives `footing-id` "Key Vault Crypto User" on it.
2. **The App.** On `https://github.com/organizations/<owner>/settings/apps/new` (an organization) or
   <https://github.com/settings/apps/new> (a personal account): name `<app name>`, homepage `<homepage>`, Webhook
   "Active" cleared, repository permissions Contents: Read-only, Metadata: Read-only and Pull requests: Read-only (Footing reads the
   state of its draft pull requests; without it each read gets a 403) (nothing else), installable
   "Only on this account". Note the App ID.
3. **Private key.** On the App's page, "Generate a private key"; the browser downloads a `.pem`.
4. **Import the key, not exportable.** The vault is in RBAC mode: give yourself the right to import first (it can
   take a minute):

   ```bash
   az role assignment create --role "Key Vault Crypto Officer" --assignee-object-id "$(az ad signed-in-user show --query id -o tsv)" --assignee-principal-type User --scope "$(az keyvault show -n <kv> --query id -o tsv)"
   az keyvault key import --vault-name <kv> --name footing-reader --pem-file <file>.pem --protection software --exportable false --ops sign verify --query key.kid -o tsv
   ```

   The last line prints the key id, `https://<kv>.vault.azure.net/keys/footing-reader/<version>`: the profile's
   `githubAppKeyId`. `az keyvault key show --vault-name <kv> -n footing-reader --query attributes.exportable` must
   print `false`.
5. **Delete the `.pem`** (and empty the recycle bin). A new key is made on the App's page when needed.
6. **Install the App** on `<owner>`, "Only select repositories": the repositories to assess. The installation ID is
   the number at the end of the installation page's URL; optional (`githubAppInstallationId`): unset, Footing looks
   it up.
7. **Profile and config.** `githubAppId`, `githubAppKeyId` (and `githubAppInstallationId`) in the profile; in the
   config a `github` connection with `user: <owner>` (or `org:`) and `auth: { type: app, appId:
   env:FOOTING_GITHUB_APP_ID, key: env:FOOTING_GITHUB_APP_KEY, installationId: env:FOOTING_GITHUB_APP_INSTALLATION_ID
   }` (the template sets those variables). Deploy; it prints `deploy: GitHub as the App <id>`.
8. **Check** after the next scheduled run: no `github: no GitHub App id` warning, and the inventory has the
   installation's repositories only. Then delete any fallback token.

To change the key: generate a new one on the App's page, import it as a new version (step 4), set the new key id,
redeploy, then delete the old key on the App's page.

## Azure DevOps with a managed identity

Footing reads Azure DevOps as a managed identity, with no PAT and no secret ([open question 19](open-questions.md)).
The connection's `auth: { type: managed-identity, clientId }` asks the Container Apps identity endpoint for an Entra
token for Azure DevOps (resource `499b84ac-1321-427f-aa17-267ca6975798`), keeps it until 5 minutes before it ends, and
sends it as `Authorization: Bearer` to the REST API and to `git clone` (as `http.extraheader`, never in the URL).
Azure DevOps sees the identity as a user of the organization.

Which identity: the profile's `azureDevOpsIdentityId`, normally the shared Basic identity ([Identities](#identities)).
The template attaches it next to `footing-id` and sets `FOOTING_AZURE_DEVOPS_CLIENT_ID` to its client ID. Empty:
`footing-id` reads Azure DevOps (it then needs a seat of its own).

Setup, once per Azure DevOps organization:

1. **The identity.** It must be in the Entra tenant that backs the organization (Organization settings > Microsoft
   Entra). Note its resource ID and client ID: `az identity show --ids <resource id> --query "{id:id,
   clientId:clientId}"`. If the principal that deploys Footing is not an owner of it, an owner gives that principal
   "Managed Identity Operator" on it:

   ```bash
   az role assignment create --role "Managed Identity Operator" --assignee <deploying principal> --scope <resource id>
   ```

2. **In the organization** (an administrator, by hand: Azure DevOps has no Bicep for this), if Sand's setup has not
   done it already: Organization settings > Users > Add users, the identity by its name, access level **Basic**, and
   in each project to assess the group **Readers**. Not Contributors.
3. **The connection** in the config:

   ```yaml
   - id: ado-<organization>
     kind: azure-devops
     displayName: Azure DevOps · <organization>
     config:
       organization: <organization>
       projects: ["<project>"]            # or ["*"]: every project the identity can see
       auth: { type: managed-identity, clientId: env:FOOTING_AZURE_DEVOPS_CLIENT_ID }
   ```

   Without `clientId`, Footing asks for the system-assigned identity, which the container app does not have.
4. **Deploy** and check after the next scheduled run: the inventory lists the organization's repositories. A
   `rejected the credential (203)` error means Azure DevOps does not know the identity (step 2) or the tenant differs;
   `TF401019` on a clone means the identity is not in the project's Readers.

On a laptop there is no identity endpoint, so `managed-identity` fails with a message that says to use `bearer`
(`AZURE_DEVOPS_TOKEN` from `az account get-access-token --resource 499b84ac-1321-427f-aa17-267ca6975798`) or `pat`.

## Who can use Footing

Easy Auth lets in anyone of the tenant who gets a token for the sign-in app, people and apps alike. Footing gives a
role only to a person that the sign-in app's app roles or the config's allow lists name; anyone else gets `403` on
`/api/*`. An app-only token (a service: `idtyp: app`, or a client claim `azp`/`appid` with no delegated `scp`) gets no
role on `/api/*` at all, whatever app roles it holds; services call only `/hooks/*`, which checks them separately
([Run webhooks](#run-webhooks-from-agent-plane)). The admin endpoints (`/api/v1/admin/*`) need the admin role.

| Role | App role on the sign-in app (allowed member types: users/groups) | Config (`identity.*`) |
| --- | --- | --- |
| viewer | `Footing.Viewer` | |
| viewer, contributor | `Footing.Contributor` | `allowedPrincipals` (object IDs), `allowedGroups` (group IDs) |
| viewer, contributor, admin | `Footing.Admin` | `admins` (object IDs), `adminGroups` (group IDs) |

App roles are the way to go: they are in the token, need no group claims, and are managed in Entra. The group lists
work only when the sign-in app puts the `groups` claim in the token ("Token configuration" → groups claim; a person
in more than 200 groups gets no `groups` claim). `allowAnyTenantUser: true` gives every person signed in to the tenant
viewer and contributor (the behaviour of 0.2.0 and earlier); it is off by default, and the server warns at startup when it is
on. To also stop people without a role at sign-in, turn on "Assignment required" (`appRoleAssignmentRequired`) on the
sign-in app's enterprise app; then only assigned people and groups can sign in at all.

Entra steps (an owner of the sign-in app; Footing's deploy does not do them):

1. On the sign-in app add the app roles `Footing.Viewer`, `Footing.Contributor` and `Footing.Admin` (allowed member
   types: users/groups; value = display name): portal, App registrations → the app → App roles; or `az ad app update
   --id <clientId> --app-roles @roles.json`.
2. Assign them in Enterprise applications → the app → Users and groups (a group needs Entra ID P1).
3. Optional: turn on "Assignment required" on the enterprise app (`az ad sp update --id <clientId> --set
   appRoleAssignmentRequired=true`). A service that calls the hooks then needs its app role assignment
   (`Footing.Webhook`) as before.

Admins by UPN are deprecated: `identity.admins` (`FOOTING_ADMINS`) takes Entra object IDs (`az ad user show --id
<upn> --query id -o tsv`). An entry with `@` still matches the `preferred_username` or `upn` claim in this release (never
`email`), and the server warns at startup; the next release drops it.

## Run webhooks from Agent Plane

Optional ([agent tasks](specs/agent-tasks.md#webhooks)); the judge polls without them. `/hooks/agent-runs` stays
behind Easy Auth like every path but `/healthz` and `/v1/version`: **never exclude `/hooks/*` and never open another ingress**. Agent
Plane calls with an app-only Entra token from its managed identity; Easy Auth validates it and Footing checks the
caller again. To turn them on (Entra and Agent Plane steps):

1. **App role.** On the sign-in app add the app role `Footing.Webhook` (allowed member types: applications; value
   `Footing.Webhook`). Assign it to Agent Plane's managed identity (its service principal):

   ```bash
   az rest -m POST -u "https://graph.microsoft.com/v1.0/servicePrincipals/<agent plane MI object id>/appRoleAssignments" --body '{"principalId":"<agent plane MI object id>","resourceId":"<sign-in app service principal object id>","appRoleId":"<Footing.Webhook role id>"}'
   ```

2. **Agent Plane.** Register the Footing host as a callback host of the calling identity with the audience
   `api://<clientId>` (already in Easy Auth's `allowedAudiences`). A `whsec_` secret is optional.
3. **Config.** `agent.judge.callback` with `url: https://<FQDN>/hooks/agent-runs`, `allowedCallers: [<client ID of
   Agent Plane's managed identity>]` and, when Agent Plane gave a secret, `secretRef` (`kv:` or `env:`). `role`
   defaults to `Footing.Webhook`.
4. **Easy Auth.** The profile's `webhookCallerClientIds` (the same client IDs) goes to the Bicep parameter of that
   name: Easy Auth's `allowedApplications` becomes those IDs plus the sign-in app itself, so Easy Auth refuses tokens
   of any other app before the server sees them. Empty (the default): no change. After setting it, check that people
   still sign in.
5. **Check.** A request with no token is redirected to sign-in; a token of another app, or one without the role, is
   `403` from the server; Agent Plane's deliveries are `204` and the log has no `run webhook refused`.

## After the first deploy, check

- A header sent by a client doesn't reach the app as a signed-in person: `curl -H "x-ms-client-principal: <any>"
  https://<FQDN>/api/v1/me` must redirect to sign-in, not answer.
- Roles: a person with an app role (or on an allow list) opens Footing; a person without one gets `403` on `/api/*`;
  an app-only token gets `403` on `/api/*`; `/api/v1/admin/*` is `403` for anyone but an admin. The log has no
  `warning: identity` lines you did not expect.
- Litestream: the log has `litestream` lines for the replica, the container `litestream` in the storage account
  fills, and a restart (`az containerapp revision restart`) keeps the data.
- The schedule: `schedule: discover exited 0` and `schedule: assess exited 0` in the log (Log Analytics
  `footing-logs`, `ContainerAppConsoleLogs_CL`), the first one five minutes after start.

## Images

The images are in the GitHub Container Registry, `ghcr.io/nquandt/footing`, not in an Azure registry
([ADR-0023](adr/0023-images-in-ghcr.md)). The POC's workflow pushes `footing:<tag>` with its own token and deletes no
images. The package must be public (its visibility on the package's page, or `gh api -X PATCH user/packages/container/footing -f visibility=public`).

A deploy with a tag whose image already exists makes no new revision unless the config changed. To replace the image
under the same tag, delete that version of the package on GitHub first, push the new one
(`--build local`), deploy, then `az containerapp revision restart` the active revision so it pulls the new image.

## The CLI release

Engineers install the `footing` CLI from their Footing: the page **CLI** (`/cli`) of the web app, behind the same
sign-in as the rest. Anyone with a Footing role (viewer or more) may download it. The pattern is Sand's (its
`docs/release.md`): the deployment is the release channel of the organization, and the engineer needs only the
address and a work account.

- **Build.** [`scripts/build-cli.ts`](../scripts/build-cli.ts) cross-compiles `apps/cli/src/main.ts` on one Linux
  computer with `bun build --compile --target=<bun target>` into `dist/cli/<version>/`: `footing-windows-x64.exe`,
  `footing-linux-x64`, `footing-darwin-arm64`, `footing-darwin-x64` (about 65-100 MB each: Bun is inside), `SHA256SUMS`
  (`sha256sum -c` format) and `manifest.json` (version, commit, and the SHA-256 and size of each program).
  `--target <t>` builds fewer for a quick local check.
- **Upload.** The release workflow's job `cli` (after `image`, before `deploy`) builds the folder, checks it with
  `sha256sum -c`, signs in as `footing-deploy` (OIDC) and uploads it to the container `cli` of the storage account
  `footingst<suffix>` as `<version>/`, then `latest.json` (a copy of its manifest; `no-cache`). The folder goes first,
  so `latest.json` never names a folder that is not complete. It writes with `--auth-mode login` (no account key).
  The same files are attached to the GitHub release of the tag. A failed build or upload fails the job, and the
  deploy does not run. A redeploy of an older tag points `latest.json` back to it.
- **Serve.** The app reads the container with footing-id's Entra token (Storage Blob Data Reader on `cli`;
  `FOOTING_CLI_ACCOUNT`, `FOOTING_CLI_CONTAINER`). It only ever reads `latest.json` and the known files of a valid
  version ([api](specs/api.md#the-cli-release)).
- **Install.** The page shows the release and a button per system. "Show the install command" asks the server for a
  download ticket (10 minutes, sealed with a key of the server process) and gives one line: PowerShell on Windows
  (into `%LOCALAPPDATA%\footing\bin`, added to the user's `Path` once), `curl` on Linux and macOS (into
  `~/.local/bin`). The line checks the SHA-256 before it installs. A terminal has no sign-in, so the ticket is the
  permission for that one file; Easy Auth lets `/cli/download` through and the server checks the ticket. A download
  with the command gets no "from the internet" mark (no SmartScreen prompt, no macOS quarantine); the direct download
  link does. Nobody tested the macOS programs on a Mac yet.
- **Update.** `footing update --url <address>` (or `FOOTING_URL`) compares the CLI's version with the open
  `GET /v1/version` and points to the page; it does not download (it has no sign-in to Footing).

The container is private (`publicAccess: None`; the account has no anonymous blob access, TLS 1.2, Standard_LRS) and
both roles are on the container only, so neither identity reaches the Litestream copy through them. The account keeps
shared key access: Litestream 0.3 authenticates with the account key ([Not yet](#not-yet)).

**One-time grant for a release workflow.** The deploy app is only Contributor of the group, which cannot create
role assignments, so the owner gives it the upload role once, with the base deploy (Owner):

```bash
uploader=$(az ad sp show --id <app ID of footing-deploy> --query id -o tsv)
FOOTING_CLI_UPLOADER_PRINCIPAL_ID=$uploader bun scripts/deploy.ts --profile deploy/poc/profile.json --base-only
```

That also makes the container `cli` and footing-id's reader role. Without the base deploy the job `cli` fails at the
upload (403) and the release stops before the deploy. A deployment by hand needs no uploader: upload the folder with
any identity that has Storage Blob Data Contributor on `cli`, with the two `az storage blob` commands of the job.

## The POC

The owner's deployment: profile [`deploy/poc/profile.json`](../deploy/poc/profile.json) (`rg-footing`, centralus),
config [`deploy/poc/footing.config.yaml`](../deploy/poc/footing.config.yaml). A tag `v<version>` runs
[`deploy.yml`](../.github/workflows/deploy.yml): job `image` builds and pushes the image with GitHub Actions; the
job `cli` builds and uploads the [CLI release](#the-cli-release); the deploy job runs
`bun scripts/deploy.ts --profile deploy/poc/profile.json --tag <tag>`. Other
deployments do not run this workflow.

Its one-time setup, beyond [First setup](#first-setup):

1. **Deploy app** `footing-deploy`: an Entra app with a federated credential for the GitHub environment `poc`, and
   Contributor on `rg-footing` only, and Storage Blob Data Contributor on the container `cli` from the base deploy
   ([The CLI release](#the-cli-release)). GitHub sends the subject with the owner and repository IDs,
   `repo:<owner>@<owner id>/footing@<repo id>:environment:poc` (the plain `repo:<owner>/footing:...` form does not
   match: AADSTS700213).

   ```bash
   appId=$(az ad app create --display-name footing-deploy --query appId -o tsv)
   az ad sp create --id "$appId"
   az ad app federated-credential create --id "$appId" --parameters '{"name":"footing-poc-public","issuer":"https://token.actions.githubusercontent.com","subject":"repo:<owner>@<owner id>/footing@<repo id>:environment:poc","audiences":["api://AzureADTokenExchange"]}'
   az role assignment create --assignee "$appId" --role Contributor --scope "/subscriptions/<sub>/resourceGroups/rg-footing"
   ```

2. **Runner.** Every job runs on a GitHub-hosted runner (`ubuntu-24.04`, which has `az`); no self-hosted runner
   runs code of this repository.
3. **GitHub environment `poc`**, limited to the tags `v*`: `AZURE_CLIENT_ID` (the app ID of `footing-deploy`),
   `AZURE_TENANT_ID` (also the profile's `tenantId`), `AZURE_SUBSCRIPTION_ID`, and the profile values the profile file
   leaves out: `FOOTING_CLIENT_ID`, `FOOTING_ADMINS`, `FOOTING_AGENT_PLANE_URL`, `FOOTING_GITHUB_APP_ID`,
   `FOOTING_GITHUB_APP_KEY_ID`, `FOOTING_GITHUB_APP_INSTALLATION_ID` (optional), `FOOTING_AZURE_DEVOPS_IDENTITY_ID`
   (optional). Store them as environment **secrets** (`gh secret set <name> -e poc -R <repo>`), so the run logs
   mask them; the workflow still reads a variable of the same name when there is no secret.

A manual run redeploys a tag. The `poc` environment accepts tag refs only, so run the workflow from the tag too:
`gh workflow run deploy.yml -R <repo> --ref v<version> -f tag=v<version>` (from `main` the jobs are refused).

### The platform dashboard

Optional, as for the platform's other products (nquandt/platform `dashboard/README.md`, "Register a product"). Without
these settings Footing deploys and runs as before and does not show on the dashboard.

- **Deploys.** After the deploy, the step "Register with the platform dashboard" of `deploy.yml` runs
  `bun apps/server/src/vendor/platform-status.ts register --product footing ...`: it takes a token for the dashboard
  with `az` (the workflow is signed in as `footing-deploy`), reads `api` and `requires` from the app's open
  `GET /v1/version`, and posts the deploy. It never fails the deploy. It needs the `poc` secrets
  `PLATFORM_DASHBOARD_URL` and `PLATFORM_DASHBOARD_AUDIENCE` (`api://<dashboard client ID>`), and on the dashboard's
  side: the app role `Platform.Register` of the dashboard's Entra app assigned to `footing-deploy`, and
  `"footing": "<app ID of footing-deploy>"` in the dashboard's `DASHBOARD_REGISTRARS` (then redeploy the dashboard).
- **Live status.** The server answers the dashboard over iroh (`platform/status/1`; `apps/server/src/status.ts`,
  `apps/server/src/vendor/platform-status.ts`, the optional package `@number0/iroh`) when the app has
  `PLATFORM_STATUS_KEY` and `PLATFORM_DASHBOARD_IDS`. Set the `poc` secrets `PLATFORM_STATUS_KEY` (`openssl rand -hex
  32`; keep it, so the endpoint ID does not change) and `PLATFORM_DASHBOARD_IDS` (the `endpointId` of the dashboard's
  `GET /v1/version`). The deploy gives them to the app (the key as the Container Apps secret `platform-status-key`)
  only when both are set and valid; otherwise it warns and the status is off. A deploy by hand reads them from the
  environment.

## Not yet

- The agent host and runner jobs (ADR-0009's later phases).
