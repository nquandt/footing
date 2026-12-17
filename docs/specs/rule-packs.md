# Spec: Rule packs

Status: **Draft** · Package: `packages/rules` · Content: `rulepacks/`

Implements [ADR-0006](../adr/0006-rule-packs-as-versioned-data.md).

## Layout

```
rulepacks/footing-core/
  pack.yaml                 metadata, engine range, levels, categories, archetype defaults
  checks/
    agents-md.yaml
    codeowners.yaml
    activity.yaml
  topics/
    agents-md.md            frontmatter + teaching content
    codeowners.md
    archive-or-confirm.md
  rubrics/
    agents-md.yaml
  skills/
    agents-md-grader/SKILL.md   grader skill: frontmatter name, version, description; ≤ 32 KiB
  calibration/
    agents-md/
      001-good-dotnet/      AGENTS.md + facts.json + expected.yaml
      002-stale-commands/
```

## `pack.yaml`

```yaml
apiVersion: footing.dev/v1
kind: RulePack
metadata:
  id: footing-core
  version: 0.1.0
  title: Footing core practices
  owners: ["@rulepack-owners"]     # who approves changes (see open questions)
engine: ">=0.1.0 <0.2.0"
levels:
  - { id: 1, name: Foundations, summary: Agents have basic context }
  - { id: 2, name: Tooling,     summary: Agents can do more than read }
  - { id: 3, name: Structure,   summary: Code maps to intent }       # no checks yet
  - { id: 4, name: Process,     summary: The team's SDLC is agent-native }
categories:
  - { id: agent-readiness, levelled: true }
  - { id: health,          levelled: false }
parameters:                         # defaults; overridable per archetype and by policy
  activity.quietDays: { default: 365, byArchetype: { library: 730, iac: 540, docs: 730 } }
  deploy.maxAgeDays:  { default: 90,  byArchetype: { library: null } }   # null = not applicable
```

## Checks

```yaml
# checks/agents-md.yaml
- id: agents-md.present
  title: Agent context file exists
  action: Add an AGENTS.md          # optional: the next step, as an imperative; UI falls back to title
  category: agent-readiness
  level: 1
  required: true
  topic: agents-md
  type: file-exists
  with:
    paths: ["AGENTS.md", "**/AGENTS.md"]
    rootRequired: true
  explain:
    pass: "Found {{matches[0]}}."
    fail: "No AGENTS.md at the repository root."

- id: agents-md.accurate
  title: AGENTS.md matches this repo
  category: agent-readiness
  level: 1
  required: false                         # true once calibration passes (F2.4); unknown would hold the level at 0
  topic: agents-md
  dependsOn: [agents-md.present]          # if dependency fails → not_applicable
  type: agent-judgment
  with:
    rubric: rubrics/agents-md.yaml
    skill: agents-md-grader
    files: ["AGENTS.md"]
    facts: [tech.*, build.commands_detected, repo.archetype, repo.patterns]
    thresholds: { pass: 0.75, warn: 0.5 }

# checks/codeowners.yaml
- id: codeowners.present
  title: CODEOWNERS defines default owners
  category: health
  topic: codeowners
  type: fact
  with: { fact: codeowners.default_owners, op: nonEmpty }

- id: codeowners.valid
  category: health
  topic: codeowners
  dependsOn: [codeowners.present]
  type: fact
  with: { fact: codeowners.errors, op: empty }

# checks/activity.yaml
- id: activity.recent-change
  title: Changed within the quiet period
  category: health
  topic: archive-or-confirm
  appliesTo: { fact: repo.archived, op: equals, value: false }
  type: fact-age
  with: { fact: git.default_branch.last_commit_at, maxAgeDays: "{{param activity.quietDays}}" }
  severity: info
```

### Common fields

