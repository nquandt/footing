# ADR-0014: One SPA with lenses over a shared API

- Status: Proposed
- Date: 2026-12-07

## Context

The brief describes a dashboard, an improve flow and a migration tracker as "separate front ends on
one catalog" and asks whether that should be one app with several views or several apps.

## Decision

- One API (`apps/server`) is the only backend. Its OpenAPI contract (`packages/api-contract`) is the
  boundary every front end uses, including the CLI.
- One React SPA (`apps/web`) with **lenses** as top-level route modules: `inventory`, `health`
  (company / team / repo views), `improve`, `migration`, `admin`. A lens imports only the API client,
  the shared UI kit, and its own code. No lens imports another lens.
- A lens can be lifted into its own app later (e.g. a migration front end for the migration team)
  without backend changes, because it already talks only to the API.

## Consequences

- One deploy, one sign-in, shared navigation for the POC.
- The "no cross-lens imports" rule is enforced by the dependency lint.

## Alternatives considered

- **Separate apps now:** more deploys, duplicated shell and auth, no POC benefit.
- **Backstage plugins as the UI:** worth revisiting if Backstage turns out to be the company portal
  ([open question](../open-questions.md)); the API boundary keeps that option open.
