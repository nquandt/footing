# Test repositories

Small private repositories with a known health, for trying Footing on real connectors. The content is fake.
Each has one commit.

| Repository | Stack | AGENTS.md | CODEOWNERS | Tests / CI | Also in ADO |
| --- | --- | --- | --- | --- | --- |
| `footing-test-vite-react` | React + Vite, TypeScript | Good: commands, layout, conventions | `.github/CODEOWNERS` | Vitest, GitHub Actions | |
| `footing-test-svelte` | Svelte 5 + Vite | None | None | None | yes |
| `footing-test-bun-api` | Bun + Hono | Out of date (describes Express, yarn, Jest) | Root `CODEOWNERS`, `/src/` only | `bun test` | |
| `footing-test-dotnet-api` | .NET 8 minimal API | None | `.github/CODEOWNERS` with a team that doesn't exist | None | yes |
| `footing-test-python-cli` | Python CLI, pyproject | One line | None | pytest | yes |
| `footing-test-empty` | README only | None | None | None | |
| `footing-test` (ADO only) | Empty: no commits, no default branch | None | None | None | made by ADO with the project |

On GitHub they are in the account `nquandt` (private). To put three of them into Azure DevOps, run
[mirror-to-ado.sh](mirror-to-ado.sh) with your organization; it makes the project `footing-test` if it isn't there:

```bash
./scripts/test-repos/mirror-to-ado.sh <ado-organization>
```

Done on 2026-12-08: organization `nquandt`, project
[footing-test](https://dev.azure.com/nquandt/footing-test). Azure DevOps also made the empty repository
`footing-test` with the project. Keep it: a repository with no commits is a case Footing must handle.

Results of `footing-core@0.1.0-draft.1` (2026-12-08, `footing assess <path>` on each clone):

| Repository | Level | agents-md.present | codeowners.present (a `*` owner) | codeowners.valid |
| --- | --- | --- | --- | --- |
| vite-react | L1 | pass | pass | pass |
| svelte | L0 | opportunity | opportunity | n/a |
| bun-api | L1 | pass | opportunity (only `/src/` has an owner) | n/a |
| dotnet-api | L0 | opportunity | pass | pass (syntax only) |
| python-cli | L1 | pass | opportunity | n/a |
| empty | L0 | opportunity | opportunity | n/a |

Later checks should find the stale AGENTS.md (bun-api), the owner team that doesn't exist (dotnet-api, which needs
a lookup in the platform) and the archive candidate (empty).
