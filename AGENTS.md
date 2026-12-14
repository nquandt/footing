# AGENTS.md

Footing is a self-hosted repo health platform (inventory, assessment, guided improvement PRs). Start with
[`docs/architecture/overview.md`](docs/architecture/overview.md).

## Current state

Early ([roadmap](docs/roadmap.md); the version is in [CHANGELOG.md](CHANGELOG.md)): Bun workspaces monorepo with
the inventory and assessment slice, the judge and Drafts as Agent Plane runs, and the local `footing judge` and
`footing propose`. Runs on a laptop, or deployed to Azure Container Apps ([docs/deploy.md](docs/deploy.md)).

```sh
bun install                    # Bun 1.3+; workspaces use the isolated linker
bun run check                  # typecheck + lint + tests (run before every commit)
bun run typecheck              # tsc --noEmit over one tsconfig (strict)
bun run lint                   # biome check . && dependency-cruiser layer rules
bun run format                 # biome check --write .
bun test                       # all tests; no network (connectors use recorded/fake HTTP)
bun run footing <cmd>          # CLI: discover | assess [<path>] | report | judge | propose | doctor | login | update
                               #   (apps/cli/src/main.ts)
bun run server                 # API + web table on http://127.0.0.1:8080 (apps/server/src/main.ts)
```

Config: `footing.config.yaml` (copy `footing.config.example.yaml`); store in `.data/footing.db`.

Code layout (layers point down only; `.dependency-cruiser.cjs` enforces it):

- `packages/domain`, `packages/ports` (+ `ports/testing`: fake HTTP, contract suite): zod only.
- `packages/analyzers` (fact catalog, `files`, `tech-detect`, `codeowners`), `packages/rules` (pack
  loader, check types, engine; `agent-judgment` reads judgments recorded before evaluation, never a model),
  `packages/agent-tasks` (the judge as an Agent Plane run: typed input only, outputs checked again, partial outputs,
  cache keys, pool, daily run cap, stale runs, the run webhook handler): domain, ports and `agent-run-contract` only.
  The agent `footing`'s proposed registry files (personas `reader`, `author` and `publish`) are in `docs/agents/footing`.
- `packages/connectors/{github,azure-devops,local}`, `packages/adapters/{store-sqlite,queue-inprocess,
  secrets-env,identity-dev,identity-easyauth,http-fetch,git-cli}`: ports + domain only. `bun:*` APIs only here and in apps.
  `git-cli` spawns `git` (needed on `PATH`) for clone-based collect ([ADR-0019](docs/adr/0019-collect-content-from-a-clone.md)).
- `packages/managed-identity`: Entra tokens from the Container Apps identity endpoint (no SDK), shared by
  adapters and connectors; imports ports only.
- `packages/config`, `packages/api-contract`: shared by apps.
- `packages/agent-run-contract`: the Agent Run API, matching Agent Plane's typed runs (zod schemas, the
  `AgentRunClient` port, `openapi.json`, Standard Webhooks helpers, the conformance suite and its registry files).
  Imports only zod, so another repo can run the suite; `bun run openapi` regenerates the
  document. Adapters `agent-run-http` (also `bun run conformance --base-url <url>`), `agent-run-fake`, and `agent-run-local`
  (the host of `footing judge`/`propose` on a developer's computer: git worktree + GitHub Copilot CLI, ADR-0022).
  After a change to `docs/agents` or `rulepacks`, run `bun run embed` (the CLI embeds them; a test checks).
- `apps/cli`, `apps/server` (Hono), `apps/web` (React, bundled by Bun's HTML import; imports only
  `api-contract`).
- `rulepacks/footing-core`: the draft pack (data: checks, topics, rubrics, skills). `test/`: end-to-end test and fixture repos.

New SQL goes in a new `packages/adapters/store-sqlite/migrations/NNNN_name.sql` (forward-only).
A new fact key goes in `packages/analyzers/src/catalog.ts` first.

## Layout

- `docs/adr/`: Architecture Decision Records. Copy `0000-template.md`, take the next number, and add it to
  `docs/adr/README.md`. Don't rewrite an Accepted ADR; supersede it with a new one.
- `docs/specs/`: current contracts. Keep them consistent with ADRs; link the ADR a spec implements.
- `docs/research/`: inputs from other teams, kept as received. Don't edit; record decisions in ADRs.
- `docs/roadmap.md`, `docs/open-questions.md`, `docs/glossary.md`.

## Conventions

- Stack: Bun + TypeScript monorepo (`apps/*`, `packages/*`), SQLite, Azure Container Apps via Bicep into an
  existing resource group. All agent and model work (Judge and Propose) is a run on Agent Plane through the async
  Agent Run API (`AgentRunClient`); inference is GitHub Copilot through Sand. Footing makes no direct model call
  and has no model resource (owner direction 2026-12-09; ADR-0018 amendment).
- The judge's agent (`footing`, persona `reader`) clones each judged repo itself: it needs read access to every
  judged repository on GitHub and Azure DevOps, and the Sand repository list must include those orgs.
- Layer rule: `domain` ← `ports` ← `analyzers`/`rules` ← adapters/connectors ← `apps`. Core packages never
  import a platform SDK.
- Use terms from `docs/glossary.md` exactly (fact, check, topic, suggestion, proposal, connection, lens).
- Mermaid for diagrams. Relative links between docs.
- Tone in user-facing copy: "opportunities", never "behind" or rankings.
