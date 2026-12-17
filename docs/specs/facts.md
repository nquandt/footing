# Spec: Facts

Status: **Draft** · Package: `packages/analyzers`

Implements [ADR-0005](../adr/0005-facts-as-the-collection-assessment-contract.md).

## Shape

```ts
interface Fact<T = unknown> {
  key: FactKey;            // from the catalog
  value: T;                // validated by the catalog's zod schema for this key
  source: string;          // "connector:github@1.2.0", "analyzer:tech-detect@0.3.1", "event:deploy"
  observedAt: string;      // ISO 8601
  confidence?: "exact" | "derived" | "heuristic" | "unavailable";
}
```

`unavailable` means the producer ran but couldn't get the data (permission, capability). Checks treat
it as `not_applicable` or `unknown` depending on the check's `onUnavailable` setting.

## Producers

| Producer | Runs where | Inputs |
| --- | --- | --- |
| Connector platform facts | runner | platform API |
| Analyzer | runner (API- or clone-backed `FileSource`), CLI (filesystem `FileSource`) | `FileSource`, other facts |
| Event ingestion | server | deploy events, webhooks |
| Ownership resolver | server (after collect) | facts + `OwnershipSource` chain |

```ts
interface FileSource {
  tree(): Promise<TreeEntry[]>;
  read(path: string): Promise<Uint8Array | null>;
}
interface Analyzer {
  id: string; version: string;
  produces: FactKey[];
  needs?: FactKey[];                         // ordering between analyzers
  wantsPaths?(tree: TreeEntry[]): string[];  // which files to fetch (keeps API reads small)
  run(input: { files: FileSource; facts: FactReader }): Promise<FactInput[]>;
}
```

## Catalog v1

Phase column = earliest phase that needs it ([roadmap](../roadmap.md)).

### Repository and activity

