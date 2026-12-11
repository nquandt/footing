---
id: codeowners
title: CODEOWNERS
kind: local
skill: codeowners-author
proposalPaths: [.github/CODEOWNERS, CODEOWNERS, docs/CODEOWNERS]
risk:
  adopt: { level: low, text: "Adds required reviewers when branch protection uses code owners." }
  notAdopt: { level: medium, text: "Nobody is clearly responsible; reviews and questions go to whoever is around." }
blastRadius: "Review routing for this repo."
links:
  - { title: "About code owners", url: "https://docs.github.com/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners" }
remedy: draft-with-input
effort: "10 minutes"
---

## What it is

A `CODEOWNERS` file (in `.github/`, the root or `docs/`) mapping paths to the people or teams who own
them. A `*` entry sets the default owners.

## Why it helps

People and tools can see who owns the repo, and reviews reach the right team.

## What good looks like

A `*` line with a team (not a single person), plus narrower entries where ownership differs.

## How to do it yourself

Update the CODEOWNERS file GitHub reads (`.github/`, the root or `docs/`, first found), or create
`.github/CODEOWNERS` if there is none. Add a `*` entry naming the team that actually owns the repository.
