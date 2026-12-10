# Factory's Agent Readiness model: what Footing should build in, and what should be an extension (2026-12-08)

Status: research and recommendation. Proposes [ADR-0020](../adr/0020-built-ins-packs-plugins-and-strategies.md).

## Sources

Factory's product is the `/readiness-report` and `/readiness-fix` commands in Droid, a dashboard, and an
API. There is no separate "agent-readiness skill". Read on 2026-12-08:

- Docs: [overview](https://docs.factory.com/agent-readiness/overview),
  [readiness report command](https://docs.factory.com/agent-readiness/readiness-report),
  [dashboard](https://docs.factory.com/agent-readiness/dashboard),
  [reports API](https://docs.factory.com/api-reference/readiness-reports-app).
- Posts: [announcement](https://factory.com/news/agent-readiness) (2026-01-20) and
  [how to measure agent readiness](https://factory.com/articles/measuring-agent-readiness) (2026-05-27).
- The 12 public example reports at [factory.com/agent-readiness](https://factory.com/agent-readiness)
  (CockroachDB, Temporal, Superset and others). They give the **full list of 81 criterion ids** and a
  pass/fail/skip result with a rationale for each one.

The docs don't say which level each criterion belongs to. They only give examples per level.

## How Factory's model works

- **Levels.** Five: Functional, Documented, Standardized, Optimized, Autonomous.
  - The docs' examples:
    - Level 1: README, linter, type checker, unit tests.
    - Level 2: AGENTS.md, devcontainer, pre-commit hooks, branch protection.
    - Level 3: integration tests, secret scanning, tracing, metrics.
    - Level 4: fast CI, deploy frequency, flaky-test detection.
    - Level 5: "self-improving systems".
  - The announcement calls Level 3 "the target. Most teams should aim here first."
- **Gating.** "To unlock a level, you must pass 80% of the criteria from the previous level." Every repo
  starts at Level 1.
- **Pillars.** The docs and dashboard list nine: Style & Validation, Build System, Testing, Documentation,
  Development Environment, Debugging & Observability, Security, Task Discovery, and Product &
  Experimentation.
  - The January announcement said eight, with "Code Quality" and "Security & Governance".
  - The public reports label the last pillar "Product & Analytics".
- **Criteria.**
  - Each criterion is binary.
  - Each has a **scope**: the repository, or each application in a monorepo, scored as `3/4` apps.
  - Results are `passed`, `failed` or `skipped`. Skipped criteria leave the denominator.
- **Evaluation.**
  - A Droid agent reads the repo. It uses the `gh` CLI for platform data such as CI timings, releases
    and branch protection.
  - Factory says "most are file checks or configuration parsing", but the judging is done by a language
    model.
  - To curb drift, each run is "grounded" on the previous report. Factory says run-to-run variance fell
    from 7% to 0.6% across 9 repos.
  - Each stored report records the model, the reasoning effort, the commit and whether the working tree
    was dirty.
- **Difficulty.** Basic (Levels 1–2), Intermediate (Level 3), Advanced (Levels 4–5). It is derived from
  the level, so it adds no information.
- **Output.**
  - The level, and a rationale for each criterion.
  - Two or three "action items".
  - `/readiness-fix` starts an agent session that works through the failing criteria. It can be steered
    with free text.
- **Organization.**
  - The organization score is the floor of the mean repo level.
  - The dashboard shows a pass rate per pillar (radar), level over time, and tags for filtering.
  - It warns when a report is more than 30 days old.
  - The API exposes the raw reports.
- **Customization.**
  - Managers can add **custom criteria**: name, description, level, scope, and evaluation instructions
    in prose.
  - They "do not affect the readiness level", and they can't be remediated automatically.
  - Built-in criteria can't be turned off or reweighted.

## What the 12 public reports show

The analysis script and data are in this session's scratchpad, not in the repo.

- **About a quarter of the model doesn't apply to a given repo.** Each report skips 12–26 of the 81
  criteria. Eight are skipped in all 12 repos:
  - `n_plus_one_detection`
  - `heavy_dependency_detection`
  - `progressive_rollout`
  - `rollback_automation`
  - `version_drift_detection`
  - `devcontainer_runnable`
  - `dast_scanning`
  - `privacy_compliance`
  
  `secret_scanning` and `pii_handling` are skipped in 11 of 12. The model decides what applies, so the
  denominator moves with its judgment.
- **Some criteria never tell repos apart.** These pass in all 12:
  - `formatter`, `lint_config`, `naming_consistency`, `build_cmd_doc`
  - `deps_pinned`, `vcs_cli_tools`, `unit_tests_exist`, `test_naming_conventions`
  - `readme`, `documentation_freshness`
  
  One always fails: `error_to_insight_pipeline`. These are mature open-source projects, so a company
  fleet will spread more on the basics. Even so, several criteria carry little information.
- **The levels cluster.** Every sample repo is at Level 3 or 4. Levels 1 and 2 show 100% everywhere, and
  Level 5 shows 0% everywhere.
- **The levels shown don't match the docs' examples.** The docs list AGENTS.md, devcontainer and
  pre-commit hooks as Level 2. Yet repos failing them (`agents_md` fails in 7 of 12, `devcontainer` in
  9) show Level 2 at 100%. Either the published reports use a different mapping or the examples are
  loose. Either way, an engineer can't predict their level from the criteria list.
- **Agent adoption is counted as readiness.** `agentic_development` passes on "Co-authored-by in recent
  commits" and a `.claude/skills` directory. That measures use, not readiness.

## What to take, and what not to

**Take:**

1. **Application scope.** Monorepos need per-unit results (`3/4`). Footing has no unit concept today.
   This is the biggest gap.
2. **Applicability as a first-class result.** Footing already has `not_applicable`. Keep it deterministic
   (`appliesTo` predicates over facts) so the denominator can't drift.
3. **A pass threshold per level, as data.** "All required checks" works for footing-core's few checks.
   A company pack with 15 checks a level will want a threshold like 80%.
4. **Breadth as optional packs.** Observability, security, delivery, code quality, product and task
   discovery are useful to some organizations and noise to others. Footing's default should stay small.
5. **Stored provenance.** Factory stores the model, commit and dirty state with each report. Footing's
   assessments already record the pack digest. Judged results should add the model and rubric version
   (ADR-0018).
6. **Diagnose, then fix.** `/readiness-fix` is Footing's Improve flow. Footing already does it per
   practice, with a topic, a skill and a PR, which is easier to review than one session fixing
   everything.

**Don't take:**

1. **LLM-judged file existence.** A file or config either exists or it doesn't. Footing collects facts
   from a clone and evaluates them deterministically. Judgment is only for the few questions that need
   it (accuracy, freshness, quality), and it is cached by input hash and calibrated (rule-packs spec).
   That is stronger than "ground on the previous report", which can also anchor a regression.
2. **An organization score as the floor of a mean.** Factory's own article says "the share of active
   repositories at Level 3 or higher is easier to act on than an average score". Footing already shows
   shares against a goal.
3. **Custom criteria that never count.** Footing can let an organization's own pack define levels,
   because the organization owns its canonical model (see strategies below).
4. **Difficulty tiers derived from level.** Footing shows effort from the topic ("15–30 minutes to review
   a draft"), which says more.
5. **Public cross-company comparison pages.** They fit Factory's marketing, not Footing's no-ranking
   principle (ADR-0015).
6. **Agent usage as a readiness criterion.** Show it as an adoption signal next to the level, not inside
   it.
7. **One fixed model for every company.** Factory's criteria can't be turned off. Footing's point is
   that a company decides which practices matter.

## Built-ins, extensions and plugins

The test for "built in": almost every Footing deployment needs it, it can be evaluated cheaply and
deterministically from what Footing already collects, and leaving it out would force every company to
rebuild it.

### 1. Built-in engine capabilities (code)

The most valuable built-ins are capabilities, not criteria. With them, most of Factory's 81 criteria
become YAML in a pack instead of code.

| Capability | Why | Covers (Factory ids) |
| --- | --- | --- |
| **Units.** An analyzer finds the applications in a repo (workspace manifests, `*.csproj`, `go.mod`, Dockerfiles). Checks get `scope: repo \| unit`; results are `n/m`. | Monorepos are the norm in large fleets. | every application-scoped criterion |
| **`config-query` check type.** Read JSON/YAML/TOML/INI and test a path (`tsconfig.json#compilerOptions.strict == true`, `pyproject.toml#tool.mypy.strict`). | Many "is it configured" checks are a config key, not a file. | `strict_typing`, `type_check`, `test_coverage_thresholds`, `lint_config` |
| **Signature lists.** Named, data-driven lists of files and packages per tool family (linters, formatters, test frameworks, OpenTelemetry, error trackers, feature flags, analytics). Shipped in packs, matched by the analyzers. | Recognizing a tool is the same work for every company. It must be data so it can grow without releases. | about 30 criteria (`formatter`, `distributed_tracing`, `feature_flag_infrastructure`, …) |
| **Dependency inventory.** `deps.packages` per unit (name, version, ecosystem) and a `deps-includes` check type. | Observability, resilience, analytics and flag SDKs are seen in manifests. It also enables a fleet-wide `version_drift_detection`, which a single-repo report can't do (skipped 12/12). | observability, product and resilience criteria |
| **CI definitions as facts.** Parse GitHub Actions and Azure Pipelines YAML into `ci.workflows` (triggers, steps, tools used) and a `ci-uses` check type. | "Runs on PR", "runs knip", "has a release workflow" are about CI files, not code. | `cyclomatic_complexity`, `dead_code_detection`, `release_automation`, `automated_doc_generation`, … |
| **Platform facts (connectors).** Branch protection, secret and code scanning status, CI run durations, releases, labels, PR reviewers. Reported as `unknown` when the reader lacks rights. | Already in the facts catalog backlog. Factory skips `secret_scanning` 11/12 for lack of access; Footing should say "unknown", not "skipped". | `branch_protection`, `secret_scanning`, `fast_ci_feedback`, `deployment_frequency`, `automated_pr_review` |
| **Git history facts.** Doc age vs code age, release tags, agent-authored commits. | The clone is already there (ADR-0019). | `documentation_freshness`, `large_file_detection`, adoption signal |
| **Per-level gate rule.** `levels[].gate: all \| { ratio: 0.8 }`. | Lets a company pack choose Factory-style tolerance. | — |
| **Agent judgment** (exists): rubric, calibration, cache by input hash. | For the few criteria that need reading. | `agents_md_validation`, `service_flow_documented`, `log_scrubbing`, … |

### 2. The built-in pack (`footing-core`)

Small, agent-specific, and true for almost any repo. Fourteen of Factory's criteria map to it. The
proposed shape keeps Footing's level names:

| Level | Name | Checks (proposed) |
| --- | --- | --- |
| 1 | Foundations: agents have context | README; agent context file (`agents-md.present`, exists today); build/test/lint commands discoverable (detected or documented) |
| 2 | Tooling: agents can check their own work | linter configured; formatter configured; type checker where the language needs one; unit tests exist; dependencies locked; agent context accurate (`agents-md` rubric) |
| 3 | Structure: architecture and patterns are written down | **built** (see below) |
| 4 | Process: environments abstracted, automated gates | **built** (see below) |
| health | not levelled | CODEOWNERS present and valid, activity (exist today); branch protection; secret scanning; dependency update bot; pre-commit hooks |

Level 2 has six checks under the current "all required" rule. That is strict on purpose: each check is
something an agent can't work around.

**Update (same day): the company delivery ladder is built into footing-core 0.2.0.** A five-step ladder
from the platform team maps onto Footing's levels, so it went into the default pack rather than an
optional one:

| Ladder step | Footing | Checks (built) |
| --- | --- | --- |
| Align on a standard requirement format | repo health | `requirements.template` (issue templates or a specs folder), `requirements.linked` (PR template asks for the work item) |
| Compile-time style and standards enforcement | Level 2 | `style.configured` (linter, formatter or analyzer config), `style.enforced` (`TreatWarningsAsErrors`/`EnforceCodeStyleInBuild`, a lint step in CI, or lint in the build script) |
| Documented application architecture and patterns in the repo | Level 3 | `architecture.documented` (ARCHITECTURE.md, docs/architecture, ADRs), `architecture.patterns` (a patterns or conventions section in AGENTS.md or the architecture docs) |
| Abstract environment dependencies; integration testing | Level 4 | `environment.local-dependencies` (compose, dev container, app host, test containers or doubles), `tests.integration` |
| Reduce or remove manual checkpoints | Level 4 | `gates.pr-validation` (a pipeline runs on PRs), `gates.no-manual-steps` (no `ManualValidation`/manual steps in pipeline files) |

Requirement format is repo health, not Level 1. Most of it lives in the work tracker, which Footing
can't read yet; gating a level on issue templates would mostly measure the host (Azure DevOps repos
have none). A work-tracker plugin could make it levelled later.

The new checks use the `file-content` check type (engine 0.2.0): line probes over files from the clone,
collected by the `files` analyzer as `files.content_probes`. Known gaps: approvals and branch policies
configured outside the repo, and libraries with no external dependencies (they fail
`environment.local-dependencies` until archetypes can scope it).

### 3. Optional first-party packs (shipped, off by default)

These use only built-in capabilities, so a company turns one on with a line of config:

- **footing-observability**: structured logging, tracing, metrics, error tracking, health checks,
  runbooks, circuit breakers. Services only (`appliesTo` archetype `service`).
- **footing-security**: code scanning, secrets in history (gitleaks over the clone), log scrubbing and
  PII (judgment), `.gitignore`.
- **footing-delivery**: release automation, release notes, deploy frequency (deploy events), fast CI,
  feature flags.
- **footing-code-quality**: complexity, duplicates, dead code, unused dependencies, module boundaries,
  coverage thresholds.
- **footing-dev-environment**: devcontainer, `.env.example`, local services, database schema, monorepo
  tooling.
- **footing-task-discovery**: issue and PR templates, labels.
- **footing-agent-adoption** (signals, never levelled): skills, agent-authored PRs, automated PR review.

Each pack can define its own levelled category. That gives a company a Factory-like 5-level
"engineering maturity" model next to the agent-readiness level, without mixing the two.

### 4. Plugins (code, installed by a deployment)

These are needed when evidence lives outside the repo and its host:

- **Vendor connectors:** Sentry, Datadog, App Insights, LaunchDarkly, SonarQube, PagerDuty.
- **Issue trackers:** Jira, Azure Boards, for `backlog_health` and `error_to_insight_pipeline`.
- **Deploy platforms:** for rollback and progressive rollout.

A plugin adds fact producers, and rarely a check type, through the connector and analyzer SPI
(ADR-0004). Each plugin declares the fact keys it produces and their schema.

One cheap plugin is worth noting: an **importer for Factory's Readiness Reports API**. It would let a
company that already runs Factory see those results as facts in Footing.

### 5. Agent runs (extension through the agent plane)

Some criteria can only be proved by running the repo's code:

- `unit_tests_runnable`
- `devcontainer_runnable`
- `single_command_setup`
- build and test timing

Footing doesn't execute repo code. These become an optional "verify" run on Sand or the Agent Plane
(platform ADR 0013). Its output is stored as facts like `verify.tests.ran_ok`, so packs can check them
like any other fact.

### 6. Leave out

- `vcs_cli_tools`: a property of the agent's machine, not the repo.
- `test_naming_conventions`: no information.
- `privacy_compliance`: a legal process, not a repo signal.
- `agentic_development`: reframed as an adoption signal.

The full table of all 81 criteria, with evidence and placement, is in the appendix.

## How companies and teams build their own

The layering keeps canonical scores comparable (ADR-0015) and still lets everyone shape what they're
asked to do:

| Layer | Who | Can | Can't |
| --- | --- | --- | --- |
| Engine and built-in capabilities | Footing | check types, analyzers, units, gates | — |
| Shipped packs | Footing | footing-core plus optional packs | — |
| **Company strategy** (config as code, one repo) | platform team / rule-pack owners | choose which packs are canonical; add the company's own packs (levels allowed); set parameters per archetype; decide the gate rule | — |
| **Team strategy** | a team, by PR to the strategy repo | pick a goal level; turn on extra packs for its own view; add team checks (health only); mark "won't adopt" with a reason; tune thresholds for a team view | change the canonical score or company levels |
| Plugins | deployment admins | add fact sources | change scoring rules |

A strategy file could look like this:

```yaml
# footing.strategy.yaml in the company's strategy repo
canonical:
  packs: [footing-core@^0.2, contoso-basics@^1.0]      # what every repo is scored on
  gate: { default: all, contoso-basics: { ratio: 0.8 } }
optional:
  packs: [footing-observability, footing-security, footing-delivery]
teams:
  payments:
    goal: { pack: footing-core, level: 2 }
    extraPacks: [footing-observability]               # shown in the team view, not in company numbers
    wontAdopt:
      - { check: devcontainer.present, reason: "Builds run on shared agents" }
  web:
    goal: { pack: footing-core, level: 1 }            # may stay here for good
```

Rules that keep this honest:

1. **One canonical model per company.** It is chosen centrally and shown everywhere. A team's extra packs
   and tuned thresholds produce a second "by your team's settings" result, never a replacement
   (ADR-0015).
2. **Team checks are health only.** They can't define levels, so "Level 2" means the same thing in every
   team. A team that wants a ladder adopts a company or shipped pack.
3. **Changes are reviewed PRs.** Editing a goal or a pack in the UI opens a PR to the strategy repo, the
   same Improve-flow loop. No settings hide in a database.
4. **Packs are versioned and pinned** (ADR-0006). A company pack can say `extends: footing-core` and
   reuse its signature lists.
5. **The UI shows where a check comes from.** Footing, the company or the team: an engineer can tell
   "everyone is asked this" from "my team chose this".

## What this changes in Footing

Each item is a proposal, sized roughly by when it is needed:

1. **Phase 1–2:** `config-query` check type; signature lists in packs; footing-core Level 2 (above); the
   per-level gate rule.
2. **Phase 2:** units and `scope: unit`; the dependency inventory; CI definitions as facts.
3. **Phase 3:** strategy file and team goals from config, replacing today's `teams[].targetLevel`;
   optional packs; "won't adopt".
4. **Phase 4:** platform security and CI facts (already in the backlog); plugin loading; the verify agent
   run.

## Appendix: all 81 Factory criteria

Evidence is what decides the result:

| Evidence | Meaning |
| --- | --- |
| file | files present |
| config | a config value |
| deps | package manifests |
| ci | CI definitions |
| git | history |
| platform | host API |
| judgment | a model reads code or docs |
| runtime | running code |
| external | outside the repo and host |

Sample is the pass/fail/skip count across the 12 public reports.

### Style & Validation

| Criterion | Evidence | Footing | Sample (pass/fail/skip) | Note |
| --- | --- | --- | --- | --- |
| `code_modularization` | ci+judgment | Optional pack | 4/1/7 | Boundary tools (dependency-cruiser, ArchUnit, import-linter) via ci-uses; judgment otherwise |
| `cyclomatic_complexity` | ci | Optional pack | 5/6/1 | Tool signatures in CI/lint config (gocyclo, eslint complexity, radon) |
| `dead_code_detection` | ci | Optional pack | 5/6/1 | Tool signatures (knip, vulture, deadcode) |
| `duplicate_code_detection` | ci | Optional pack | 3/8/1 | Tool signatures (jscpd, PMD CPD) |
| `formatter` | config | **Built-in pack** | 12/0/0 | Formatter config per unit |
| `large_file_detection` | file+git | Optional pack | 4/8/0 | LFS/.gitattributes or a size hook; Footing can measure large blobs directly from the clone |
| `lint_config` | config | **Built-in pack** | 12/0/0 | Linter config per unit (eslint, biome, ruff, golangci, .editorconfig analyzers) |
| `n_plus_one_detection` | deps+judgment | Optional pack | 0/0/12 | Only for data-access services; skipped in all 12 sample repos |
| `naming_consistency` | judgment | Optional pack | 12/0/0 | Judgment over a sample; low signal (12/12 pass) |
| `pre_commit_hooks` | file | **Built-in pack** | 6/6/0 | pre-commit, husky, lefthook config; health, not a level gate |
| `strict_typing` | config | Optional pack | 11/0/1 | config-query: tsconfig strict, mypy strict; language-specific signatures |
| `tech_debt_tracking` | ci | Optional pack | 2/10/0 | TODO scanner or lint rule; weak signal |
| `type_check` | config | **Built-in pack** | 11/0/1 | Type checker configured; N/A for statically typed languages counts as pass |

### Build System

| Criterion | Evidence | Footing | Sample (pass/fail/skip) | Note |
| --- | --- | --- | --- | --- |
| `agentic_development` | git | Reframe | 4/8/0 | Agent co-authored commits and skills: adoption, not readiness. Report as a usage signal |
| `automated_pr_review` | platform | Optional pack | 5/3/4 | Bot reviews on recent PRs (pulls facts) |
| `build_cmd_doc` | file+judgment | **Built-in pack** | 12/0/0 | build.commands_detected vs AGENTS.md/README (Footing's agents-md accuracy rubric) |
| `build_performance_tracking` | ci / external | Plugin | 1/6/5 | Build cache and timing analytics; vendor specific |
| `dead_feature_flag_detection` | external | Plugin | 0/2/10 | Needs the flag vendor's API |
| `deployment_frequency` | platform / events | Optional pack | 8/1/3 | Deploy events (Footing deploy-events spec) or releases |
| `deps_pinned` | file | **Built-in pack** | 12/0/0 | Lockfile per ecosystem (deps.lockfiles) |
| `fast_ci_feedback` | platform | Optional pack | 6/0/6 | CI run durations on PRs (ci.pr_duration_p50); connector fact |
| `feature_flag_infrastructure` | deps | Optional pack | 3/9/0 | SDK signatures (LaunchDarkly, Unleash, OpenFeature, Flagsmith) |
| `heavy_dependency_detection` | ci+deps | Optional pack | 0/0/12 | Bundle-size tooling for web apps; skipped in all 12 |
| `monorepo_tooling` | file | Optional pack | 3/0/9 | Workspace tool present when the repo has several units (nx, turbo, pnpm, bazel) |
| `progressive_rollout` | external | Plugin | 0/0/12 | Deploy platform (Argo Rollouts, Flagger, slots); skipped in all 12 |
| `release_automation` | ci | Optional pack | 11/1/0 | Release workflow/pipeline present (libraries and services) |
| `release_notes_automation` | ci+file | Optional pack | 11/1/0 | changesets, release-please, semantic-release, git-cliff |
| `rollback_automation` | external | Plugin | 0/0/12 | Deploy platform; skipped in all 12 |
| `single_command_setup` | file / runtime | Optional pack + agent run | 10/2/0 | Static: one documented setup command (make, just, scripts). Proof needs an agent run |
| `unused_dependencies_detection` | ci | Optional pack | 6/5/1 | Tool signatures (depcheck, knip, cargo-udeps) |
| `vcs_cli_tools` | environment | Leave out | 12/0/0 | Property of the agent's machine (gh/az CLI), not of the repo |
| `version_drift_detection` | deps (fleet) | Optional pack | 0/0/12 | Fleet view: the same dependency on different versions across repos. Footing can do this centrally; skipped in all 12 single-repo reports |

### Testing

| Criterion | Evidence | Footing | Sample (pass/fail/skip) | Note |
| --- | --- | --- | --- | --- |
| `flaky_test_detection` | ci / platform | Plugin | 2/5/5 | Retry/quarantine tooling or CI vendor data |
| `integration_tests_exist` | file+judgment | Optional pack | 10/2/0 | Conventions (tests/integration, *.it.*, testcontainers dep) then judgment |
| `test_coverage_thresholds` | config | Optional pack | 9/3/0 | Coverage threshold in config (jest, vitest, coverage.py, codecov.yml) |
| `test_isolation` | judgment | Optional pack | 10/2/0 | Judgment; weak signal |
| `test_naming_conventions` | judgment | Leave out | 12/0/0 | 12/12 pass; little information |
| `test_performance_tracking` | ci / external | Plugin | 6/5/1 | Test timing analytics; vendor specific |
| `unit_tests_exist` | file | **Built-in pack** | 12/0/0 | Test files or test dirs per unit (test signatures by language) |
| `unit_tests_runnable` | runtime | Agent run | 10/1/1 | Static: test command detected. Proof: an agent run executes it |

### Documentation

| Criterion | Evidence | Footing | Sample (pass/fail/skip) | Note |
| --- | --- | --- | --- | --- |
| `agents_md` | file | **Built-in pack** | 5/7/0 | Agent context file (Footing already has agents-md.present) |
| `agents_md_validation` | judgment | **Built-in pack** | 0/5/7 | Footing's agents-md accuracy rubric, grounded in detected commands |
| `api_schema_docs` | file | Optional pack | 4/2/6 | OpenAPI/GraphQL/proto files for services |
| `automated_doc_generation` | ci | Optional pack | 8/4/0 | Doc generator in CI (typedoc, sphinx, docfx) |
| `documentation_freshness` | git+judgment | Optional pack | 12/0/0 | Doc age vs code change age from git history, then judgment |
| `readme` | file | **Built-in pack** | 12/0/0 | README at the root, minimum size |
| `service_flow_documented` | file+judgment | Optional pack | 5/7/0 | Architecture docs (docs.architecture fact), then judgment |
| `skills` | file | Optional pack | 1/11/0 | agents.skills fact; useful once a company has a skills catalog |

### Dev Environment

| Criterion | Evidence | Footing | Sample (pass/fail/skip) | Note |
| --- | --- | --- | --- | --- |
| `database_schema` | file | Optional pack | 3/1/8 | Migrations or schema files when the service owns a database |
| `devcontainer` | file | Optional pack | 3/9/0 | devcontainer.json; Level-ish for some companies, optional for others |
| `devcontainer_runnable` | runtime | Agent run | 0/0/12 | Build the container in a sandbox; skipped in all 12 |
| `env_template` | file | Optional pack | 1/10/1 | .env.example when the code reads env vars |
| `local_services_setup` | file | Optional pack | 4/0/8 | compose/tilt/aspire when the service has dependencies |

### Debugging & Observability

| Criterion | Evidence | Footing | Sample (pass/fail/skip) | Note |
| --- | --- | --- | --- | --- |
| `alerting_configured` | file / external | Plugin | 2/9/1 | Alert rules as code in repo, otherwise vendor API |
| `circuit_breakers` | deps | Optional pack | 1/2/9 | Resilience library signatures (Polly, resilience4j); services only |
| `code_quality_metrics` | ci / external | Plugin | 8/1/3 | SonarQube/Codacy/CodeClimate connector |
| `deployment_observability` | external | Plugin | 2/10/0 | Deploy markers in the monitoring vendor |
| `distributed_tracing` | deps | Optional pack | 8/4/0 | OpenTelemetry/vendor SDK signatures |
| `error_tracking_contextualized` | deps+judgment | Optional pack | 2/10/0 | Error tracker SDK (Sentry, App Insights) then judgment on context |
| `health_checks` | deps+file | Optional pack | 3/1/8 | Health endpoint/probe for services |
| `metrics_collection` | deps | Optional pack | 7/5/0 | Metrics SDK signatures (prometheus, otel metrics, micrometer) |
| `profiling_instrumentation` | deps | Optional pack | 4/4/4 | Profiler signatures (pprof, pyroscope) |
| `runbooks_documented` | file+judgment | Optional pack | 1/11/0 | docs/runbooks or linked runbooks |
| `structured_logging` | deps+judgment | Optional pack | 11/1/0 | Logger library signatures (serilog, pino, zap, structlog) |

### Security

| Criterion | Evidence | Footing | Sample (pass/fail/skip) | Note |
| --- | --- | --- | --- | --- |
| `automated_security_review` | platform+ci | Optional pack | 6/0/6 | Code scanning (CodeQL, Semgrep) enabled |
| `branch_protection` | platform | **Built-in pack** | 6/0/6 | Connector fact security.branch_protection.default (needs admin read; unknown otherwise) |
| `codeowners` | file | **Built-in pack** | 8/4/0 | Footing already has codeowners.present / valid (health) |
| `dast_scanning` | ci / external | Plugin | 0/0/12 | Skipped in all 12 |
| `dependency_update_automation` | file | **Built-in pack** | 9/3/0 | deps.update_bot (dependabot, renovate) |
| `gitignore_comprehensive` | file | Optional pack | 11/1/0 | .gitignore covers language build outputs; low signal (11/12 pass) |
| `log_scrubbing` | judgment | Optional pack | 1/10/1 | Judgment over logging code; services only |
| `pii_handling` | judgment | Optional pack | 1/0/11 | Judgment; 11/12 skipped |
| `privacy_compliance` | external | Leave out | 0/0/12 | A legal/process matter, not a repo signal; skipped in all 12 |
| `secret_scanning` | platform | **Built-in pack** | 1/0/11 | Connector fact; 11/12 skipped in sample because a public reader can't see it |
| `secrets_management` | judgment | Optional pack | 9/3/0 | Committed secrets scan or vault usage; partly deterministic (gitleaks over the clone) |

### Task Discovery

| Criterion | Evidence | Footing | Sample (pass/fail/skip) | Note |
| --- | --- | --- | --- | --- |
| `backlog_health` | platform / external | Plugin | 8/2/2 | Issue tracker data (GitHub issues, ADO Boards, Jira) |
| `issue_labeling_system` | platform | Optional pack | 10/2/0 | Labels in use (GitHub); ADO tags/areas via plugin |
| `issue_templates` | file | Optional pack | 11/1/0 | .github/ISSUE_TEMPLATE; ADO uses work item types instead |
| `pr_templates` | file | Optional pack | 8/4/0 | PR template (GitHub and ADO paths) |

### Product & Analytics

| Criterion | Evidence | Footing | Sample (pass/fail/skip) | Note |
| --- | --- | --- | --- | --- |
| `error_to_insight_pipeline` | external | Plugin | 0/12/0 | Error tracker to issue tracker integration; 12/12 fail |
| `product_analytics_instrumentation` | deps | Optional pack | 1/10/1 | Analytics SDK signatures (PostHog, Amplitude, App Insights) |