| Field | Meaning |
| --- | --- |
| `id` | Stable, dotted. Never reused for a different meaning. |
| `category`, `level` | `level` only for levelled categories. |
| `required` | Counts toward level gating. Non-required checks inform only. |
| `topic` | Links failing results to a suggestion. Omit for informational checks. |
| `suggestOnWarn` | Optional, default `false`. A `warn` opens the topic's suggestion too ([assessment](assessment.md#suggestions)). |
| `dependsOn` | If any dependency isn't `pass`/`warn`, result is `not_applicable` with reason. |
| `appliesTo` | Predicate over facts (same operators as `fact`), or `archetypes: [...]`. False → `not_applicable`. |
| `severity` | `info` \| `low` \| `medium` \| `high`. Drives ordering and notification, never ranking. |
| `onUnavailable` | `not_applicable` (default) or `unknown`. |
| `explain` | Mustache templates over the check's evidence. |
| `historyWindowDays` | Optional. The commit history the check reads, in days. Collect fetches the longest window of the active pack (`git fetch --shallow-since`, [ADR-0019](../adr/0019-collect-content-from-a-clone.md)); with none, only the head commit is read. |

### Check types (engine v0.4)

| Type | `with` | Evidence |
| --- | --- | --- |
| `file-exists` | `paths[]`, `rootRequired?`, `expect?` (`present` \| `absent`), `minBytes?` (only with `present`) | matched paths; `small`: files under `minBytes` |
| `file-content` | `paths[]`, `regex`, `ignoreCase?`, `expect?` (`match` \| `no-match`) | files read, matched lines (`match` = first) |
| `fact` | `fact`, `op` (`equals`, `notEquals`, `in`, `nonEmpty`, `empty`, `gte`, `lte`, `contains`), `value?` | fact value |
| `fact-age` | `fact` (datetime), `maxAgeDays` | age in days |
| `all` / `any` | `checks[]` (inline) | child results |
| `agent-judgment` | `rubric` (pack path), `skill` (pack skill name), `files[]` (patterns), `facts[]` (keys; `tech.*` = every key under `tech.`), `thresholds` (`pass`, `warn`; score ≥ `pass` → pass, ≥ `warn` → warn, else fail) | score, per-criterion scores, rationale and quotes, summary, suggestions, rubric, skill, model, files, `cached` |

`file-exists` (engine 0.4): `expect: absent` passes when no file matches (for example a committed personal settings
file) and fails with the matches. `minBytes` makes a matching file smaller than the limit count as missing: the check
fails with `too_small` and lists it in `small`. A stub (a heading and a TODO) is present but gives an agent nothing.
The sizes come from the fact `files.sizes`; a snapshot without it reads `unknown` and is collected again. A blob over
the clone's blob limit has no size and counts as large. `footing-core` does not use `minBytes`: a short file with real
commands is not a stub, and the judge grades the content. The `with` keys of `file-exists` are strict: an unknown key
is a load error, not a key the engine skips.

