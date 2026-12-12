// Footing in its own resource group (ADR-0021), in the deploy shape of the platform's products: this template
// declares the Azure resources, and scripts/deploy.ts drives it (the image, the names).
//
// Two modes, because the release workflow's deploy app is only Contributor of the group:
// - deployBase=true (the owner, once: `bun scripts/deploy.ts --base-only`): the registry, the identity and its
//   AcrPull, the log workspace, the Container Apps environment, the storage account and its blob containers (the
//   Litestream copy, and the CLI release with its two data roles: footing-id reads, the release uploader writes), and
//   with deployKeyVault=true (`--key-vault`) the Key Vault that holds the GitHub App's key, with the identity's
//   "Key Vault Crypto User". The role assignments need Owner (or User Access Administrator) of the group.
// - deployApp=true (each release): only the container app. The base resources are read as `existing`.
//
// The database (ADR-0003): SQLite in WAL mode on the replica's own disk (an EmptyDir), never on a file share.
// An init container restores it from Blob storage when the disk is empty; a Litestream sidecar copies every
// change back. One replica, always on: there is one writer, and the server runs the scheduled assess.

param location string = resourceGroup().location
@description('The registry name: "footing<suffix>", where the suffix is the first 8 hex of sha256("<subscription>/<group>").')
param registryName string
@description('The storage account name: "footingst<suffix>".')
param storageName string
param identityName string = 'footing-id'
param environmentName string = 'footing-env'
param logsName string = 'footing-logs'
param backupContainerName string = 'litestream'
@description('The private blob container of the CLI release (docs/deploy.md#the-cli-release): <version>/<file> and latest.json.')
param cliContainerName string = 'cli'
@description('Base mode: the object id of the service principal that uploads the CLI release (the deploy app of the release workflow). It gets "Storage Blob Data Contributor" on the CLI container. Empty: no uploader role (grant it by hand, docs/deploy.md#the-cli-release).')
param cliUploaderPrincipalId string = ''
@description('The Key Vault for the GitHub App key: "footingkv<suffix>". Made only with deployKeyVault.')
param keyVaultName string = ''
param appName string = 'footing'

param deployBase bool = false
param deployApp bool = true
@description('Base mode: also make the Key Vault (RBAC, standard) and give the identity "Key Vault Crypto User" on it.')
param deployKeyVault bool = false

