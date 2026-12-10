# ADR-0001: Record architecture decisions

- Status: Proposed
- Date: 2026-12-07

## Context

Footing will change as practice changes, and the brief expects swappable parts. People joining
later (and agents working in this repo) need to know why a boundary exists before they move it.

## Decision

Record significant decisions as ADRs in `docs/adr`, numbered, using
[`0000-template.md`](0000-template.md). An ADR is immutable once Accepted; changing a decision means
a new ADR that supersedes it. Specs in `docs/specs` describe current contracts and may change freely
as long as they stay consistent with Accepted ADRs.

All ADRs in the first PR are **Proposed**. Merging that PR accepts them unless a reviewer marks one
otherwise.

## Consequences

- Reviews of architecture happen as PRs against `docs/`.
- An ADR list is kept in [`README.md`](README.md).

## Alternatives considered

- Wiki pages: drift from code, not reviewed with it.
- No formal record: the "why" is lost when people move teams.
