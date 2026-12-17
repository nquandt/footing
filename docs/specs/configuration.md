# Spec: Configuration and policy

Status: **Draft**

Two kinds of settings: **deployment configuration** (how this Footing instance runs; env vars + a
config file; changed by operators) and **policy** (what teams want; stored in the DB; changed in the UI).

## Deployment configuration

Loaded at start by each app's composition root, validated with zod, fails fast on error.
`footing.config.yaml` (optional) plus env var overrides (`FOOTING_<PATH>`, double underscore for nesting).

```yaml
server:
  port: 8080
  dataDir: /data
  publicUrl: https://footing.example.com
store: { kind: sqlite, path: /data/footing.db }   # or FOOTING_DB_URL + FOOTING_DB_TOKEN: sqliteless (storage.md)
blobs: { kind: azure-blob, account: footingdevst, container: artifacts }   # or { kind: fs, path: .data/blobs }
queue: { kind: azure-storage, account: footingdevst, name: footing-jobs }  # or { kind: inprocess }
secrets: { kind: keyvault, vaultUrl: https://footing-dev-kv.vault.azure.net } # or { kind: env }
identity: { kind: easyauth, admins: ["<object-id>"], allowedGroups: ["<group-id>"] }  # or { kind: dev, user: ... }; see "Identity and schedule" below
agent:
  client:                              # AgentRunClient: Agent Plane's /v1/runs (Judge and Propose); default { kind: none }
    kind: http                         # http | none (judged checks read unknown)
    baseUrl: https://<agent plane>
    auth: { type: managed-identity, clientId: env:FOOTING_AGENT_PLANE_CLIENT_ID|env:FOOTING_ID_CLIENT_ID, audience: api://<agent plane app> }
    # or { type: api-key, secretRef: env:AGENT_RUN_TOKEN } (a local host) or { type: none }
  judge:                               # docs/specs/agent-tasks.md#judge-footing-judge
    agent: footing                     # the agent on Agent Plane (platform ADR 0013)
    persona: reader                    # read only; typed input { rulePackId, rulePackRepo, rulePackRef, repoUrl, branch, ref }
    rulePacks:                         # where the agent reads a pack; sent in each run's input
      repo: https://github.com/<owner>/<repo>   # holds rulepacks/<id>/; required with agent.client (https)
      tag: "rulepacks/{id}/v{version}" # the tag of a pack version (default); holds {id} and {version}
    timeoutSeconds: 600                # limits.timeoutSeconds of a run
    staleMarginSeconds: 600            # not ended by the run's deadlineAt + this: stop waiting, leave it (judge_stale)
    dailyRunCap: 500                   # runs per UTC day (0 = no cap); a count, not dollars
    callback:                          # optional run webhooks; absent = poll only (the default)
      url: https://<footing host>/hooks/agent-runs   # https, port 443, a host registered with Agent Plane
      allowedCallers: [<agent plane MI client id>]   # app ids that may call (Easy Auth's azp/appid); required with easyauth
      role: Footing.Webhook                          # the app role the caller must hold (default)
      secretRef: env:AGENT_RUN_WEBHOOK_SECRET        # optional: the whsec_... signing secret (a ref); set: signature checked too
      fallbackPollSeconds: 300         # the poll that runs anyway (a lost delivery costs at most this)
      checkSeconds: 10                 # how often the waiting judge reads the store for a new signal
  agents: { propose: repo-author }     # planned (Phase 3)
  propose: { owner: on-behalf-of }     # planned: on-behalf-of | service
  concurrency: { judge: 10, propose: 5 }
changes:
  github: { contributorAppId: 234567, clientId: Iv1.xxxx, clientSecretRef: kv://github-contributor-client-secret }
  ado: { obo: { resource: "499b84ac-1321-427f-aa17-267ca6975798" } }
  userTokenKeyRef: kv://user-token-encryption-key
visibility: { teamResults: open }      # open | team-and-leadership
schedules:
  discover: "0 2 * * *"
  weeklyRefresh: spread                # spread collect jobs across the week
collect:                               # ADR-0019
  mode: clone                          # clone | api (REST tree + file reads)
  blobLimitBytes: 524288               # files over 512 KiB are listed, not fetched
  maxRepoBytes: 2147483648             # larger repos (size from discovery) use the API path, and are reported
  concurrentClones: 4                  # per connection
  refreshDays: 7                       # re-collect unchanged repos once per period, spread by repo
  gitTimeoutSeconds: 600
http:                                  # ctx.http budget per connection (ADR-0019 decisions 4 and 5)
  headroom: 0.2                        # share of the platform rate limit left for the server and PRs
  maxConcurrent: 20
  maxPerMinute: 600
  etags: true                          # If-None-Match; a 304 is served from the cache in the store
rulepacks: { active: { footing-core: 0.1.0 } }
```

