---
id: compile-time-enforcement
title: Style and standards enforced at build time
kind: local
risk:
  adopt: { level: medium, text: "Existing warnings can break the build when they become errors; fix or baseline them first." }
  notAdopt: { level: medium, text: "Agents and people learn about style and standards problems in review, or not at all; review time goes to things a tool could catch." }
blastRadius: "Builds and PR checks for this repo."
links:
  - { title: "EditorConfig", url: "https://editorconfig.org" }
  - { title: ".NET code style rules in the build", url: "https://learn.microsoft.com/dotnet/fundamentals/code-analysis/overview" }
remedy: guided
effort: "1–2 hours, more if many warnings exist today"
---

## What it is

The repo's style and standards rules (linter, formatter, analyzers, type checker) are configured in the
repo **and** fail the build or the PR check when they're broken. Configuration that only shows hints in
an editor doesn't count.

## Why it helps

An agent finds out in seconds that its change breaks a rule, and fixes it before anyone reviews it.
Reviewers stop commenting on formatting and naming, and the rules are the same for everyone, agents
included.

## What good looks like

- One config per tool, committed: `.editorconfig`, `eslint.config.js` or `biome.json`, `ruff.toml`,
  `.golangci.yml`, analyzer rule sets.
- The build or the PR pipeline runs them and fails on violations: `TreatWarningsAsErrors` and
  `EnforceCodeStyleInBuild` in `Directory.Build.props`, a `lint` step in CI, `tsc --noEmit` or `mypy`.
- The same command works locally, and AGENTS.md names it.

## How to do it yourself

1. Add the config for your stack, starting from your company's shared config if there is one.
2. Fix or baseline today's violations so the build is green.
3. Make the build or the PR pipeline fail on new violations.
4. Put the command in AGENTS.md ("Run `npm run lint` before you commit").
