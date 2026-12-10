# ADR-0013: Change requests are opened as the user when a person asks, as a service when automation does

- Status: Proposed
- Date: 2026-12-07 (revised 2026-12-08: user identity for engineer-initiated changes; revised 2026-12-08 by [ADR-0018](0018-run-definition-and-owner-judge-direct-call.md): engineer as author and committer, `Generated-by` trailer, run owner model)

## Context

The improve flow ends with a PR. Two kinds of change will exist:

1. **Engineer-initiated** (Phase 3): an engineer picks a suggestion, reviews the draft, and asks for a
   PR. They should be visibly the author. They chose the change, they own that improvement for their
   team, and reviewers should see a colleague, not a bot.
2. **Automated** (Phase 5+): the opt-in maintenance bot, or team-configured automated pushes. No person
   clicks "apply"; the team owns the decision through its policy. That needs a service identity.

Write access across 1,000+ repos is a large blast radius, and the brief says "inform, don't force" and
"opt-in". Sand / Agent Plane don't offer Entra on-behalf-of (OBO) through Agent Plane: a person's run
goes to Sand as a service caller that names the person, who granted the caller beforehand
([ADR-0018](0018-run-definition-and-owner-judge-direct-call.md)).

## Decision

- **Reader identity (unchanged).** GitHub App "Footing Reader" installed org-wide, read-only; ADO
  service principal / managed identity with read access. Used for discovery and collection.
- **Contributor GitHub App** "Footing Contributor" (`contents: write`, `pull_requests: write`),
  installed **only on repos (or orgs) whose teams opted in**. Its install scope is the opt-in list,
  enforced by GitHub. It is used in two modes:
  - **User mode (default for engineer-initiated changes).** The engineer authorizes the app once
    (GitHub App user authorization). Footing uses the resulting **user access token**; the branch,
    commit and PR are attributed to the engineer ("via Footing Contributor"). The token can only do what
    *both* the app and the user may do, so an engineer without write access to the repo can't open a
    PR through Footing.
  - **Service mode (automation only).** Installation token; PR authored by the app. Used by the
    maintenance bot and by any team-configured automated pushes.
- **Azure DevOps.**
  - **User mode:** Entra **on-behalf-of**. Footing's Entra app has delegated Azure DevOps permission;
    the server exchanges the signed-in user's token (from the Container Apps auth token store) for an
    ADO token and pushes + opens the PR as the user. ADO's own permissions decide whether they can.
  - **Service mode:** a separate contributor service principal granted *Contribute* and *Contribute to
    pull requests* per opted-in repo.
- **Mode rules.**
  - A change request records `identityMode` (`user` \| `service`), the author, and the requester.
  - Engineer-initiated changes use user mode. If it isn't available (no GitHub authorization yet, no
    write permission, ADO OBO consent missing), the UI says why and offers **authorize**,
    **download patch**, **run locally**, or **ask a teammate with access**. There is **no silent
    fallback** to the service identity. A team may allow service mode for its engineer-initiated
    changes through policy (`changes.allowServiceForRequested: true`). The PR body then names the
    requester.
  - Automated changes always use service mode, and the PR body names the team policy that enabled
    them.
- **Ownership of the improvement.** The requester becomes the suggestion's **assignee** (the person
  who owns this improvement) until the PR is merged or closed. The team and health views show
  "in progress by <name>", never as a score.
- **The server opens PRs; agents never do.** Agent runs return a patch with read-only repo access
  ([ADR-0007](0007-agent-work-through-async-agent-run-api.md)); the engineer reviews and edits it; the
  server creates the branch (`footing/<topic>/<short-id>`), commits through the platform API (no
  clone), and opens the PR in the chosen mode. In user mode the engineer is **author and committer**;
  every commit carries the trailer `Generated-by: footing-proposer@<version>`
  ([ADR-0018](0018-run-definition-and-owner-judge-direct-call.md)).
- **PR body** always includes the topic's what / why / risk of merging / risk of not merging / blast
  radius, the definition that drafted it (`footing-proposer@<version>`), the run's owner, and the model.
- **Token handling.** GitHub user refresh tokens are encrypted at rest (envelope encryption, key in
  Key Vault), scoped to the contributor app, revocable by the user in Footing and in GitHub. ADO OBO
  tokens aren't stored beyond the request.

## Consequences

- Clear attribution and ownership for engineer-initiated changes; repo permissions stay where they
  are: on the platform, per user.
- Automation has its own, separately visible identity, so "the bot did it" and "an engineer did it" are never
  confused.
- An extra one-time GitHub authorization step per engineer, and ADO delegated-permission admin consent
  for Footing's Entra app (an [open question](../open-questions.md)).
- Footing stores user tokens: more security surface (see [security](../specs/security.md)).
- The PR mode (`user` / `service`) is separate from the Propose run's owner (`on-behalf-of` /
  `service`, [ADR-0018](0018-run-definition-and-owner-judge-direct-call.md)). On a move, an
  on-behalf-of run maps to a Sand service caller naming the engineer, a service-owned run to Agent
  Plane; there is no OBO through Agent Plane. The `user` / `service` split for PRs carries over
  unchanged, since the server, not the agent, opens PRs.

## Alternatives considered

- **Service identity for everything** (the first draft of this ADR): simplest, but every improvement
  looks like a bot PR, and ownership of the change is unclear.
- **User identity for everything:** automation has no person to act as; a bot impersonating whoever
  enabled it would misattribute changes.
- **One app with read+write everywhere:** unacceptable blast radius.
