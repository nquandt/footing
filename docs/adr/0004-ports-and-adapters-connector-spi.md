# ADR-0004: Ports and adapters; a connector SPI with capabilities and connections

- Status: Proposed
- Date: 2026-12-07

## Context

Repos live in several GitHub orgs and several Azure DevOps organizations and projects, and are
moving from ADO to GitHub. More platforms may follow (GitHub Enterprise Server, GHE.com data
residency, GitLab, Bitbucket). Deploy data comes from Azure Pipelines, CodePipeline, Octopus and
others. Ownership may come from CODEOWNERS, team APIs, Backstage or an HR feed. The brief asks that
any of these can be swapped "without touching the others".

Platforms differ in what they can do: ADO has no CODEOWNERS semantics; GitHub exposes secret
scanning state; some sources are push-only (webhooks).

## Decision

1. **Hexagonal core.** `domain`, `rules` and `analyzers` depend only on interfaces in `packages/ports`.
   Every external system is an adapter.
2. **Connector modules.** A connector is a `ConnectorModule` with a `kind` (`github`,
   `azure-devops`, …), a semver `version`, a zod `configSchema`, and a declared set of
   **capabilities** (`repos.list`, `content.read`, `history.read`, `pulls.read`, `teams.read`,
   `changes.write`, `clone`, `security.read`, `webhooks`). Capabilities map to optional interface
   members; callers check for them and never assume.
3. **Connections are data.** A *connection* is an instance of a connector kind with config (host,
   org/project scope, auth mode) and a credential *reference* (Key Vault secret name or managed
   identity), stored in the database. Adding a GitHub org or ADO org is configuration, not code.
   Multiple connections of the same kind are normal.
4. **Missing capability degrades, never fails.** If a check needs a fact that no connector for that
   repo can produce, the check result is `not_applicable` with reason `capability_missing:<cap>`,
   not `fail`.
5. **Separate SPIs for separate jobs.** Besides SCM connectors: `DeploySignalSource`
   ([ADR-0011](0011-standard-deploy-event.md)), `OwnershipSource`
   ([ADR-0012](0012-ownership-resolution-chain.md)), `AgentRunClient`
   ([ADR-0007](0007-agent-work-through-async-agent-run-api.md)), `Store`, `BlobStore`,
   `WorkQueue`, `SecretStore`, `IdentityProvider`, `Clock`.
6. **Static registration.** Composition roots (`apps/server`, `apps/runner`, `apps/cli`) import and
   register modules explicitly. No runtime plugin loading in the POC.

Contract details: [connectors spec](../specs/connectors.md).

## Consequences

- New platform = new package implementing the SPI + its config schema; no change to rules, UI or
  storage.
- Capability checks add a little ceremony to callers. Accepted: that ceremony is what keeps the core
  platform-neutral.
- Connector authors must normalize platform data into domain types (e.g. ADO project teams and
  GitHub teams both become `Team` with an external reference).

## Alternatives considered

- **One "GitHub-shaped" interface that ADO emulates:** leaks GitHub concepts into the core; breaks on
  the next platform.
- **Dynamic plugin loading now:** adds packaging, versioning and security questions with no POC need.
