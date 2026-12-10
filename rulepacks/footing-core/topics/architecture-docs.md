---
id: architecture-docs
title: Documented architecture and patterns
kind: local
risk:
  adopt: { level: low, text: "Documentation only. Can mislead agents if it goes stale; keep it short and next to the code." }
  notAdopt: { level: medium, text: "Agents infer structure from whatever code they read first and copy the nearest pattern, good or bad." }
blastRadius: "Agent sessions and onboarding for this repo."
links:
  - { title: "ARCHITECTURE.md", url: "https://matklad.github.io/2021/02/06/ARCHITECTURE.md.html" }
  - { title: "Architecture decision records", url: "https://adr.github.io" }
remedy: draft-with-input
effort: "1–2 hours for a first version"
---

## What it is

A short description of the application's architecture in the repo (`ARCHITECTURE.md`,
`docs/architecture/`, or decision records), plus the patterns a change should follow, written where
agents read them: a "Patterns and conventions" section in AGENTS.md.

## Why it helps

Agents make changes that fit: the right layer, the existing abstraction, the agreed error handling. Without
it they copy whichever code they read first. People get the same benefit when they join.

## What good looks like

- A map of the main parts and how they talk to each other, in a page or two.
- The patterns to follow, with a pointer to an example ("new endpoints look like `OrdersController`").
- What not to do, and why, as decision records.
- AGENTS.md links to it instead of repeating it.

## How to do it yourself

1. Write `ARCHITECTURE.md`: the parts, the data flow, where things live.
2. Add a "Patterns and conventions" section to AGENTS.md with two or three examples to copy.
3. Record new decisions in `docs/adr/` as you make them.
