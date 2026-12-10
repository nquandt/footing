---
id: environment-abstraction
title: Abstracted environment dependencies and integration tests
kind: local
risk:
  adopt: { level: medium, text: "Containers and test doubles drift from the real services; keep contracts and versions in step." }
  notAdopt: { level: high, text: "Changes can only be verified in a shared environment, so agents can't check their own work and integration bugs reach later stages." }
blastRadius: "Local development, tests and CI for this repo."
links:
  - { title: "Testcontainers", url: "https://testcontainers.com" }
  - { title: "Dev containers", url: "https://containers.dev" }
remedy: guided
effort: "a day or more, depending on the dependencies"
---

## What it is

The services an application depends on (databases, queues, caches, other APIs) are behind interfaces
and can be started locally or replaced in tests: a compose file, a dev container, an app host, test
containers, or test doubles. Integration tests use them.

## Why it helps

An agent can run the application and its integration tests without access to a shared environment, so
it can verify a change end to end before a person looks at it. Tests stop failing because a shared
environment is down or changed.

## What good looks like

- One command starts the dependencies (`docker compose up`, the app host, or the test fixture).
- Configuration comes from the environment, with a documented local default.
- Integration tests run in CI against the same containers or doubles.
- AGENTS.md says how to run them.

## How to do it yourself

1. List the external dependencies and how the code reaches them.
2. Put each behind an interface or client you can configure.
3. Add a compose file or test containers for the ones you can run, and doubles for the rest.
4. Add integration tests that use them, and run them in the PR pipeline.
