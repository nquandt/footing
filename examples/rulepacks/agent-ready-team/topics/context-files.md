---
id: context-files
title: Root context files for agents
kind: local
risk:
  adopt: { level: low, text: "Markdown files with no runtime effect. They mislead agents if nobody keeps them current." }
  notAdopt: { level: medium, text: "Agents guess commands and layout, edit the wrong layer, and make more failed runs." }
blastRadius: "Agent sessions in this repository only."
links:
  - { title: "AGENTS.md", url: "https://agents.md" }
effort: "1 to 2 hours for all three files"
remedy: draft-with-input
proposalPaths: [README.md, AGENTS.md, ARCHITECTURE.md]
---

## What it is

Three files at the repository root:

- `README.md`: what the project is, how to set it up and how to run it.
- `AGENTS.md`: the instructions for a coding agent. Give the build, test and lint commands, the conventions, and
  the paths an agent must not change without approval.
- `ARCHITECTURE.md`: the main parts of the system, what each part does, how data moves between them, and where the
  code of each part is.

## Why it helps

An agent starts each session with no memory of the repository. These files are what it reads first. Without them,
it guesses build commands and conventions, and it can change the wrong part of the system.

## What good looks like

- Each command in the files exists in the build files or in the CI definition. When they disagree, the CI
  definition is correct.
- Each directory named in `ARCHITECTURE.md` exists.
- No template text is left: no TODO, TBD or placeholders.
- Tool-specific files (for example `CLAUDE.md` or `.github/copilot-instructions.md`) point to `AGENTS.md` and add
  only what is specific to the tool. Two files that give different commands are worse than one file.

## How to do it yourself

1. Copy the commands from the CI definition into `AGENTS.md`, in code blocks.
2. Write at least one boundary in `AGENTS.md`: a path or an action that needs a person's approval.
3. List the top-level directories in `ARCHITECTURE.md`, with one line for each.
4. Link the three files to each other from `README.md`.
