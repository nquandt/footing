---
id: automated-gates
title: Automated checks instead of manual checkpoints
kind: local
risk:
  adopt: { level: medium, text: "Removing a manual gate shifts trust to the checks; they must cover what the person used to look at." }
  notAdopt: { level: medium, text: "Work waits for a person at each checkpoint; agents can't carry a change through, and the checkpoint often becomes a rubber stamp." }
blastRadius: "The delivery pipeline for this repo."
links:
  - { title: "Azure Pipelines approvals and checks", url: "https://learn.microsoft.com/azure/devops/pipelines/process/approvals" }
  - { title: "GitHub deployment environments", url: "https://docs.github.com/actions/deployment/targeting-different-environments/using-environments-for-deployment" }
remedy: guided
effort: "varies: start with the checkpoint that waits longest"
---

## What it is

Every pull request is built and tested by a pipeline, and the path to production relies on automated
checks (tests, scans, health checks, progressive rollout) rather than people pausing the pipeline to
approve it.

## Why it helps

Changes, including agent changes, move as fast as the checks allow. Each manual checkpoint is replaced
by something that runs every time and says why it failed.

## What good looks like

- A PR pipeline runs build, lint and tests on every pull request.
- No `ManualValidation` or manual-intervention steps; required reviews stay on the PR, not mid-pipeline.
- Where an approval is a legal requirement, it's automated where possible (a change record created by
  the pipeline) and kept to the last step.

## How to do it yourself

1. Add a PR pipeline if there isn't one.
2. List the manual checkpoints and what the person checks at each.
3. Turn each check into an automated one, then remove the checkpoint.

Footing sees manual steps in pipeline files today. Approvals configured on environments or branch
policies outside the repo come later, with platform facts.
