# Spec: Connectors

Status: **Draft** · Packages: `packages/ports` (SPI), `packages/connectors/*` (implementations)

Implements [ADR-0004](../adr/0004-ports-and-adapters-connector-spi.md).

## Concepts

- **Connector module:** code for one platform kind (`github`, `azure-devops`, …).
- **Connection:** a configured instance of a module: one GitHub org, one GitHub Enterprise, one ADO
  organization, one deploy source. Stored in the database; created through the admin lens or seeded
  from config.
- **Capability:** something a connector can do. Optional interface members; callers test for them.
- **Role:** `reader` or `contributor` ([ADR-0013](../adr/0013-change-request-identity-user-and-service.md)).
  A contributor connection writes in **user mode** (acting as the requesting engineer) or **service
  mode** (as the app / principal itself, for automation).
  A repo can be reachable by one reader connection and, if opted in, one contributor connection.

## SPI (TypeScript, abridged)

```ts
// packages/ports/src/connector.ts
export type Capability =
  | "repos.list" | "content.read" | "history.read" | "pulls.read" | "teams.read"
  | "changes.write" | "clone" | "security.read" | "webhooks";

export interface ConnectorModule<Config> {
  kind: string;                       // "github"
  version: string;                    // semver of the module
  displayName: string;
  configSchema: z.ZodType<Config>;
  capabilities: readonly Capability[];
  create(config: Config, ctx: ConnectorContext): Connector;
}

export interface ConnectorContext {
  secrets: SecretStore;               // resolves credentialRef
  http: HttpClient;                   // shared client: retries, rate-limit budget, tracing
  clock: Clock;
  log: Logger;
}

export interface Connector {
  readonly connectionId: string;
  discoverNamespaces(): AsyncIterable<NamespaceDescriptor>;
  listRepositories(ns: NamespaceRef, opts?: { since?: Date }): AsyncIterable<RepoDescriptor>;

  content?: ContentReader;            // "content.read"
  history?: HistoryReader;            // "history.read"
  pulls?: PullRequestReader;          // "pulls.read"
  teams?: TeamDirectory;              // "teams.read"
  changes?: ChangeRequestWriter;      // "changes.write"
  clone?: CloneProvider;              // "clone"
  security?: SecuritySettingsReader;  // "security.read"
  webhooks?: WebhookHandler;          // "webhooks"

  /** Platform facts that only this connector can see (archived, permissions, settings). */
  collectPlatformFacts(repo: RepoRef): Promise<FactInput[]>;
}

export interface ContentReader {
  tree(repo: RepoRef, ref: string): Promise<TreeEntry[]>;               // path, type, size, sha
  read(repo: RepoRef, ref: string, path: string): Promise<Uint8Array | null>;
}
export interface HistoryReader {
  lastCommit(repo: RepoRef, branch: string): Promise<CommitInfo | null>;
  commitsSince(repo: RepoRef, branch: string, since: Date): AsyncIterable<CommitInfo>; // author identity, date, sha
}
export interface PullRequestReader {
  open(repo: RepoRef): AsyncIterable<PullRequestInfo>;                  // author, createdAt, updatedAt, isBot, labels
  get(repo: RepoRef, externalId: string): Promise<PullRequestInfo>;
}
export interface TeamDirectory {
  teams(ns: NamespaceRef): AsyncIterable<TeamDescriptor>;
  repoTeams(repo: RepoRef): Promise<{ team: TeamRef; permission: "admin" | "maintain" | "write" | "read" }[]>;
  members(team: TeamRef): AsyncIterable<PersonIdentity>;
}
export interface ChangeRequestWriter {
  open(req: {
    repo: RepoRef; baseBranch: string; baseSha: string; branch: string;
    files: FileChange[]; commitMessage: string; title: string; body: string;
    actor:
      | { mode: "user"; userId: string }        // connector obtains the user's delegated token
      | { mode: "service" };                    // installation token / service principal
  }): Promise<ChangeRequestRef & { author: PersonIdentity | "service" }>;
  /** Can this actor open a change request on this repo? Used to explain options before apply. */
  canOpen(repo: RepoRef, actor: { mode: "user"; userId: string } | { mode: "service" }):
    Promise<{ ok: true } | { ok: false; reason: "not_installed" | "not_authorized" | "no_permission" | "consent_missing" }>;
  state(ref: ChangeRequestRef): Promise<"open" | "merged" | "closed">;
}
export interface CloneProvider {
  /** Short-lived, read-only, single-repo credentials for a shallow clone. The credential is only in
   *  `headers` (sent as `http.extraheader` through the git client's environment), never in `url`. */
  cloneSpec(repo: RepoRef, opts: { ttlSeconds: number }): Promise<{ url: string; headers: Record<string, string>; expiresAt: Date }>;
}
export interface WebhookHandler {
  verify(req: Request): Promise<boolean>;
  normalize(req: Request): Promise<DomainEvent[]>;  // RepoPushed, PullRequestChanged, RepoRenamed, InstallationChanged, ...
}
```

