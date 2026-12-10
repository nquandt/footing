---
id: requirements-format
title: A standard requirement format
kind: local
risk:
  adopt: { level: low, text: "A template. Can become box-ticking if it asks for too much." }
  notAdopt: { level: medium, text: "Agents and people start work from vague requests and guess what done means; review becomes the place requirements get written." }
blastRadius: "How work is written for this repo."
links:
  - { title: "GitHub issue templates", url: "https://docs.github.com/communities/using-templates-to-encourage-useful-issues-and-pull-requests" }
  - { title: "Azure DevOps pull request templates", url: "https://learn.microsoft.com/azure/devops/repos/git/pull-request-templates" }
remedy: draft-with-input
effort: "30 minutes for templates; the alignment takes longer"
---

## What it is

The team agrees on one format for requirements (context, the change wanted, acceptance criteria, out of
scope) and uses it everywhere work is written: issues or work items, specs, and pull requests that link
back to them.

## Why it helps

An agent given a well-formed requirement can plan, build and check its work against the acceptance
criteria. A reviewer can check the change against what was asked, not against a guess.

## What good looks like

- Issue or work item templates with acceptance criteria.
- A PR template that asks for the work item link and how the criteria were met.
- Larger changes start from a short spec in the repo.

## How to do it yourself

1. Agree the format as a team; keep it to four or five headings.
2. Add issue templates (or work item templates in Azure Boards) and a PR template.
3. Point AGENTS.md at the format so agents ask for missing acceptance criteria.

Footing sees templates and PR links in the repo. The format of work items in Azure Boards, GitHub
issues or Jira needs a work tracker plugin.
