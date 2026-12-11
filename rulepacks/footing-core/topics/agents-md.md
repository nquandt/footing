---
id: agents-md
title: AGENTS.md
kind: local
skill: agents-md-author
proposalPaths: [AGENTS.md]
risk:
  adopt: { level: low, text: "A Markdown file. No runtime effect. Can mislead agents if it goes stale." }
  notAdopt: { level: medium, text: "Agents guess build/test commands and conventions; more failed runs, more review churn." }
blastRadius: "Agent sessions in this repo only."
links:
  - { title: "agents.md", url: "https://agents.md" }
remedy: draft
effort: "15–30 minutes to review a draft"
---

## What it is

A Markdown file at the repository root that tells coding agents how this repo works: how to build,
test and lint it, how it is laid out, and the conventions to follow.

## Why it helps

Agents stop guessing commands and conventions, so their changes are more likely to build and pass
review the first time.

## What good looks like

Short and specific to this repo: the real commands, the layout, where typical changes go, and links
to shared guidance instead of copies of it.

## How to do it yourself

Add `AGENTS.md` at the root with sections for build/test/lint commands, layout and conventions. Check
each command by running it.
