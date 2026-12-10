# ADR-0016: Skills and guidance are shared assets, distributed by reference

- Status: Proposed
- Date: 2026-12-07

## Context

"The skills and docs are the real asset. The UI is one way to use them." and "Reference over copy":
with 1,000+ repos we must never need 1,000 PRs to update shared guidance.

## Decision

- Skills use the **Agent Skills format** (`skills/<name>/SKILL.md` with frontmatter, plus optional
  scripts and references), which pi, Claude Code and GitHub Copilot all load. One skill per topic
  that needs authoring help (`agents-md-author`, `codeowners-author`), plus grader skills used by
  judgment checks (`agents-md-grader`).
- Topic content (what / why / risks) lives in the rule pack, and skills link to it rather than copying
  it.
- **Every suggestion is classified** in its topic metadata as `local` (must live in the repo, e.g. an
  AGENTS.md describing *this* repo's build) or `reference` (shared, e.g. company coding guidance). For
  `reference` topics, proposals add a **link** to the central source, not the content. The rule pack
  linter rejects a `reference` topic whose skill writes shared content into repos.
- Distribution of the skills registry to engineers' harnesses (pi package, Claude Code plugin, MCP
  server, sync on repo open) is Phase 5 and an [open question](../open-questions.md). For the POC,
  skills are versioned in this repo and the CLI can install them locally.

## Consequences

- The web flow and local runs produce the same output from the same skill version.
- The `local`/`reference` question is asked for every new topic, as the brief requires, because the
  schema forces an answer.

## Alternatives considered

- **Platform-specific prompts inside the server:** not reusable by engineers; the asset would be locked
  in the UI.