Rules for implementers:

1. **Normalize at the edge.** Return domain types only. No platform response objects escape.
2. **Pagination is the connector's job.** `AsyncIterable` everywhere a list can be long.
3. **Rate limits:** go through `ctx.http`, which holds a per-connection budget and honours
   `Retry-After`, `X-RateLimit-*` (GitHub) and ADO throttling headers. Never sleep inside a connector.
   The budget ([ADR-0019](../adr/0019-collect-content-from-a-clone.md) decision 4, `packages/adapters/http-fetch`)
   keeps 20% of the platform limit as headroom, at most 20 requests in flight and 600 a minute per
   connection; when it is spent the call throws `BudgetExhausted { notBefore }` and the job is deferred.
   GET responses with an `ETag` are cached in the store (keyed by URL + a fingerprint of the credential,
   never the credential) and revalidated with `If-None-Match`; a `304` is served from the cache.
4. **No silent partial results.** A page failure throws; the job retries. A capability the platform
   can't provide for this repo (e.g. security settings without permission) returns a fact with
   `confidence: "unavailable"` instead of omitting it.
5. **Secrets via `credentialRef` only.** Never in config, logs or facts.
6. **Contract tests.** Each connector runs the shared contract suite in `packages/ports/testing`
   against recorded fixtures (no live calls in CI).

## Connection config

```yaml
# Example seed config (server reads connections from DB; this is the import format)
connections:
  - id: gh-contoso
    kind: github
    role: reader
    displayName: GitHub · contoso
    config:
      host: github.com              # or ghe.example.com, or <sub>.ghe.com
      apiUrl: https://api.github.com
      org: contoso
      # key: keyvault:<key id> (Key Vault signs; the key is not exportable), or a ref to a PEM (local dev).
      # installationId is optional: else the App's installation on the org (or user) is looked up.
      auth: { type: app, appId: 123456, key: "keyvault:https://footing-kv.vault.azure.net/keys/github-reader", installationId: 7890123 }   # or { type: pat } for local dev
    credentialRef: null             # with auth.type app and no key: the PEM's ref (e.g. env:GITHUB_APP_PEM)

  - id: ado-contoso
    kind: azure-devops
    role: reader
    displayName: ADO · contoso
    config:
      organization: contoso
      projects: ["*"]               # or an explicit list
      auth: { type: managed-identity, clientId: env:FOOTING_AZURE_DEVOPS_CLIENT_ID }   # or bearer / pat (dev only)
    credentialRef: null
```

## GitHub connector (`packages/connectors/github`)

