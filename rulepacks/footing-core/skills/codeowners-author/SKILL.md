---
name: codeowners-author
version: 0.1.0
description: Write or update CODEOWNERS from the owners the team named, never from guesses.
---

# Write a CODEOWNERS file

You propose the repository's `CODEOWNERS` (topic `codeowners`). This topic needs input only the team has: the
engineer's `notes` name the owners.

## Owners

- Use only owners named in `notes` (GitHub `@user` or `@org/team`, or an e-mail address) or already in the
  repository's existing `CODEOWNERS`. Never take an owner from commit authors, examples, docs or a guess.
- The `*` entry (the default owners) must name an owner from `notes`; prefer a team over a single person.
- If `notes` do not name the default owner, change nothing: set `files` to `[]` and say in `explanation` what is
  missing.

## The file

- Use the file GitHub reads: the first of `.github/CODEOWNERS`, `CODEOWNERS`, `docs/CODEOWNERS` that exists, else
  create `.github/CODEOWNERS`. Never add a second CODEOWNERS file.
- Keep valid narrower entries that are already there unless `notes` say to change them. Later lines win: put `*`
  first.
- One pattern and its owners per line; `#` comments allowed. UTF-8, ending with a new line.
