---
id: archive-or-confirm
title: Archive or confirm a quiet repo
kind: local
risk:
  adopt: { level: low, text: "Archiving makes the repo read-only; it can be unarchived." }
  notAdopt: { level: low, text: "Quiet repos look maintained when they may not be; dependencies age unnoticed." }
blastRadius: "This repo only."
links: []
remedy: outside-repo
effort: "5 minutes"
---

## What it is

A repo with no change for longer than the quiet period is an opportunity to decide: archive it, or
confirm it is intentionally stable.

## Why it helps

The inventory then reflects what is actually maintained.

## What good looks like

Active repos change; stable ones are marked as intentionally static (through team settings); unused
ones are archived.

## How to do it yourself

Archive the repo on its platform, or ask for the check to be turned off for it with a reason.
