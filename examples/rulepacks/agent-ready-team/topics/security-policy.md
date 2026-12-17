---
id: security-policy
title: Security policy with a private report channel
kind: local
risk:
  adopt: { level: low, text: "A Markdown file. The private channel must be turned on (for example private vulnerability reporting)." }
  notAdopt: { level: high, text: "A person or an agent that finds a vulnerability can report it only in public." }
blastRadius: "How vulnerabilities in this repository are reported."
links:
  - { title: "Adding a security policy to your repository", url: "https://docs.github.com/code-security/getting-started/adding-a-security-policy-to-your-repository" }
effort: "30 minutes"
remedy: draft-with-input
proposalPaths: [SECURITY.md]
---

## What it is

A `SECURITY.md` at the root, in `.github/` or in `docs/`. It says which versions get fixes and how to report a
vulnerability in private.

## Why it helps

Agents run commands, add dependencies and change code that handles secrets and access. When an agent or a reviewer
finds a vulnerability, the policy tells them where to report it. A report in a public issue shows the problem to
everyone before it is fixed.

## What good looks like

- A private channel: a security advisory link or a security mailbox. Never "open an issue".
- Which versions are supported, or a statement such as "only the latest release gets fixes".
- A section for agents: never commit or print secrets; the paths that need a person's review (authentication,
  payments, infrastructure, CI definitions); new dependencies need approval; when you find a vulnerability, stop
  and report it.

## How to do it yourself

1. Turn on private vulnerability reporting for the repository, or choose a security mailbox.
2. Write `SECURITY.md` with that channel and the supported versions.
3. Add the agent section, with the sensitive paths of this repository.