@description('The image tag: the release tag, for example v0.1.0.')
param imageTag string = ''
param tenantId string
@description('The client ID of the Entra app people sign in with (docs/deploy.md#sign-in-app).')
param clientId string
@description('Entra object ids of the people who get the admin role, as JSON, for example ["00000000-0000-0000-0000-000000000000"]. UPNs still work in this release (deprecated; the server warns at startup).')
param admins string = '[]'
@secure()
@description('A fine-grained GitHub token that reads the repos Footing assesses. Empty: no GitHub connection works.')
param githubToken string = ''
@description('The GitHub App Footing reads GitHub as: its App ID. Empty: Footing reads with githubToken.')
param githubAppId string = ''
@description('The private key of the App in Key Vault, as a key id: https://<vault>.vault.azure.net/keys/<name>/<version>.')
param githubAppKeyId string = ''
@description('Optional: the installation id. Empty: Footing looks up the installation of the App on the account.')
param githubAppInstallationId string = ''
@description('Optional: the resource ID of an existing user-assigned managed identity that reads Azure DevOps, for example a shared identity of the team: /subscriptions/<sub>/resourceGroups/<group>/providers/Microsoft.ManagedIdentity/userAssignedIdentities/<name>. It is attached to the container app next to footing-id. Empty: footing-id reads Azure DevOps.')
param azureDevOpsIdentityId string = ''
@description('Optional: the resource ID of an existing user-assigned managed identity for Agent Plane calls, for example a shared identity: /subscriptions/<sub>/resourceGroups/<group>/providers/Microsoft.ManagedIdentity/userAssignedIdentities/<name>. It is attached to the container app and its client ID is set as FOOTING_AGENT_PLANE_CLIENT_ID. Empty: FOOTING_ID_CLIENT_ID remains the Agent Plane identity.')
param agentPlaneIdentityId string = ''
@description('Optional: client ids of services that call the hooks of Footing with an app-only Entra token (the managed identity of Agent Plane, for run webhooks). Set: Easy Auth accepts tokens only from these and from the sign-in app (allowedApplications); the server checks the app id and the app role Footing.Webhook again (agent.judge.callback). Empty: no change.')
param webhookCallerClientIds array = []
@description('Optional: the base URL of Agent Plane. Set: it replaces agent.client.baseUrl of the Footing config (the app gets FOOTING_AGENT__CLIENT__BASE_URL), so a config in the repository can hold a placeholder. Empty: the value in the config.')
param agentPlaneUrl string = ''
@secure()
@description('The Footing config file (YAML, docs/specs/configuration.md): its text. scripts/deploy.ts reads it from the profile field footingConfig. The app mounts it as the file FOOTING_CONFIG names; the image holds no config. Required for an app deploy.')
param footingConfig string = ''
@description('The sha256 of footingConfig: a changed config makes a new revision (a secret change alone does not).')
param footingConfigSha256 string = ''
@secure()
@description('Optional: the key of the status endpoint of Footing for the platform dashboard (64 hex; nquandt/platform ADR 0009). Empty: the status is off.')
param platformStatusKey string = ''
@description('Optional: the endpoint IDs of the platform dashboard that may ask for the status (64 hex each, commas). Used only with platformStatusKey.')
param platformDashboardIds string = ''

var tags = { product: 'footing' }
var roleAcrPull = '7f951dda-4ed3-4680-a7ca-43fe172d538d'
// Key Vault Crypto User: use keys (sign), not manage or export them.
var roleKeyVaultCryptoUser = '12338af0-0e69-4776-bea7-57ae8d297424'
// The CLI release: footing-id reads it (the server streams the files), the release workflow's deploy app writes it.
var roleBlobDataReader = '2a2b9908-6ea1-4ae2-8e65-a410df84e7d1'
var roleBlobDataContributor = 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'

// == Base resources

resource registryNew 'Microsoft.ContainerRegistry/registries@2023-07-01' = if (deployBase) {
  name: registryName
  location: location
  tags: tags
  sku: { name: 'Basic' }
  properties: { adminUserEnabled: false }
}

resource identityNew 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = if (deployBase) {
  name: identityName
  location: location
  tags: tags
}

resource acrPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (deployBase) {
  name: guid(registryNew.id, identityName, roleAcrPull)
  scope: registryNew
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleAcrPull)
    principalId: identityNew!.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource logs 'Microsoft.OperationalInsights/workspaces@2023-09-01' = if (deployBase) {
  name: logsName
  location: location
  tags: tags
  properties: {
    sku: { name: 'PerGB2018' }
    retentionInDays: 30
  }
}

resource environmentNew 'Microsoft.App/managedEnvironments@2024-03-01' = if (deployBase) {
  name: environmentName
  location: location
  tags: tags
  properties: {
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: {
        customerId: logs!.properties.customerId
        sharedKey: logs!.listKeys().primarySharedKey
      }
    }
    workloadProfiles: [{ name: 'Consumption', workloadProfileType: 'Consumption' }]
    zoneRedundant: false
  }
}

resource storageNew 'Microsoft.Storage/storageAccounts@2023-05-01' = if (deployBase) {
  name: storageName
  location: location
  tags: tags
  sku: { name: 'Standard_LRS' }
  kind: 'StorageV2'
  properties: {
    accessTier: 'Hot'
    minimumTlsVersion: 'TLS1_2'
    allowBlobPublicAccess: false
    supportsHttpsTrafficOnly: true
  }
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' existing = if (deployBase) {
  parent: storageNew
  name: 'default'
}

