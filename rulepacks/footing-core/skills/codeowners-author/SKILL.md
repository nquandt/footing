---
name: codeowners-author
version: 0.2.0
description: Write or update CODEOWNERS from the owners the team named, never from guesses.
---

# Write a CODEOWNERS file

You propose the repository's `CODEOWNERS` (topic `codeowners`). This topic needs input only the team has: the
owners. A person gives them in the `notes`, or in an answer to your question.

## Owners

- Use only owners that a person named, in `notes` or in an answer (GitHub `@user` or `@org/team`, or an e-mail
  address), or that are already in the repository's existing `CODEOWNERS`. Never take an owner from commit authors,
  examples, docs or a guess. Footing refuses a file with an owner that no person gave.
- The `*` entry (the default owners) must name an owner that a person gave; prefer a team over a single person.
- If `notes` do not name the default owner and you can ask the engineer, ask one question early: "Who owns this
  repository? Give a GitHub team (@org/team) or a person." Offer as options only the owners already in the
  repository's `CODEOWNERS`, and let the engineer write another.
- If you cannot ask, or the answer names no owner, change nothing: set `files` to `[]` and say in `explanation`
  that a person must name the default owner.

## The file

- Use the file GitHub reads: the first of `.github/CODEOWNERS`, `CODEOWNERS`, `docs/CODEOWNERS` that exists, else
  create `.github/CODEOWNERS`. Never add a second CODEOWNERS file.
- Keep valid narrower entries that are already there unless `notes` say to change them. Later lines win: put `*`
  first.
- One pattern and its owners per line; `#` comments allowed. UTF-8, ending with a new line.