`agent-judgment` (engine 0.3) keeps the engine pure: it never calls a model. The assess process evaluates the pack,
takes the `agent-judgment` checks that came out `unknown`/`judge_not_run` (dependencies met, in scope, files
captured: `judgmentRequests`), has the judge grade them (judgment cache first, then the model pool,
[agent tasks](agent-tasks.md#judge-footing-judge)), and evaluates again with the recorded judgments
(`EvaluateOptions.judgments`). Other outcomes: `unknown` with the judge's reason (`judge_not_configured`,
`run_cap_reached`, `judge_invalid_output`, `judge_failed:<code>`), `unknown`/`judgment_stale` when the recorded
judgment's file hashes differ from the snapshot's, `not_applicable`/`no_files_to_judge` when no matching file was
captured. The files' text comes from the fact `files.content_ref` (patterns from `files`). The loader checks the
rubric and skill exist.

New types are added in `packages/rules/src/check-types/`, each with a zod `with` schema, and bump the
engine minor version.

## When a check applies

A check that doesn't fit the repo is worse than no check. A company pack that requires ".NET 10" must not
tell a TypeScript and Rust repo to upgrade .NET, count against its level, or offer it a draft.

### What exists

- `appliesTo` with one fact predicate (`{ fact: tech.build_tools, op: contains, value: dotnet }`) or
  `archetypes: [service, library]`. False gives `not_applicable`.
- Parameters per archetype; `null` makes the check `not_applicable` for that archetype.
- `dependsOn`: a check whose dependency isn't met is `not_applicable` with the reason.
- `not_applicable` counts as satisfied for level gating, is shown as "Doesn't apply to this repo" with
  the reason, and never becomes a suggestion or a draft.

### Gaps (2026-12-08)

1. **No archetype yet.** Nothing produces `repo.archetype`, so the engine reads `unknown` and every
   check scoped with `archetypes:` is `not_applicable` everywhere, silently. Until the fact exists, the
   loader should refuse `archetypes:` (or warn), and the archetype should be derived (service, library,
   infrastructure, docs, tool) from facts, with a declared override in the strategy file (ADR-0020).
2. **One predicate only.** "Applies to .NET services" needs two. Add `all:` / `any:` / `not:` over
   predicates, as the `all`/`any` check types already have.
3. **No stack shorthand.** `tech.languages` is a list of `{name, bytes}`, so `contains` can't match it.
   Add `appliesTo: { tech: [dotnet] }`, matching languages, frameworks and build tools through the
   signature lists, with a minimum share so one stray script doesn't make a repo "a Python repo".
4. **Mixed repos.** A TypeScript and Rust repo with one small .NET tool: a repo-level .NET check is either
   wrong for the repo or blind to the tool. This needs units (ADR-0020): a check with `scope: unit`
   applies per application, results read `1/3 units`, and a draft targets the unit.
5. **Missing data hides checks.** An `appliesTo` fact that wasn't collected gives `not_applicable`
   (`applies_to_undetermined`). It should be `unknown`, which makes the level unconfirmed, so a
   collection gap can't quietly pass a repo.
6. **Authors can forget.** A check whose evidence is stack-specific (paths like `**/*.csproj`, `tech.*`
   facts, a stack's tool names) but has no `appliesTo` applies everywhere. The loader should warn. Before
   publishing, `footing pack preview` should show where a check would apply: "applies to 120 repos; not
   applicable to 880 (no .NET)". A reviewer sees a wrong scope at once.
7. **People know things facts don't.** A team can say a check doesn't fit a repo. That is "won't adopt"
   with a reason, which stays visible (ADR-0015), not `not_applicable`, which is Footing's own conclusion
   from facts. The two must stay separate in rollups.
8. **The core ladder needs scoping too.** `environment.local-dependencies` and `tests.integration` fail
   libraries and docs repos that have no dependencies to run; they need `appliesTo` on the archetype (gap
   1). The compile-time checks already match many stacks, but a repo with no code (docs, config) should
   not be asked for a linter.

## Team packs

A team can write a pack for the repositories it owns: its own checks, levels and topics, as data. The example
[`examples/rulepacks/agent-ready-team`](../../examples/rulepacks/agent-ready-team) and the
[guide](../guides/team-rule-packs.md) show how.

A pack in `rulepacks.paths` that a team names in `teams[].packs` is a team pack (ADR-0020 decision 6). The others are
canonical. `footing assess` evaluates a team pack only for the repositories that a naming team owns (CODEOWNERS
default owners or `repos` patterns, from the snapshot's facts), and stores the result with `evaluation: policy`.
The inventory, the level history and the suggestions read canonical assessments only (ADR-0015).
`AssessmentRepo.latestByPack(repoId, "policy")` gives the newest team result of each pack; the repository API gives
it in `teamViews`. The config is refused when a team names a pack that is not loaded, or when no canonical pack is
left. `footing pack preview <dir> [--team <id>]` evaluates a pack over the stored snapshots without a write.

## Topics

```markdown
---
id: agents-md
title: AGENTS.md
kind: local                     # local | reference  (ADR-0016)
skill: agents-md-author
risk:
  adopt: { level: low, text: "A Markdown file. No runtime effect. Can mislead agents if it goes stale." }
  notAdopt: { level: medium, text: "Agents guess build/test commands and conventions; more failed runs, more review churn." }
blastRadius: "Agent sessions in this repo only."
links:
  - { title: "Company guide: writing AGENTS.md", url: "https://…" }
  - { title: "agents.md", url: "https://agents.md" }
effort: "15–30 minutes to review a draft"
remedy: draft          # draft | draft-with-input | guided | outside-repo (default draft); see improve-flow.md#four-kinds-of-help
proposalPaths: [AGENTS.md]   # optional: the only files a proposal may create or replace
---

## What it is
…
## Why it helps
…
## What good looks like
…
## How to do it yourself
…
```

`proposalPaths` (optional, 1 to 20 repository paths with `/`, no `.`, `..` or `.git` part, unique ignoring case)
limits the files a proposal for the topic may create or replace. Without it, the agent chooses the files, within
the limits of [ADR-0022 amendment 2](../adr/0022-local-judge-and-propose.md#amendment-2-2026-12-16-a-draft-from-any-finding)
(no CI definitions, CODEOWNERS or `.gitmodules`); with it, a proposal commits only these paths
([local runs](local-runs.md#what-propose-commits)); for `codeowners` the list is the
places GitHub reads, and a proposal writes only the one in use. With `remedy: draft-with-input`, `footing propose`
needs `--notes`.

The topic file is the single source for the Learn step of the improve flow, the PR body, and the
docs site. Skills reference it; they don't copy it.

## Rubrics

```yaml
# rubrics/agents-md.yaml
id: agents-md
version: 1.0.0
criteria:
  - id: commands-accurate
    weight: 0.35
    question: Do the build, test and lint commands in the file match the detected commands?
    guidance: Compare against facts.build.commands_detected. Missing commands score lower than wrong ones.
  - id: stack-accurate
    weight: 0.2
    question: Does the file describe the actual languages, frameworks and layout?
  - id: actionable
    weight: 0.2
    question: Would an agent know where to make a typical change and how to verify it?
  - id: concise
    weight: 0.1
    question: Is it focused on repo-specific facts rather than generic advice?
  - id: references-shared
    weight: 0.15
    question: Does it link to shared company guidance instead of copying it?
scale: { min: 0, max: 4 }        # per criterion; normalized to 0–1 and weighted
```

### Calibration

Each rubric ships with labelled examples (`calibration/<rubric>/<case>/`). `footing rules calibrate`
runs the grader over them for a given provider/model and reports agreement with `expected.yaml`
(status and per-criterion tolerance). A rubric or model change is only activated when calibration
passes the pack's `calibration.minAgreement` (`pack.yaml` `calibration: { minAgreement }`, default 0.85). This is how judgment stays consistent
across model changes.

## Level computation

For each levelled category:

```
level = max L such that ∀ check c with c.required ∧ c.level ≤ L:
          result(c) ∈ {pass, warn, not_applicable}
levelState = "unconfirmed" if any blocking result at level ≤ level+1 is unknown/error, else "confirmed"
```

Levels with no checks (3, 4 today) can't be reached until checks exist. A repo that passes all of
level 2 shows "Level 2" and the next level shows "not yet defined", so adding level 3 later needs no
code change.

## Publishing

```
footing rules lint rulepacks/footing-core        # schema, references, topic kinds, template vars
footing rules calibrate rulepacks/footing-core --provider azure --model <deployment>
footing rules publish rulepacks/footing-core     # hash, upload, register version (rule-author role)
footing rules activate footing-core@0.2.0        # make canonical; enqueues re-assessment of all repos
```

Publishing is append-only. Activation is audited. Rollback = activate the previous version.

**Tag every pack version.** The judge's agent reads the pack from the rule-pack repository
(`agent.judge.rulePacks.repo`; the POC: this repository) at the tag `rulepacks/<pack id>/v<version>` (the default of
`agent.judge.rulePacks.tag`; directory `rulepacks/<pack id>/`), which the request names but does not carry
([the agent `footing`](../agents/footing/README.md#where-the-rule-pack-comes-from)). Before a version is used to
assess, tag the commit whose `pack.yaml` has that version, e.g. `git tag rulepacks/footing-core/v0.3.0-draft.1`, and
push the tag. A missing tag fails the judge's runs (the checks read `unknown`). A tag is never moved: a change is a
new version.