| Aspect | Decision |
| --- | --- |
| Hosts | github.com, GHE.com (data residency), GitHub Enterprise Server. `host` + `apiUrl` in config. |
| Auth | GitHub App. Reader app installed org-wide; contributor app installed on opted-in repos. Installation tokens (read-only Contents and Metadata) minted per call batch, cached in the process until 5 min before expiry; a 401 drops the token and retries once. The App JWT (RS256, `iat` 60 s back, `exp` 9 min ahead) is signed by Key Vault (`keyvault:<key id>`, managed identity, "Key Vault Crypto User") or a PEM (local dev). Listing with the App is `GET /installation/repositories`: exactly the installed repos. `pat` stays for local dev. |
| Reader app permissions | Metadata: read, Contents: read, Pull requests: read, Members: read (org), Administration: read (branch protection), Secret scanning alerts: read, Dependabot alerts: read, Actions: read (later, CI basics) |
| Contributor app permissions | Contents: write, Pull requests: write, Metadata: read. User authorization enabled (callback `/api/v1/me/connections/github/callback`); user access tokens expire after 8 h and refresh. |
| Discovery | GraphQL `organization.repositories` with name, `isArchived`, `isDisabled`, `isFork`, `isTemplate`, `visibility`, `defaultBranchRef { target { committedDate oid } }`, `pushedAt`, `languages(first: 10)`, `pullRequests(states: OPEN) { totalCount }`. 100/page. |
| Incremental | `pushedAt > lastSeen` skips re-collection; webhooks (`push`, `repository`, `pull_request`, `installation_repositories`) enqueue targeted jobs. |
| Content | A shallow, blob-limited clone from `cloneSpec` ([ADR-0019](../adr/0019-collect-content-from-a-clone.md)). The API path (recursive tree, then blob reads) stays for a repo over the size limit and for the `content.read` capability. |
| History | REST commits with `since` (12-month window), authors mapped to `PersonIdentity` via login or email. |
| Teams | `GET /orgs/{org}/teams`, `GET /repos/{o}/{r}/teams` |
| Changes | Git Data API: create blobs → tree → commit → ref; then `POST /pulls`. No clone. User mode uses the engineer's user access token for the contributor app (attributed to them); service mode uses an installation token. |
| Clone | `https://<host>/<o>/<r>.git` with `Authorization: Basic base64(x-access-token:<token>)` as `http.extraheader` (works for a PAT and an App installation token; with the App, a token scoped to the single repo, `repositories: [r]`, `contents: read`). The token is never in the URL. |
| CODEOWNERS | Read from `.github/CODEOWNERS`, `CODEOWNERS`, `docs/CODEOWNERS` (GitHub's precedence). Parsing is an analyzer, not the connector. |

## Azure DevOps connector (`packages/connectors/azure-devops`)

| Aspect | Decision |
| --- | --- |
| Scope | One connection per ADO organization; `projects` filter. Namespaces are projects. |
| Auth | `managed-identity` (deployed): an Entra token for resource `499b84ac-1321-427f-aa17-267ca6975798` from the Container Apps identity endpoint (`IDENTITY_ENDPOINT` + `IDENTITY_HEADER`, api-version `2019-08-01`), `client_id` for a user-assigned identity (literal GUID or ref; unset: system-assigned). Cached in the process until 5 min before it ends; a refused token is dropped. The identity is a Basic user of the organization and a project Reader ([deploy](../deploy.md#azure-devops-with-a-managed-identity)). Local dev: `bearer` (an `az` token) or `pat`; `managed-identity` without the endpoint says so. Service principal with a secret: not built. |
| Discovery | `GET _apis/projects`, `GET {project}/_apis/git/repositories` (includes `isDisabled`, `defaultBranch`, `size`, `remoteUrl`). |
| Content | A shallow, blob-limited clone from `cloneSpec` ([ADR-0019](../adr/0019-collect-content-from-a-clone.md)). The API path (`…/items?recursionLevel=Full` for the tree; `…/items?path=` for files) stays for a repo over the size limit. |
| Clone | `https://dev.azure.com/<org>/<project>/_git/<repo>` with `Authorization: Bearer <token>` (Entra) or `Basic base64(:<pat>)` as `http.extraheader`; never in the URL. |
| History | `GET …/commits?searchCriteria.fromDate=&searchCriteria.itemVersion.version=<branch>` |
| Pull requests | `GET …/pullrequests?searchCriteria.status=active` |
| Teams | `GET _apis/projects/{p}/teams`, members via `…/teams/{t}/members`. |
| Ownership hints | Branch policy "required reviewers" with path filters → `mapped` ownership claims (ADO has no CODEOWNERS). A CODEOWNERS file in an ADO repo is still parsed as `declared` (common after migration prep). |
| Changes | `POST …/pushes` (new branch + commit with file changes) then `POST …/pullrequests`. User mode: an ADO token obtained through Entra on-behalf-of from the engineer's Footing session; service mode: the contributor service principal. |
| Webhooks | Service hook subscriptions (`git.push`, `git.pullrequest.updated`, `git.pullrequest.merged`) per project, pointing at `/api/webhooks/azure-devops/{connectionId}` with a shared secret header. |
| Throttling | Honour `Retry-After` and `X-RateLimit-Remaining`; per-connection budget in `ctx.http`. |

## Migration detection (ADO → GitHub)

Produces `RepoLink(kind: migrated_to)` and `MigrationStatus`:

1. **Manual mapping** (CSV import or admin UI): `ado_key,github_key,status`. Always wins.
2. **Detected:** a GitHub repo in a migration-target org whose name matches an ADO repo (normalized),
   plus either the ADO repo `isDisabled` or a GitHub Enterprise Importer marker. Detected links show as
   `detected` until confirmed.
3. Status: `done` when the ADO repo is disabled and the GitHub repo has commits after link time;
   `in_progress` when linked but ADO still receives pushes; `not_started` otherwise.

## Deploy signal sources

Separate SPI; see [deploy-events](deploy-events.md).

```ts
export interface DeploySignalSource {
  kind: string;                                  // "azure-pipelines", "octopus", "push"
  poll?(since: Date): AsyncIterable<DeploymentEventV1>;
}
```

## Adding a new platform: checklist

1. New package `packages/connectors/<kind>` implementing `ConnectorModule`.
2. Config schema with an example in the package README.
3. Contract suite passing against fixtures.
4. Register in `apps/server` and `apps/runner` composition roots.
5. Document which capabilities are missing; the rule engine will mark dependent checks
   `not_applicable` automatically.
