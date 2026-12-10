# ADR-0006: Rule packs are versioned data

- Status: Proposed
- Date: 2026-12-07

## Context

"If a study says drop AGENTS.md, do X instead, we update the rule set once." Levels 3–4 are unknown
today but must fit later without a rewrite. Non-engineers (practice owners, architects) should be able to review
rule changes.

## Decision

- A **rule pack** is a directory of YAML and Markdown: `pack.yaml` (metadata, levels, categories),
  `checks/*.yaml`, `topics/*.md` (what / why / risk of adopting / risk of not adopting / blast
  radius / links), `rubrics/*.yaml` (for agent-judgment checks), and optional `calibration/` examples.
- Packs have an id and **semver version**. A published version is immutable and content-addressed
  (SHA-256 of the canonicalized tree). The server stores published packs; exactly one version per
  pack is *active* for canonical scoring at a time.
- **Levels are data.** A pack declares any number of levels; a check belongs to at most one level.
  Level computation is generic: a repo is at level *N* when every `required` check at levels ≤ *N* is
  `pass` or `not_applicable`.
- **Health signals** are checks in a non-level category (`health`), so they share the same engine,
  suggestion flow and UI.
- **Check types are code; checks are data.** The engine ships a registry of check types
  (`file-exists`, `file-content`, `fact`, `fact-age`, `all`, `any`, `agent-judgment`). A pack
  declares the minimum engine version it needs. A new check type is a code change; a new check is not.
- **Thresholds are parameters** with defaults in the pack, overridable by policy per repo archetype
  (service, library, IaC, …) and per scope (org, team, repo).
- Packs live in this repo under `rulepacks/` for the POC; publishing is a CLI command that validates,
  hashes and uploads. Ownership of the pack is an [open question](../open-questions.md); the format
  doesn't depend on the answer.

Format: [rule-packs spec](../specs/rule-packs.md).

## Consequences

- A guidance change is a reviewed PR to `rulepacks/`, then a publish. Every repo is re-scored
  automatically; the UI shows the pack version behind every result.
- Trend charts must account for pack changes: each assessment records its pack version, and charts mark
  version boundaries.
- A YAML schema to learn. Mitigated with a JSON Schema (generated from zod) for editor validation and
  a `footing rules lint` command.

## Alternatives considered

- **Rules in TypeScript:** most flexible, but every change is a deploy, and reviewers must read code.
- **A general policy language (OPA/Rego, CEL) for every check:** powerful, but a steep learning curve
  for practice owners. The `fact` check type may adopt CEL later for expressions if the typed operators
  prove too limited.