| Key | Type | Producer | Phase |
| --- | --- | --- | --- |
| `repo.archived` | boolean | connector | 1 |
| `repo.disabled` | boolean | connector | 1 |
| `repo.fork` | boolean | connector | 1 |
| `repo.visibility` | `public \| internal \| private` | connector | 1 |
| `repo.size_kb` | number | connector | 1 |
| `repo.archetype` | enum, see [domain model](domain-model.md#repo-archetypes) | analyzer `archetype` | 1 |
| `repo.patterns` | string[] (`monorepo`, `service`, `library`, `iac`, …) | analyzer `archetype` | 1 |
| `git.default_branch` | string | connector | 1 |
| `git.default_branch.last_commit_at` | datetime | connector | 1 |
| `git.default_branch.head_sha` | string | connector | 1 |
| `git.contributors_12m` | `{personRef, commits, lastAt}[]` (top 20) | connector + identity mapping | 1 |
| `git.contributor_concentration_12m` | number 0–1 (share of top contributor) | analyzer | 2 |
| `pulls.open_count` | number | connector | 1 |
| `pulls.open` | `{id, author, isBot, createdAt, updatedAt}[]` (cap 100) | connector | 4 |

### Files and tech

| Key | Type | Producer | Phase |
| --- | --- | --- | --- |
| `files.tree_digest` | string | analyzer `files` | 1 |
| `files.present` | `Record<pattern, string[]>` for patterns declared by the active rule pack(s) | analyzer `files` | 1 |
| `files.sizes` | `Record<path, number \| null>`: the bytes of each file in `files.present`; `null` for a blob over the clone's blob limit (a large file) | analyzer `files` | 1 |
| `files.content_probes` | `Record<probeKey, {files[], matches: {path, line, text}[]}>` for `file-content` checks (files ≤ 512 KB, 20 matches) | analyzer `files` | 1 |
| `files.content_ref` | `Record<path, {hash, size, text, truncated}>` for paths declared by agent-judgment checks (text ≤ 64 KiB, at most 20 files; a `blobRef` replaces `text` once the blob store exists) | analyzer `files` | 2 |
| `tech.languages` | `{name, bytes}[]` | connector (platform stats) or analyzer | 1 |
| `tech.frameworks` | string[] (`react`, `aspnetcore`, `spring`, …) | analyzer `tech-detect` | 1 |
| `tech.build_tools` | string[] (`bun`, `npm`, `dotnet`, `maven`, `gradle`, `terraform`, `bicep`, …) | analyzer `tech-detect` | 1 |
| `tech.package_managers` | string[] | analyzer `tech-detect` | 1 |
| `tech.runtimes` | `{name, version, source}[]` (from `global.json`, `.nvmrc`, `Dockerfile FROM`, …) | analyzer `tech-detect` | 4 |

`files.present` is driven by the rule pack: the engine collects every `paths` pattern used by active
checks, and the analyzer evaluates them in one pass over the tree. A new file-existence check needs no
analyzer change.

### Ownership

| Key | Type | Producer | Phase |
| --- | --- | --- | --- |
| `codeowners.path` | string \| null | analyzer `codeowners` | 1 |
| `codeowners.entries` | `{pattern, owners[]}[]` | analyzer `codeowners` | 1 |
| `codeowners.errors` | `{line, message}[]` (unknown users/teams, syntax) | analyzer `codeowners` + connector lookup | 1 |
| `codeowners.default_owners` | string[] (owners of `*`) | analyzer `codeowners` | 1 |
| `ownership.resolved` | `{owner, confidence, source}` \| `{owner: null, confidence: "unowned"}` | ownership resolver | 1 |
| `ownership.codeowners_overlap_12m` | number 0–1: share of recent commits by people in CODEOWNERS | analyzer | 3 |

### Agent readiness

| Key | Type | Producer | Phase |
| --- | --- | --- | --- |
| `agents.context_files` | `{path, kind}[]` (`AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, `.cursorrules`, …) | analyzer `agent-context` | 2 |
| `agents.skills` | `{path, name}[]` (`.agents/skills`, `.claude/skills`, `.github/skills`, …) | analyzer `agent-context` | 4 |
| `agents.mcp_configs` | `{path, servers[]}[]` (`.mcp.json`, `.vscode/mcp.json`, …) | analyzer `agent-context` | 4 |
| `docs.architecture` | `{path}[]` (`ARCHITECTURE.md`, `docs/architecture/**`, ADR dirs) | analyzer `docs` | 4 |
| `build.commands_detected` | `{kind: build\|test\|lint\|run, command, source}[]` (from package.json scripts, Makefile, `*.sln`, …) | analyzer `build-detect` | 2 |

`build.commands_detected` is the ground truth the AGENTS.md grader compares the file against.

### Dependencies

| Key | Type | Producer | Phase |
| --- | --- | --- | --- |
| `deps.update_bot` | `dependabot \| renovate \| none \| multiple` | analyzer `deps` | 4 |
| `deps.manifests` | `{path, ecosystem}[]` | analyzer `deps` | 4 |
| `deps.pinning_style` | `{ecosystem, style: floating\|exact\|mixed, sample}[]` | analyzer `deps` | 4 |
| `deps.lockfiles` | `{ecosystem, path}[]` | analyzer `deps` | 4 |
| `deps.open_update_prs` | `{id, createdAt, bot}[]` | connector (pulls) + analyzer | 4 |

### Deploy

| Key | Type | Producer | Phase |
| --- | --- | --- | --- |
| `deploy.signal_present` | boolean | event ingestion | 4 |
| `deploy.production.last_at` | datetime \| null | event ingestion | 4 |
| `deploy.production.last_sha` | string \| null | event ingestion | 4 |
| `deploy.merge_to_deploy_p50_days` | number \| null | analyzer | 5 |

### Security and CI (backlog, Phase 4)

`security.secret_scanning`, `security.dependency_alerts`, `security.branch_protection.default`
(booleans or `unavailable`), `ci.pipeline_present`, `ci.runs_on_pr`, `ci.default_branch_status`.

## Versioning

- The catalog has a version (`factCatalogVersion`), bumped on any addition.
- Adding a key is minor. Changing a key's schema is forbidden; add `key.v2` and deprecate the old one.
- Snapshots record the catalog version and each producer's version. A rule pack declares the keys it
  requires; the engine schedules re-collection when a snapshot lacks one.

## Detection heuristics (first cut)

| Fact | Heuristic |
| --- | --- |
| `repo.archetype = monorepo` | workspace manifests (`pnpm-workspace.yaml`, `package.json#workspaces`, multiple `*.csproj` across `src/*/`, `nx.json`, `turbo.json`, `lerna.json`) |
| `= iac` | majority `.tf`, `.bicep`, `.yaml` with ARM/K8s kinds, no app manifests |
| `= library` | package manifest with publish config (`publishConfig`, `<IsPackable>`, `setup.py`), no Dockerfile / deploy manifests |
| `= service` | Dockerfile, Helm chart, `azure-pipelines` deploy stages, `appsettings.json`, or HTTP framework present |
| `= docs` | >80% Markdown |
| otherwise | `unknown` (shown, overridable) |