resource backupContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = if (deployBase) {
  parent: blobService
  name: backupContainerName
  properties: { publicAccess: 'None' }
}

// The CLI release (docs/deploy.md#the-cli-release): private, read and written with Entra tokens only. The roles are
// on the container, not the account: neither identity reaches the Litestream copy through them. (The account keeps
// its keys: Litestream authenticates with the account key.)
resource cliContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = if (deployBase) {
  parent: blobService
  name: cliContainerName
  properties: { publicAccess: 'None' }
}

resource cliReader 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (deployBase) {
  name: guid(storageNew.id, cliContainerName, identityName, roleBlobDataReader)
  scope: cliContainer
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleBlobDataReader)
    principalId: identityNew!.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource cliUploader 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (deployBase && !empty(cliUploaderPrincipalId)) {
  name: guid(storageNew.id, cliContainerName, cliUploaderPrincipalId, roleBlobDataContributor)
  scope: cliContainer
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleBlobDataContributor)
    principalId: cliUploaderPrincipalId
    principalType: 'ServicePrincipal'
  }
}

// The GitHub App's private key lives here as a non-exportable RSA key (docs/deploy.md): Footing asks Key Vault to
// sign the App JWT, so the key never exists as a secret. RBAC mode, standard SKU (software keys).
resource keyVault 'Microsoft.KeyVault/vaults@2023-07-01' = if (deployBase && deployKeyVault) {
  name: keyVaultName
  location: location
  tags: tags
  properties: {
    tenantId: tenantId
    sku: { family: 'A', name: 'standard' }
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 7
    enablePurgeProtection: true
    publicNetworkAccess: 'Enabled'
  }
}

resource keyVaultCryptoUser 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (deployBase && deployKeyVault) {
  name: guid(keyVault.id, identityName, roleKeyVaultCryptoUser)
  scope: keyVault
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleKeyVaultCryptoUser)
    principalId: identityNew!.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

// == The app (each release)

resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' existing = {
  name: registryName
}

resource identity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = {
  name: identityName
}

// The identity that reads Azure DevOps (docs/deploy.md#azure-devops-with-a-managed-identity): the given one, which may be
// in another group or subscription of the tenant, else footing-id. Its client ID goes to FOOTING_AZURE_DEVOPS_CLIENT_ID,
// which an `azure-devops` connection with `auth: { type: managed-identity, clientId: env:FOOTING_AZURE_DEVOPS_CLIENT_ID }`
// reads.
var adoIdentityParts = split(
  empty(azureDevOpsIdentityId)
    ? '/subscriptions/${subscription().subscriptionId}/resourceGroups/${resourceGroup().name}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/${identityName}'
    : azureDevOpsIdentityId,
  '/'
)

resource adoIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = {
  scope: resourceGroup(adoIdentityParts[2], adoIdentityParts[4])
  name: adoIdentityParts[8]
}

var agentPlaneIdentityParts = split(
  empty(agentPlaneIdentityId)
    ? '/subscriptions/${subscription().subscriptionId}/resourceGroups/${resourceGroup().name}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/${identityName}'
    : agentPlaneIdentityId,
  '/'
)

resource agentPlaneIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = {
  scope: resourceGroup(agentPlaneIdentityParts[2], agentPlaneIdentityParts[4])
  name: agentPlaneIdentityParts[8]
}

// footing-id always (registry pull, Key Vault); optional Azure DevOps and Agent Plane identities are attached alongside it.
var appIdentities = union(
  { '${identity.id}': {} },
  empty(azureDevOpsIdentityId) ? {} : { '${adoIdentity.id}': {} },
  empty(agentPlaneIdentityId) ? {} : { '${agentPlaneIdentity.id}': {} }
)

resource environment 'Microsoft.App/managedEnvironments@2024-03-01' existing = {
  name: environmentName
}

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' existing = {
  name: storageName
}

