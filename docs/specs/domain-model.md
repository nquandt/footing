# Spec: Domain model

Status: **Draft** · Package: `packages/domain`

Entities, identifiers and state machines shared by every component. Types here are zod schemas;
TypeScript types are inferred from them. No I/O.

## Identifiers

- Internal ids are **ULIDs**, prefixed by entity for readability in logs: `repo_01J…`, `team_01J…`.
- A repository's **canonical key** is stable across renames of our own data and readable by humans:

  ```
  <connectionKind>:<host>/<path>
  github:github.com/contoso/footing
  azure-devops:dev.azure.com/contoso/Payments/payments-api
  github:ghe.example.com/platform/infra
  ```

  `path` is the platform's native path (org/repo, org/project/repo). The canonical key is unique; the
  platform's immutable id (GitHub node id, ADO repo GUID) is stored too and used to detect renames.

## Entities

```mermaid
erDiagram
  Connection ||--o{ Namespace : discovers
  Namespace ||--o{ Repository : contains
  Repository ||--o{ RepoLink : "from/to"
  Repository ||--o{ Snapshot : "collected as"
  Snapshot ||--o{ Fact : has
  Snapshot ||--o{ Assessment : "scored in"
  RulePackVersion ||--o{ Assessment : "used by"
  Assessment ||--o{ CheckResult : has
  Repository ||--o{ Suggestion : has
  Suggestion }o--o{ Proposal : "drafted in"
  Proposal ||--o| ChangeRequest : "applied as"
  Repository ||--o{ OwnershipClaim : has
  Team ||--o{ OwnershipClaim : "is owner in"
  Person ||--o{ OwnershipClaim : "is owner in"
  Team }o--o{ Person : members
  Repository ||--o{ Deployment : has
  Deployment ||--|{ DeploymentObservation : "merged from"
  Policy }o--|| Scope : "applies to"
```

