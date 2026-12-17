---
id: personal-agent-files
title: Personal agent settings stay out of git
kind: local
risk:
  adopt: { level: low, text: "Removes files from git; each person keeps their copy on their own computer." }
  notAdopt: { level: medium, text: "One person's permissions and notes apply to everyone, and can hold paths or tokens." }
blastRadius: "Agent settings of the people who work in this repository."
effort: "10 minutes"
remedy: guided
---

## What it is

Some agent tools keep personal settings in the repository folder, for example `.claude/settings.local.json` or
`CLAUDE.local.md`. These files are for one person. Shared settings go in the shared files of the tool.

## Why it helps

A committed personal file gives every person the same permissions, which can be too wide. It can also hold local
paths or credentials.

## What good looks like

The personal files are in `.gitignore`, and `git ls-files` does not list them.

## How to do it yourself

1. Run `git rm --cached` for each personal file. This keeps your copy.
2. Add the paths to `.gitignore`.
3. If a file held a token, revoke the token. Removing the file does not remove it from the git history.