var image = '${registry.properties.loginServer}/${appName}:${imageTag}'
var db = '/data/footing.db'
// Litestream's Azure Blob replica URL: abs://<account>@<container>/<path>. The key is LITESTREAM_AZURE_ACCOUNT_KEY.
var replica = 'abs://${storageName}@${backupContainerName}/footing.db'
var litestreamEnv = [{ name: 'LITESTREAM_AZURE_ACCOUNT_KEY', secretRef: 'storage-key' }]
var dataMount = [{ volumeName: 'data', mountPath: '/data' }]
// The deployment's config: the secret footing-config, mounted read-only as a file (a Secret volume).
var configDir = '/etc/footing'
var configFile = '${configDir}/footing.config.yaml'
// The GitHub App settings (a github connection with `auth: { type: app }` reads them, as deploy/poc/footing.config.yaml
// does). None set: the connection reads with GITHUB_TOKEN.
var githubAppEnv = concat(
  empty(githubAppId) ? [] : [{ name: 'FOOTING_GITHUB_APP_ID', value: githubAppId }],
  empty(githubAppKeyId) ? [] : [{ name: 'FOOTING_GITHUB_APP_KEY', value: 'keyvault:${githubAppKeyId}' }],
  empty(githubAppInstallationId) ? [] : [{ name: 'FOOTING_GITHUB_APP_INSTALLATION_ID', value: githubAppInstallationId }]
)
var agentPlaneEnv = empty(agentPlaneUrl) ? [] : [{ name: 'FOOTING_AGENT__CLIENT__BASE_URL', value: agentPlaneUrl }]
var agentPlaneIdentityEnv = empty(agentPlaneIdentityId) ? [] : [{ name: 'FOOTING_AGENT_PLANE_CLIENT_ID', value: agentPlaneIdentity.properties.clientId }]
// The platform dashboard's live status (apps/server/src/status.ts): both set, or off. The key is a secret of the app.
var statusOn = !empty(platformStatusKey) && !empty(platformDashboardIds)
var statusSecrets = statusOn ? [{ name: 'platform-status-key', value: platformStatusKey }] : []
var statusEnv = statusOn
  ? [
      { name: 'PLATFORM_STATUS_KEY', secretRef: 'platform-status-key' }
      { name: 'PLATFORM_DASHBOARD_IDS', value: platformDashboardIds }
    ]
  : []

