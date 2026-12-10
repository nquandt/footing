# Deploy the POC

Footing runs in its own resource group `rg-footing` in the shared pay-as-you-go subscription, like the
platform's other products ([ADR-0021](adr/0021-poc-deploys-like-the-platform-products.md)). A tag `v<version>`
deploys it; the owner does the setup below once.

| What | Where |
| --- | --- |
| Azure resources | [`infra/main.bicep`](../infra/main.bicep), driven by [`scripts/deploy.ts`](../scripts/deploy.ts) |
| Image | [`Dockerfile`](../Dockerfile): Bun, `git`, Litestream; config [`deploy/poc/footing.config.yaml`](../deploy/poc/footing.config.yaml) |
| Release | [`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml): tag `v*`, or run it by hand with a tag |
| Checks | [`.github/workflows/ci.yml`](../.github/workflows/ci.yml): `bun run check` and a Bicep compile |

## First setup (once, by the owner)

Signed in with `az` as an owner of the subscription. `<sub>` is the subscription id.

1. **Base resources.** From the repository root:

   ```bash
   bun scripts/deploy.ts --base-only
   ```

   It creates `rg-footing` (centralus), the registry, the identity `footing-id` and its AcrPull, the logs, the
   environment `footing-env`, and the storage account with the blob container `litestream`. `--dry-run` shows the
   changes first. Rerun it after a change to the base resources in `infra/main.bicep`.

2. **Deploy app** `footing-deploy`, as for the products: an Entra app with a federated credential for the
   environment `poc`, and Contributor on `rg-footing` only. GitHub sends the subject with the owner and repository
   ids, `repo:nquandt@57432850/footing@1487970434:environment:poc` (the plain `repo:nquandt/footing:...` form
   does not match: AADSTS700213).

   ```bash
   appId=$(az ad app create --display-name footing-deploy --query appId -o tsv)
   az ad sp create --id "$appId"
   az ad app federated-credential create --id "$appId" --parameters '{"name":"footing-poc","issuer":"https://token.actions.githubusercontent.com","subject":"repo:nquandt@57432850/footing@1487970434:environment:poc","audiences":["api://AzureADTokenExchange"]}'
   az role assignment create --assignee "$appId" --role Contributor --scope "/subscriptions/<sub>/resourceGroups/rg-footing"
   ```

3. **Sign-in app** "Footing (POC)": an Entra app with ID tokens on and the redirect URI
   `https://<FQDN>/.auth/login/aad/callback` (the FQDN is known after the first deploy; add it then). To limit
   who can open Footing, turn on "Assignment required" on its enterprise app and assign people. An app role
   `Footing.Admin` (member type: users/groups) is optional: people with it are admins.

4. **Runner.** The workflows run on the self-hosted runner with the label `drover`, as the other products. A
   runner of a personal account serves one repository: register one for `nquandt/footing` the same way. Keep the
   repository private.

5. **GitHub environment `poc`** in `nquandt/footing`:

   | Kind | Name | Value |
   | --- | --- | --- |
   | variable | `AZURE_CLIENT_ID` | the app id of `footing-deploy` |
   | variable | `AZURE_TENANT_ID` | the tenant |
   | variable | `AZURE_SUBSCRIPTION_ID` | `<sub>` |
   | variable | `FOOTING_CLIENT_ID` | the app id of "Footing (POC)" |
   | variable | `FOOTING_ADMINS` | optional: UPNs that get the admin role, comma-separated |
   | variable | `FOOTING_GITHUB_APP_ID` | the App ID of "Footing Reader" (see [GitHub App](#github-app-footing-reader)) |
   | variable | `FOOTING_GITHUB_APP_KEY_ID` | the Key Vault key id of its private key, `https://<vault>.vault.azure.net/keys/<name>/<version>` |
   | variable | `FOOTING_GITHUB_APP_INSTALLATION_ID` | optional: the installation id; unset, Footing looks it up |
   | variable | `FOOTING_AZURE_DEVOPS_IDENTITY_ID` | optional: the resource ID of a user-assigned identity that reads Azure DevOps; unset, `footing-id` (see [Azure DevOps](#azure-devops-with-a-managed-identity)) |
   | secret | `FOOTING_GITHUB_READ_TOKEN` | only until the App is set up: a fine-grained token, read-only Contents and Metadata, on the repos to assess |

6. **First deploy.** Tag the version in `package.json`:

   ```bash
   git tag v0.1.0 && git push origin v0.1.0
   ```

   The run prints the URL and waits for `/healthz` to report the version. Add the redirect URI of step 3, then
   open the URL and sign in.

## GitHub App "Footing Reader"

Footing reads repositories as an installation of a GitHub App, not with a person's token ([ADR-0013](adr/0013-change-request-identity-user-and-service.md)):
read-only, limited to the repositories the App is installed on, with tokens that last an hour. The App's private key
is a non-exportable key in Key Vault: Footing sends Key Vault the digest of the App JWT and Key Vault signs it, so the
key never exists as a secret, in the app or in GitHub. The container app's identity `footing-id` has "Key Vault
Crypto User" on the vault (sign, no export). Footing then asks GitHub for an installation token (read-only Contents
and Metadata), keeps it until 5 minutes before it ends, lists repositories with `GET /installation/repositories`
and clones with `x-access-token:<token>`.

The POC config has no token fallback any more (`fallbackToPat` is gone from
[`deploy/poc/footing.config.yaml`](../deploy/poc/footing.config.yaml)): without `FOOTING_GITHUB_APP_ID` the connection
fails with `no GitHub App id`. A new deployment that has no App yet can set `fallbackToPat: true` and
`credentialRef: env:GITHUB_TOKEN` in its own config.

Cost: a standard Key Vault has no monthly fee; a software-key operation costs about $0.03 per 10,000. Footing signs
once per installation token: at most one an hour while it works, under 1,000 a month: under $0.01.

Setup, once, by the owner (signed in with `az` as an owner of the subscription, and on github.com as `nquandt`):

1. **Key Vault.** From a checkout of `main` that has this change:

   ```bash
   bun scripts/deploy.ts --base-only --key-vault --dry-run   # shows the changes
   bun scripts/deploy.ts --base-only --key-vault
   ```

   It makes the vault `footingkv<suffix>` (RBAC, standard, purge protection, soft delete 7 days) in `rg-footing` and
   gives `footing-id` "Key Vault Crypto User" on it. The script prints the vault name.

2. **The App.** On <https://github.com/settings/apps/new>:
   - GitHub App name: `Footing Reader` (names are unique on GitHub; if it is taken, `Footing Reader (nquandt)`).
   - Homepage URL: `https://github.com/nquandt/footing`.
   - Webhook: clear "Active" (no webhook).
   - Repository permissions: Contents: Read-only; Metadata: Read-only (GitHub sets it). Nothing else.
   - Where can this GitHub App be installed: "Only on this account".

   Create it, and note the App ID at the top of its page.

3. **Private key.** On the App's page, "Generate a private key". The browser downloads
   `footing-reader.<date>.private-key.pem`.

4. **Import the key into Key Vault, not exportable.** The vault is in RBAC mode, so give yourself the right to
   import keys first (it can take a minute to apply):

   ```bash
   kv=footingkv<suffix>
   az role assignment create --role "Key Vault Crypto Officer"      --assignee-object-id "$(az ad signed-in-user show --query id -o tsv)" --assignee-principal-type User      --scope "$(az keyvault show -n "$kv" --query id -o tsv)"
   az keyvault key import --vault-name "$kv" --name footing-reader      --pem-file ~/Downloads/footing-reader.*.private-key.pem      --protection software --exportable false --ops sign verify      --query key.kid -o tsv
   ```

   The last line prints the key id, `https://footingkv<suffix>.vault.azure.net/keys/footing-reader/<version>`.
   `az keyvault key show --vault-name "$kv" -n footing-reader --query attributes.exportable` must print `false`.

5. **Delete the PEM file** (and empty the recycle bin). Keep no copy: a new key is made on the App's page when needed.

   ```bash
   rm ~/Downloads/footing-reader.*.private-key.pem
   ```

6. **Install the App** on the App's page, "Install App", on `nquandt`, "Only select repositories": the six
   `footing-test-*` repositories ([scripts/test-repos](../scripts/test-repos/README.md)). The installation id is the
   number at the end of the page's URL (`https://github.com/settings/installations/<id>`).

7. **The `poc` variables:**

   ```bash
   gh variable set FOOTING_GITHUB_APP_ID -e poc -R nquandt/footing -b <App ID>
   gh variable set FOOTING_GITHUB_APP_KEY_ID -e poc -R nquandt/footing -b <key id from step 4>
   gh variable set FOOTING_GITHUB_APP_INSTALLATION_ID -e poc -R nquandt/footing -b <installation id>   # optional
   ```

8. **Redeploy** a tag that has this change: a new release tag, or `gh workflow run deploy.yml -R nquandt/footing -f
   tag=v<version>`. The deploy prints `deploy: GitHub as the App <id>`.

9. **Check** after the next scheduled run (or `az containerapp revision restart`): the log has no
   `github: no GitHub App id` warning, and the inventory has the six `footing-test-*` repositories and no other.
   Then delete the secret `FOOTING_GITHUB_READ_TOKEN` (`gh secret delete FOOTING_GITHUB_READ_TOKEN -e poc -R
   nquandt/footing`) and the token itself on GitHub. (Done for the POC on 2026-12-09; `fallbackToPat` is removed.)

To change the key: generate a new key on the App's page, import it as a new version (step 4), set the new key id
(step 7), redeploy, then delete the old key on the App's page.

## Azure DevOps with a managed identity

Footing reads Azure DevOps as a managed identity, with no PAT and no secret ([open question 19](open-questions.md)).
The connection's `auth: { type: managed-identity, clientId }` asks the Container Apps identity endpoint
(`IDENTITY_ENDPOINT`, `IDENTITY_HEADER`) for an Entra token for Azure DevOps (resource
`499b84ac-1321-427f-aa17-267ca6975798`), keeps it in the process until 5 minutes before it ends (about a day), and
sends it as `Authorization: Bearer` to the REST API and to `git clone` (as `http.extraheader`, never in the URL). Azure
DevOps sees the identity as a user of the organization.

Which identity: by default `footing-id`, Footing's own identity (already on the container app). A deployment can
instead attach an existing user-assigned identity, such as a shared one of the team: `--azure-devops-identity <resource
id>` on `scripts/deploy.ts`, or the `poc` variable `FOOTING_AZURE_DEVOPS_IDENTITY_ID`. The template attaches it to the
container app next to `footing-id` (which keeps the registry pull and Key Vault) and sets
`FOOTING_AZURE_DEVOPS_CLIENT_ID` to its client ID; without it, `FOOTING_AZURE_DEVOPS_CLIENT_ID` is `footing-id`'s
client ID.

Setup, once per Azure DevOps organization:

1. **Choose the identity.** It must be in the Entra tenant that backs the Azure DevOps organization
   (Organization settings > Microsoft Entra).
   - Footing's own: `footing-id` in `rg-footing`. Nothing to create. Its client ID:
     `az identity show -g rg-footing -n footing-id --query clientId -o tsv`.
   - An existing shared identity: note its resource ID and client ID
     (`az identity show --ids <resource id> --query "{id:id, clientId:clientId, principalId:principalId}"`). The
     principal that deploys the app (`footing-deploy`, Contributor of `rg-footing` only) must be allowed to assign it:
     an owner of the identity gives it "Managed Identity Operator" on the identity:

     ```bash
     az role assignment create --role "Managed Identity Operator" --assignee <app id of footing-deploy> --scope <resource id>
     ```

     Then `gh variable set FOOTING_AZURE_DEVOPS_IDENTITY_ID -e poc -R nquandt/footing -b <resource id>` (or
     `--azure-devops-identity <resource id>` for a deploy by hand).

2. **Add the identity to the Azure DevOps organization** (an organization administrator, by hand: Azure DevOps has
   no Bicep for this):
   - Organization settings > Users > Add users. Search the identity by its name (`footing-id`, or the shared
     identity's name); Azure DevOps lists managed identities and service principals of the tenant.
   - Access level: **Basic**. Stakeholder is not enough: in a private project, Stakeholder access has no Azure Repos
     (no code, no clone), and Footing reads code. A managed identity takes a Basic license like a person (the first
     five Basic users of an organization are free).
   - Add to projects: the projects to assess, in the group **Readers** (Project Readers). That gives "View
     project-level information" and Read on the repositories, which is all Footing needs. Do not give it
     Contributors.

3. **The connection** in the deployment's config ([`deploy/poc/footing.config.yaml`](../deploy/poc/footing.config.yaml)
   has a commented example):

   ```yaml
   - id: ado-<organization>
     kind: azure-devops
     displayName: Azure DevOps · <organization>
     config:
       organization: <organization>
       projects: ["<project>"]            # or ["*"]: every project the identity can see
       auth: { type: managed-identity, clientId: env:FOOTING_AZURE_DEVOPS_CLIENT_ID }
   ```

   `clientId` is the client ID (a GUID) or a ref to it; the deploy sets `FOOTING_AZURE_DEVOPS_CLIENT_ID`. Without
   `clientId`, Footing asks for the system-assigned identity, which the POC container app does not have.

4. **Redeploy** and check after the next scheduled run: the inventory lists the organization's repositories. A
   `rejected the credential (203)` error means Azure DevOps does not know the identity (step 2) or the tenant
   differs; `TF401019` on a clone means the identity is not in the project's Readers.

On a laptop there is no identity endpoint, so `managed-identity` fails with a message that says to use `bearer`
(`AZURE_DEVOPS_TOKEN` from `az account get-access-token --resource 499b84ac-1321-427f-aa17-267ca6975798`) or `pat`.

## Run webhooks from Agent Plane

Optional ([agent tasks](specs/agent-tasks.md#webhooks)); the judge polls without them. `/hooks/agent-runs` stays
behind Easy Auth like every path but `/healthz`: **never exclude `/hooks/*` and never open another ingress**. Agent
Plane calls with an app-only Entra token from its managed identity; Easy Auth validates it and Footing checks the
caller again. The POC config has no callback yet. To turn them on (Entra and Agent Plane steps, by the owner):

1. **App role.** On the sign-in app "Footing (POC)" add the app role `Footing.Webhook` (allowed member types:
   applications; value `Footing.Webhook`). Assign it to Agent Plane's managed identity (its service principal):

   ```bash
   az rest -m POST -u "https://graph.microsoft.com/v1.0/servicePrincipals/<agent plane MI object id>/appRoleAssignments"      --body '{"principalId":"<agent plane MI object id>","resourceId":"<Footing (POC) service principal object id>","appRoleId":"<Footing.Webhook role id>"}'
   ```

2. **Agent Plane.** Register the Footing host as a callback host of `footing-id` with the audience
   `api://<FOOTING_CLIENT_ID>` (already in Easy Auth's `allowedAudiences`). A `whsec_` secret is optional.
3. **Config.** In `deploy/poc/footing.config.yaml`: `agent.judge.callback` with `url:
   https://<FQDN>/hooks/agent-runs`, `allowedCallers: [<client id of Agent Plane's managed identity>]` and, when
   Agent Plane gave a secret, `secretRef` (`kv:` or `env:`). `role` defaults to `Footing.Webhook`.
4. **Optional, Easy Auth.** The Bicep parameter `webhookCallerClientIds` (a JSON array of client ids) sets Easy
   Auth's `allowedApplications` to those ids plus the sign-in app itself, so Easy Auth refuses tokens of any other
   app before the server sees them. Empty (the default): no change. Not wired to the deploy workflow yet; after
   setting it, check that people still sign in.
5. **Check.** A request with no token is redirected to sign-in; a token of another app, or one without the role, is
   `403` from the server; Agent Plane's deliveries are `204` and the log has no `run webhook refused`.

## After the first deploy, check

- A header sent by a client doesn't reach the app as a signed-in person: `curl -H "x-ms-client-principal: <any>"
  https://<FQDN>/api/v1/me` must redirect to sign-in, not answer.
- Litestream: the log has `litestream` lines for the replica, the container `litestream` in the storage account
  fills, and a restart (`az containerapp revision restart`) keeps the data.
- The schedule: `schedule: discover exited 0` and `schedule: assess exited 0` in the log (Log Analytics
  `footing-logs`, `ContainerAppConsoleLogs_CL`), the first one five minutes after start.

## Deploy by hand

Signed in with `az`, from a clean checkout: `FOOTING_CLIENT_ID=<id> FOOTING_GITHUB_APP_ID=<id>
FOOTING_GITHUB_APP_KEY_ID=<key id> bun scripts/deploy.ts` builds `v<version>-<commit>` and deploys it (or
`GITHUB_READ_TOKEN=<token>` in place of the App settings; `--azure-devops-identity <resource id>` for a shared Azure
DevOps identity). `--dry-run --tag v<version>` shows the changes
(`az deployment group what-if`) and changes nothing.

A deploy with a tag whose image already exists makes no new revision. If you replace the image under the same tag,
delete it first (`az acr repository delete -n <registry> --image footing:<tag>`), deploy, then
`az containerapp revision restart` the active revision so it pulls the new image.

## Not yet

- Registration with the platform dashboard (its optional step in the products' workflows).
- The agent host and runner jobs (ADR-0009's later phases); the propose/apply flow is a prototype on fake data.
- Azure DevOps connections: the POC config has only the GitHub test repos until the identity is in an organization
  ([Azure DevOps](#azure-devops-with-a-managed-identity)).
- Litestream with the managed identity: Litestream 0.3.13 reads Blob storage with the account key (the app's secret
  `storage-key`), replica URL `abs://<account>@litestream/footing.db`. Litestream 0.5 can use the identity.
