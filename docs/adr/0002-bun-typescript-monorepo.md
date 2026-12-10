# ADR-0002: Bun and TypeScript across the stack, one monorepo

- Status: Proposed
- Date: 2026-12-07

## Context

The POC needs a server, a job runner, a CLI and a web UI. The agent harness (pi) ships as a
TypeScript SDK that runs in Bun. Shared types between API, runner, CLI and UI remove a whole class of
contract drift. The requester chose Bun across the stack for now; .NET remains an option for later
components.

## Decision

- **Runtime:** Bun (latest 1.x) for server, runner, CLI, and the POC agent host and sandbox. `bun:sqlite`,
  `Bun.serve`, `bun test`.
- **Language:** TypeScript, `strict`, ESM only.
- **Monorepo:** Bun workspaces. `apps/*` are deployables; `packages/*` are libraries. TypeScript project
  references keep build order and enforce the layer rule from the
  [architecture overview](../architecture/overview.md#layers-and-dependency-rule).
- **HTTP:** Hono on `Bun.serve`, with `@hono/zod-openapi` so the OpenAPI document is generated from
  the same zod schemas the domain uses.
- **Validation:** zod at every boundary (HTTP, queue messages, rule packs, connector config, LLM
  output).
- **Web:** React, bundled by Bun's HTML-import bundler. Vite only if Bun's bundler blocks us.
- **Lint/format:** Biome. Dependency boundaries: `dependency-cruiser` rules in CI.

## Consequences

- One language and one toolchain for every contributor and agent working in the repo.
- Bun is younger than Node. Mitigation: avoid Bun-only APIs outside adapters and apps so packages
  stay portable to Node if needed (`bun:sqlite` lives only in `adapters/store-sqlite`).
- A future .NET component (e.g. a connector that needs a .NET-only SDK) talks to the server over
  the same HTTP/queue contracts the runner uses. No shared in-process code.

## Alternatives considered

- **.NET API + React UI:** strong for enterprise integrations; loses shared types and pi's in-process
  SDK; two toolchains for a small team.
- **Node + Vite:** viable; Bun gives built-in SQLite, test runner and bundler with fewer dependencies.
