# ADR-0012: Ownership is resolved by a chain of sources, with explicit confidence

- Status: Proposed
- Date: 2026-12-07

## Context

"Ownership is the hard part. Where a repo has no clear owner, flag it rather than guess." Data lives in
CODEOWNERS (often missing), GitHub team permissions, ADO project membership, maybe a service catalog
(Backstage?) or an org chart. Which of these are authoritative here is still
[an open question](../open-questions.md).

## Decision

- An **`OwnershipSource` port** returns zero or more `OwnershipClaim`s for a repo:
  `{owner: Team | Person, source, confidence, evidence}`.
- Sources run as an ordered **chain**, configurable per deployment. Default order:
  1. `manual`: an admin or team assertion in Footing (`declared`).
  2. `codeowners`: parsed CODEOWNERS default owners (`declared`).
  3. `catalog`: Backstage or another catalog, when configured (`declared`).
  4. `platform-teams`: GitHub teams with admin/maintain, ADO project teams (`mapped`).
  5. `contributors`: top recent committers, 12-month window (`inferred`).
- The resolved owner is the first `declared` claim, else the first `mapped`, else `inferred`, else
  **`unowned`**. All claims are kept and shown, so conflicts (CODEOWNERS says team A, commits say team B)
  are visible.
- `inferred` and `unowned` are always labelled as such in the UI; they never look like a real owner.
- People are referenced by internal `Person` id linked to platform identities; contributors appear for
  ownership and contact purposes, never as rankings or productivity measures.

Spec: [ownership](../specs/ownership.md).

## Consequences

- Adding a catalog is a new source in the chain, not a schema change.
- Repos without clear ownership become a list in their own right (a Phase 1 deliverable).
- "CODEOWNERS freshness" (backlog) compares the `codeowners` claim against `contributors` and needs
  no extra data.

## Alternatives considered

- **Single source of truth chosen up front:** we don't know which one it is yet, and one source won't
  cover every repo.