| Entity | Key fields | Notes |
| --- | --- | --- |
| **Connection** | `id`, `kind`, `displayName`, `host`, `scope` (org / enterprise / ADO org), `config`, `credentialRef`, `role` (`reader` \| `contributor`), `enabled` | Instance of a connector. Config validated by the connector's `configSchema`. |
| **Namespace** | `id`, `connectionId`, `kind` (`org` \| `project` \| `group`), `path`, `externalId` | GitHub org; ADO org+project. |
| **Repository** | `id`, `key`, `externalId`, `connectionId`, `namespaceId`, `name`, `url`, `defaultBranch`, `archived`, `disabled`, `visibility`, `createdAt`, `pushedAt`, `firstSeenAt`, `lastSeenAt`, `deletedAt?` | Repos that vanish are soft-deleted, not removed. |
| **RepoLink** | `fromRepoId`, `toRepoId`, `kind` (`migrated_to` \| `mirror_of` \| `fork_of`), `source` (`detected` \| `manual`) | Basis for the migration lens. |
| **MigrationStatus** | `repoId` (the ADO source), `status` (`not_started` \| `in_progress` \| `done` \| `wont_migrate`), `source`, `updatedAt` | Derived from links + ADO repo state; manually overridable. |
| **Team** | `id`, `slug`, `name`, `contacts`, `externalRefs[]` (`{connectionId \| source, externalId}`) | Merged across sources; one team can map to a GitHub team and an ADO team. |
| **Person** | `id`, `displayName`, `emails[]`, `identities[]` (`{connectionId, login/descriptor}`), `entraObjectId?`, `active` | Used for contacts and CODEOWNERS resolution, not metrics. |
| **OwnershipClaim** | `repoId`, `owner` (`team:<id>` \| `person:<id>`), `source`, `confidence` (`declared` \| `mapped` \| `inferred`), `evidence`, `observedAt` | See [ownership](ownership.md). |
| **Snapshot** | `id`, `repoId`, `commitSha`, `collectedAt`, `factCatalogVersion`, `collectorVersions`, `status` | Immutable once `complete`. |
| **Fact** | `snapshotId`, `key`, `value` (JSON), `source`, `observedAt`, `confidence?` | Catalog in [facts](facts.md). |
| **RulePackVersion** | `packId`, `version`, `digest`, `publishedAt`, `publishedBy`, `active` | Content in blob store. |
| **Assessment** | `id`, `repoId`, `snapshotId`, `packId`, `packVersion`, `engineVersion`, `evaluation` (`canonical` \| `policy`), `policyDigest?`, `level`, `levelState` (`confirmed` \| `unconfirmed`), `summary`, `createdAt` | |
| **CheckResult** | `assessmentId`, `checkId`, `status`, `reason`, `evidence`, `judgment?` (scores, `definition` `footing-judge@<version>`, `provider/model`) | Status values below. |
| **Suggestion** | `id`, `repoId`, `topicId`, `checkIds[]`, `state`, `assigneeId?`, `firstSeenAssessmentId`, `lastSeenAssessmentId`, `stateReason?`, `snoozedUntil?`, `createdAt`, `updatedAt` | One per (repo, topic). `assigneeId` = the person who owns this improvement (set when they apply a PR in user mode, or explicitly). `stateReason`: a person's reason (won't adopt, snooze, reopen) or a code (`checks_pass`, `topic_retired`, `pr_closed`). |
| **Proposal** | `id`, `repoId`, `suggestionIds[]`, `state`, `patchRef`, `baseSha`, `agentRunId`, `generatedBy` (`definition` `footing-proposer@<version>`, `agent`, `provider/model`, `owner` `on-behalf-of` \| `service`), `requestedBy`, `editedBy?` | Patch content in blob store. |
| **ChangeRequest** | `id`, `proposalId`, `connectionId`, `identityMode` (`user` \| `service`), `author` (person or `service`), `requestedBy`, `policyRef?` (service mode), `externalId`, `url`, `branch`, `state`, `openedAt`, `closedAt?` | The PR. See [ADR-0013](../adr/0013-change-request-identity-user-and-service.md). |
| **AgentRun** | `id` (= idempotency key), `purpose` (`propose`), `subjectRef`, `client`, `identity` (`mode` `on-behalf-of` \| `service`, `subject?`), `definition`, `externalRunId`, `status`, `submittedAt`, `nextPollAt`, `requestDigest`, `resultRef?`, `usage?`, `error?` | Footing's record of a Propose run on the Agent Run API ([agent tasks](agent-tasks.md#orchestration-in-the-server)). Judge is a direct model call and has no AgentRun ([ADR-0018](../adr/0018-run-definition-and-owner-judge-direct-call.md)). |
| **PlatformAuthorization** | `personId`, `platform` (`github:<host>`), `encryptedRefreshToken`, `scopes`, `linkedAt`, `lastUsedAt` | GitHub user authorization for the contributor app (user mode). ADO OBO stores nothing. |
| **Deployment** | `id`, `deploymentKey`, `matchQuality` (`exact` \| `heuristic`), `repoId?`, `environment`, `environmentClass`, `commitSha?`, `version?`, `status`, `startedAt`, `finishedAt?`, `conflicts[]` | One per real deploy; `repoId` null while quarantined. See [de-duplication](deploy-events.md#de-duplication). |
| **DeploymentObservation** | `id`, `deploymentId`, `sourceId`, `path` (`push` \| `pull`), `cloudEventSource`, `cloudEventId`, `receivedAt`, `rawRef` | One per received event; unique on (`cloudEventSource`, `cloudEventId`). |
| **Policy** | `scope` (`org` \| `team:<id>` \| `repo:<id>`), `settings` (JSON, schema-validated), `updatedBy`, `updatedAt` | See [configuration](configuration.md). |
| **Job** | `id`, `kind`, `payload`, `state`, `attempt`, `priority`, `notBefore`, `claimedBy?`, `error?`, `dedupeKey` | See [ADR-0008](../adr/0008-stateless-runners-in-container-apps-jobs.md). |
| **AuditEvent** | `id`, `actor`, `action`, `target`, `data`, `at` | Every write action by a user or the platform. |

## State machines

### CheckResult.status

| Status | Meaning | Counts toward level? |
| --- | --- | --- |
| `pass` | Requirement met | yes |
| `fail` | Requirement not met | blocks |
| `warn` | Met with caveats (e.g. judgment score between warn and pass thresholds) | yes, but shown |
| `not_applicable` | Doesn't apply to this repo (archetype, capability missing, dependency check failed) | yes |
| `unknown` | Couldn't determine (missing fact, judgment error) | blocks, level marked `unconfirmed` |
| `error` | Engine or check bug | blocks, level marked `unconfirmed`, alerts admins |

### Suggestion.state

```mermaid
stateDiagram-v2
  [*] --> open: failing check with topic
  open --> snoozed: team snoozes (until date)
  snoozed --> open: date passes
  open --> wont_adopt: team declines (reason required)
  wont_adopt --> open: team reopens
  open --> proposed: proposal drafted
  proposed --> open: proposal discarded
  proposed --> pr_open: change request opened
  pr_open --> done: PR merged
  pr_open --> declined: PR closed unmerged
  declined --> open: team reopens explicitly
  open --> resolved: check passes without our PR
  done --> [*]
  resolved --> [*]
```

- `declined` and `wont_adopt` never transition back on their own. That is the "never resend the same
  change" rule from the maintenance bot section of the brief, applied to every flow.
- A rule pack change that alters the topic's checks keeps the suggestion's state; a removed topic
  closes the suggestion as `resolved` with reason `topic_retired`.
- Built in `packages/domain/src/suggestions.ts` (`transition`, `wake`, `deriveSuggestions`). Beyond the diagram:
  a snooze may be moved (snoozed → snoozed) or ended early (`reopen`); a team may decline a snoozed one (won't
  adopt); a snoozed one whose checks pass resolves; `resolved` and `done` open again when the topic fails again
  (one suggestion per (repo, topic), so the same record comes back). Assigning keeps the state and is refused on
  `done` and `resolved`.

### Proposal.state

`queued → drafting → ready → (edited)* → applied | discarded | failed`. `ready` proposals go stale
when the repo's default branch moves; applying a stale proposal re-checks that the patch still applies
cleanly and asks the user to regenerate if not.

### ChangeRequest.state

`open → merged | closed`. Updated from platform webhooks, with a polling reconciler every 6 hours as
backup.

## Repo archetypes

`repo.archetype` is a derived fact (`service`, `library`, `monorepo`, `iac`, `docs`, `app-mobile`,
`app-web`, `data-pipeline`, `unknown`). Rule packs use it for applicability and thresholds. Detection
heuristics live in [facts](facts.md); a team can override it per repo through policy.
