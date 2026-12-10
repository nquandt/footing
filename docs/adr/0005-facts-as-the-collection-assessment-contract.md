# ADR-0005: Facts are the contract between collection and assessment

- Status: Proposed
- Date: 2026-12-07

## Context

If checks call platform APIs directly, every check needs a GitHub and an ADO version, re-scoring
needs network access, and results can't be reproduced. The brief wants re-scoring when the rule
pack changes "while the collector, agent and front ends stay the same".

## Decision

- Collection produces an immutable **snapshot** per repo: a set of typed **facts**
  (`key`, `value`, `source`, `observedAt`, optional `confidence`).
- Fact keys come from a versioned **fact catalog** in `packages/analyzers`
  (e.g. `git.default_branch.last_commit_at`, `files.present`, `codeowners.entries`,
  `deploy.production.last_at`). Each key has a zod schema.
- Facts are produced by two kinds of producer:
  - **connectors** for platform data (archived flag, open PRs, team permissions), and
  - **analyzers**, which are platform-agnostic functions over a `FileSource` (tech detection,
    CODEOWNERS parsing, pinning style). The same analyzers run in the runner (API- or clone-backed
    `FileSource`) and in the CLI (local filesystem).
- **Checks read facts only.** The one exception is `agent-judgment`, which may also read file contents
  captured in the snapshot by content hash.
- A rule pack declares the facts it needs. Before assessing, the engine checks the snapshot has them;
  missing facts trigger a targeted re-collect, not a failure.

Catalog: [facts spec](../specs/facts.md).

## Consequences

- Re-scoring a new rule pack over 1,000+ repos is a local computation plus cached judgments.
- Assessments are reproducible: (snapshot, rule pack version, engine version) → same result for
  deterministic checks.
- The fact catalog becomes a shared vocabulary that must be versioned carefully. Adding keys is
  non-breaking; changing a key's schema means a new key.

## Alternatives considered

- **Checks query platforms directly:** simplest at first, then N×M code and no reproducibility.
- **Store raw API payloads and let checks parse them:** couples rules to platform response shapes.