resource app 'Microsoft.App/containerApps@2024-03-01' = if (deployApp) {
  name: appName
  location: location
  tags: union(tags, { version: imageTag })
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: appIdentities
  }
  properties: {
    environmentId: environment.id
    workloadProfileName: 'Consumption'
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: {
        external: true
        targetPort: 8080
        transport: 'auto'
      }
      registries: [{ server: registry.properties.loginServer, identity: identity.id }]
      secrets: concat(
        [
          { name: 'storage-key', value: storage.listKeys().keys[0].value }
          { name: 'github-token', value: empty(githubToken) ? 'unset' : githubToken }
          { name: 'footing-config', value: footingConfig }
        ],
        statusSecrets
      )
    }
    template: {
      // Exactly one replica: SQLite has one writer, and the schedule runs in the server.
      scale: { minReplicas: 1, maxReplicas: 1 }
      volumes: [
        { name: 'data', storageType: 'EmptyDir' }
        {
          name: 'config'
          storageType: 'Secret'
          secrets: [{ secretRef: 'footing-config', path: 'footing.config.yaml' }]
        }
      ]
      initContainers: [
        {
          // Restore the last copy when the disk is empty; nothing to do on the very first start.
          name: 'restore'
          image: image
          command: ['/app/deploy/entrypoint.sh']
          args: ['litestream', 'restore', '-if-db-not-exists', '-if-replica-exists', '-o', db, replica]
          resources: { cpu: json('0.25'), memory: '0.5Gi' }
          env: litestreamEnv
          volumeMounts: dataMount
        }
      ]
      containers: [
        {
          name: 'footing'
          image: image
          resources: { cpu: json('0.5'), memory: '1Gi' }
          volumeMounts: concat(dataMount, [{ volumeName: 'config', mountPath: configDir }])
          env: concat(
            [
              { name: 'FOOTING_VERSION', value: imageTag }
              { name: 'FOOTING_CONFIG', value: configFile }
              { name: 'FOOTING_CONFIG_SHA256', value: footingConfigSha256 }
              { name: 'FOOTING_IDENTITY__ADMINS', value: admins }
              { name: 'GITHUB_TOKEN', secretRef: 'github-token' }
              // The user-assigned identity the app asks for Key Vault tokens with.
              { name: 'AZURE_CLIENT_ID', value: identity.properties.clientId }
              // The user-assigned identity the app asks for Azure DevOps tokens with.
              { name: 'FOOTING_AZURE_DEVOPS_CLIENT_ID', value: adoIdentity.properties.clientId }
              // footing-id: the fallback identity for Agent Plane calls and the reader of the CLI release container.
              { name: 'FOOTING_ID_CLIENT_ID', value: identity.properties.clientId }
              { name: 'FOOTING_CLI_ACCOUNT', value: storageName }
              { name: 'FOOTING_CLI_CONTAINER', value: cliContainerName }
            ],
            githubAppEnv,
            agentPlaneEnv,
            agentPlaneIdentityEnv,
            statusEnv
          )
          probes: [
            { type: 'Liveness', httpGet: { path: '/healthz', port: 8080 } }
            { type: 'Startup', httpGet: { path: '/healthz', port: 8080 }, periodSeconds: 5, failureThreshold: 24 }
          ]
        }
        {
          name: 'litestream'
          image: image
          command: ['/app/deploy/entrypoint.sh']
          args: ['litestream', 'replicate', db, replica]
          resources: { cpu: json('0.25'), memory: '0.5Gi' }
          env: litestreamEnv
          volumeMounts: dataMount
        }
      ]
    }
  }
  dependsOn: [acrPull, backupContainer]
}

// Sign-in for people and services (Container Apps authentication, Entra). Only /healthz and /v1/version are open (both
// read-only, no data: the version for the platform dashboard and its register step), and /cli/download, which
// answers only to a download ticket that a signed-in person's page made (the server reads no principal there): the server trusts
// the X-MS-CLIENT-PRINCIPAL header, so every other path, /hooks/* too, must come through Easy Auth.
// Easy Auth lets in anyone of the tenant with a token for the sign-in app: the server gives roles only from the sign-in
// app's app roles or the config's allow lists (identity.allowedPrincipals, identity.allowedGroups), and none to an
// app-only token on /api. "Assignment required" on the enterprise app limits sign-in in Entra (docs/deploy.md). A service (Agent
// Plane's managed identity, run webhooks) sends an app-only bearer token for api://<clientId>; with
// webhookCallerClientIds, Easy Auth accepts tokens only from those apps and the sign-in app itself.
resource auth 'Microsoft.App/containerApps/authConfigs@2024-03-01' = if (deployApp) {
  parent: app
  name: 'current'
  properties: {
    platform: { enabled: true }
    globalValidation: {
      unauthenticatedClientAction: 'RedirectToLoginPage'
      redirectToProvider: 'azureactivedirectory'
      excludedPaths: ['/healthz', '/v1/version', '/cli/download']
    }
    identityProviders: {
      azureActiveDirectory: {
        enabled: true
        registration: {
          clientId: clientId
          openIdIssuer: '${az.environment().authentication.loginEndpoint}${tenantId}/v2.0'
        }
        validation: union(
          { allowedAudiences: ['api://${clientId}', clientId] },
          empty(webhookCallerClientIds)
            ? {}
            : { defaultAuthorizationPolicy: { allowedApplications: union([clientId], webhookCallerClientIds) } }
        )
      }
    }
  }
}

output fqdn string = deployApp ? app!.properties.configuration.ingress.fqdn : ''