`collect` and `http` are implemented in Phase 0.5 (`packages/config`); the defaults above are the
[ADR-0019](../adr/0019-collect-content-from-a-clone.md) values. A clone needs `git` on `PATH`. To measure
the API path for comparison: `FOOTING_COLLECT__MODE=api FOOTING_HTTP__ETAGS=false`.

Local dev defaults: `store.path=.data/footing.db`, `blobs.fs`, `queue.inprocess`, `secrets.env`,
`identity.dev`, `agent.client.kind: none` (judged checks read `unknown`), or `agent.client` pointed at a dev Agent
Plane or a local host (`auth: { type: api-key }`). See
[ADR-0018](../adr/0018-run-definition-and-owner-judge-direct-call.md) (amended 2026-12-09). The agent host's
own configuration is in the [agent host spec](agent-host.md#configuration).

To turn the judge on in a deployment, set `agent.client` (Agent Plane's base URL, audience, and a managed identity
client ID reference). `env:A|env:B` tries refs from left to right and uses the first nonempty value. The POC uses
`env:FOOTING_AGENT_PLANE_CLIENT_ID|env:FOOTING_ID_CLIENT_ID`; `agentPlaneIdentityId` (profile field or
`FOOTING_AGENT_PLANE_IDENTITY_ID`) attaches the separate Agent Plane calling identity and sets the first variable.
Empty: `FOOTING_ID_CLIENT_ID` remains the fallback. Assign the `AgentPlane.Invoke` app role to the configured calling
identity. Agent Plane must offer the agent `footing` with persona `reader`, and the Sand `footing` agent identity needs
**read access to every repository Footing judges, on GitHub and Azure DevOps** (and to the rule-pack repository
`agent.judge.rulePacks.repo`, required with `agent.client`: Footing sends it and the pack's tag,
`agent.judge.rulePacks.tag`, default `rulepacks/{id}/v{version}`, in each run's input); **the Sand repository list must
include those orgs**. For testing, the Sand agent identity is `footing-id` itself (the proposed registry entry:
[docs/agents/footing](../agents/footing/README.md)).

Run webhooks are optional ([agent tasks](agent-tasks.md#webhooks)). Nothing is excluded from Easy Auth and no ingress
is opened: Agent Plane calls `/hooks/agent-runs` with an app-only Entra token from its managed identity, Easy Auth
validates it, and the server checks the caller again. To turn them on: register the Footing host as a callback host
of `footing-id` in Agent Plane with the audience `api://<Footing's sign-in app>`; on that app registration add the
app role `Footing.Webhook` (allowed member type: applications) and assign it to Agent Plane's managed identity; set
`agent.judge.callback.url` to the server's `/hooks/agent-runs` and `allowedCallers` to the client id of Agent Plane's
managed identity (with `identity.kind: easyauth` the config refuses an empty list). Optionally set Easy Auth's
`allowedApplications` too (the deploy profile's `webhookCallerClientIds`, passed to the Bicep parameter of that name;
[deploy](../deploy.md#run-webhooks-from-agent-plane)).
`secretRef` is optional: with it, each delivery's Standard Webhooks signature is checked as well. The server needs
`agent.client` too: it reads each run from Agent Plane before it trusts a webhook. Polling stays on as the fallback.

### Identity and schedule in a deployment (built 2026-12-08)

`identity.kind: easyauth` reads the signed-in person from Container Apps authentication (the
`X-MS-CLIENT-PRINCIPAL` header; `packages/adapters/identity-easyauth`). Signing in gives no role (2026-12-09,
security hardening): viewer comes from the app role `Footing.Viewer`; viewer and contributor from `Footing.Contributor`,
`identity.allowedPrincipals` (Entra object ids) or `identity.allowedGroups` (Entra group ids); admin from
`Footing.Admin`, `identity.admins` (object ids; a UPN is deprecated, still matched to `preferred_username`/`upn` with a
startup warning) or `identity.adminGroups`. `identity.allowAnyTenantUser: true` (default false) makes every person
signed in to the tenant viewer and contributor. A person with no role, and any app-only token, gets `403` on `/api/*`
([deploy](../deploy.md#who-can-use-footing)). A `rule-author` role (`roleGroups`) is planned, not built. The header is only trusted behind Easy Auth with
every path but `/healthz` and `/v1/version` behind sign-in ([ADR-0021](../adr/0021-poc-deploys-like-the-platform-products.md)).

`schedule.everyHours` (default 0, off) runs `footing discover` then `footing assess` from the server, each as a
child process with the same config and database; `schedule.firstAfterMinutes` (default 5) delays the first run.
Runs never overlap. A deployment's config is a file the deploy mounts from the profile's `footingConfig` (a container
app secret at `/etc/footing/footing.config.yaml`, `FOOTING_CONFIG`); the image holds none. The POC's is
`deploy/poc/footing.config.yaml` ([deploy](../deploy.md#the-config)).

### Teams and dev users (built 2026-12-08)

`teams[]`: `id`, `name`, `owners` (CODEOWNERS handles), `repos` (repo key patterns, `*` wildcard), `groups`
(Entra group ids for membership), `targetLevel` (default 1: the team's goal, presentation only per
[ADR-0015](../adr/0015-visibility-and-canonical-scoring.md)), `contacts`. A repo can belong to several teams; one with
none shows as "No team". `identity.users[]` (local dev only): mock users with `userId`, `displayName`,
`roles` (default viewer and contributor) and `teams`; the web app switches between them with a cookie. Team
ids must be unique and users may only name known teams. Example: `footing.config.example.yaml`.

`teams[].packs` (default none): the ids of the team's own rule packs from `rulepacks.paths`. Footing evaluates them
only for the team's repositories, as the team's view; they never change the canonical score
([rule packs](rule-packs.md#team-packs), [guide](../guides/team-rule-packs.md)). Every id must be a loaded pack, and
at least one loaded pack must stay canonical.

Not built yet: the team view in the web app, and changing goals from the UI
(see the [UX review](../research/2026-12-08-ux-review.md)).

## Policy

Scopes: `org` → `team` → `repo`. Later scopes override earlier ones key by key. Validated against a zod
schema versioned with the engine.

```yaml
features:
  improve: true              # show propose/apply for this scope's repos
  nudges: false              # notifications (off by default everywhere)
  maintenanceBot: false      # future; uses service mode
changes:
  allowServiceForRequested: false   # allow engineer-initiated PRs to be opened by Footing's service identity
checks:
  agents-md.accurate: { thresholds: { pass: 0.7 } }   # tuned -> separate "your settings" evaluation
  activity.recent-change: { enabled: false, reason: "Reference data repos, intentionally static" }
parameters:
  activity.quietDays: 540
repo:
  archetype: library         # override detection (repo scope only)
notifications:
  channel: teams             # teams | email | none
  cadence: monthly           # weekly | monthly | quarterly
  digest: true               # one message per cadence, never per event
```

Effects ([ADR-0015](../adr/0015-visibility-and-canonical-scoring.md)):

| Setting | Changes canonical score? | Changes suggestions/nudges? | Creates "your settings" evaluation? |
| --- | --- | --- | --- |
| `checks.<id>.enabled: false` | no | yes (hidden, with reason) | yes |
| `checks.<id>.thresholds`, `parameters.*` | no | yes | yes |
| `repo.archetype` override | **yes** (archetype is a fact; override is recorded as its source) | yes | n/a |
| `features.*`, `notifications.*` | no | yes | no |

Who can edit: `org` → admins; `team` → contributors on that team; `repo` → contributors on the owning
team. All edits audited.

## Nudges (off by default)

When a team enables nudges, Footing sends at most one digest per cadence per team: new opportunities
since the last digest, PRs merged, and one "what's working elsewhere" item. Nothing is sent if there's
nothing new. Delivery through a `Notifier` port (Teams webhook, email); Phase 3+.
