# ADR-0018: Agent runs have a definition and an owner; Judge is a direct model call

- Status: Proposed
- Date: 2026-12-08 (decision 3 amended 2026-12-09: [Judge is an agent run](#amendment-2026-12-09-judge-is-an-agent-run);
  decision 4 replaced 2026-12-11: [an engineer's Draft is the engineer's work](#amendment-2026-12-11-an-engineers-draft-is-the-engineers-work))

## Context

[ADR-0007](0007-agent-work-through-async-agent-run-api.md) put all agent work behind a generic Agent Run
API, and [ADR-0017](0017-pi-based-agent-host.md) built a pi host for it until Sand / Agent Plane is
ready. The platform team answered with a [report](../research/2026-12-08-platform-report.md) and
[guidance](../research/2026-12-08-platform-guidance.md) (2026-12-08). The facts that matter:

- Sand 0.19.7 and Agent Plane 0.7.2 are a one-owner POC in Central US. They have no onboarding date, no
  SLA and no non-prod environment for other teams.
- Agent Plane is a chat API today. It has no structured output, artifacts, clone at a SHA, input files,
  skills, per-run usage or auth for service callers. A typed run API is planned (the platform's ADR
  0013) with **our contract as its first draft**, so a later move should be a change of base URL and
  auth only.
- The platform models a run as a **definition** (what Footing owns: skill, input/output schemas, tools,
  workspace rule, artifacts) plus an **owner** (whose work it is: identity, Git access, who pays for the
  model, who sees the run). A person's run (`on-behalf-of`) goes to Sand as a service caller and uses
  that person's model login. An agent's run (`service`) goes to Agent Plane. There is no OBO through
  Agent Plane, and Sand doesn't take a user assertion: the caller names the person, and the person has
  granted the caller beforehand.
- Footing's POC Propose is a person's run: the engineer asks, the engineer is author and committer,
  and the engineer's Copilot seat pays.
- Judge needs no repo, no tools and no identity. A sandbox per call adds minutes of startup for
  nothing. The platform agrees Judge should be a direct model call, shaped like a run so it can move
  behind a run host later (their open item R-2).
- Platform limits that constrain the contract: instructions ≤ 32 KiB, prompt ≤ 200,000 characters,
  long poll `wait` ≤ 25 s, no usage reported to callers yet. On Azure, egress is `open` or `deny`
  (no allow lists), the harness has a shell, and a person's Sand sandbox isn't read-only yet (Sand S7).

## Decision

1. **Keep the pi host and the generic contract for the POC.** No `agent-plane` adapter against
   today's chat API: Propose would lose structured output, the diff and clone at a SHA. Footing sends
   the [Agent Run API spec](../specs/agent-run-api.md) and the conformance suite to the platform team
   as input to their run API.
2. **A run has a definition and an owner.**
   - **Agent task** (Footing's definition): `footing-judge` and `footing-proposer`, each versioned by
     its skill (`footing-proposer@<skill version>`): skill, prompt template, input files, output
     schema, workspace rule ("one repo at a commit, read-only"), artifacts. They live in
     `packages/agent-tasks`. Every run and call carries `metadata.definition` with that name and
     version.
   - **Agent definition** (the host's): `repo-reader` and `repo-author` keep tools, limits, default
     model and, new, a **Git policy** (`git: { access: read, allow: [<target globs>] }`). Both are
     read-only for Git in every owner mode. The host keeps its own `deny-write`.
   - **Owner** is the contract's `identity` field, now
     `{ "mode": "on-behalf-of", "subject": "<Entra object id>" }` or `{ "mode": "service" }`.
     `userAssertion` is removed. The caller authenticates as itself and names the person; the platform
     checks that the person has a model login and has allowed the caller. If not:
     `403 login_required` (not retryable until the person links). The owner decides the model login
     (who pays) and who may see the run. **The clone is always read-only.** On our POC host it uses the
     agent definition's read-only credential, not the person's. On Sand, a person's run clones with the
     person's own Git login, made read-only by Sand S7, so the person must be able to read the repo
     (decided 2026-12-08, [open question 37](../open-questions.md#from-the-platform-team)). The run resource echoes `identity`.
3. **Judge is a direct model call, not a run.** *Superseded on 2026-12-09 by the
   [amendment](#amendment-2026-12-09-judge-is-an-agent-run): Judge is an Agent Plane run; `ModelCallClient` and its
   adapters were removed.* New port `ModelCallClient`:
   `call(req: ModelCallRequest, opts: { idempotencyKey }) → { output, text?, usage?, model }`.
   `ModelCallRequest` is a subset of a run request with the same field names: `prompt`, `skills`
   (inline only), `workspace.files`, `output.schema`, `model`, `metadata`. Adapters:
   - `model-call-foundry`: one chat-completions request to the Foundry (Azure OpenAI-compatible)
     endpoint with a strict JSON Schema `response_format`; the skill and file contents go into the
     messages. Auth: the server's managed identity (Entra), with a Key Vault key as fallback. Timeout
     120 s.
   - `model-call-sand` (proposed 2026-12-08, [open question 39](../open-questions.md#from-the-platform-team)):
     the same request through the model logins Sand already holds (GitHub Copilot, Anthropic). It pays with
     the owner's login, so it suits a run as an engineer now and the service-owned Judge once Sand funds
     inference for a service (platform AP-5).
   - `model-call-fake`: tests.
   - Moving Judge behind a run host later is a new adapter that maps the same request to
     `POST /v1/runs` with `repo-reader`. Nothing above the port changes.
   Judge is owned by Footing (`service`): it's batch work no one person asked for, and Footing's
   Foundry resource pays. It runs in the server, concurrency 10.
4. **POC Propose runs on behalf of the engineer** on our host. *Replaced on 2026-12-11 by the
   [amendment](#amendment-2026-12-11-an-engineers-draft-is-the-engineers-work): a Draft is an on-behalf-of Agent Plane
   run in the engineer's Sand context; no pi host, no Copilot login linking, the PR is a draft PR pushed through Sand.*
   1. The sandbox clones with the host's read-only PAT, never the engineer's credentials (on our host; see
      decision 2 for Sand).
   2. The model runs with the **engineer's GitHub Copilot login**, which the host holds per subject.
      The engineer links it once through a device flow. The host exposes this as host-specific
      endpoints (`POST /v1/logins`, `GET /v1/logins/{id}`, `DELETE /v1/logins/{subject}/{provider}`);
      they are not part of the generic contract, because on Sand the person signs in to Sand directly.
      Tokens are envelope-encrypted at rest and deleted after 90 days without use. That mirrors Sand's
      90-day service grant.
   3. The agent returns a `git-diff` artifact and never commits. The server validates the patch.
   4. The server commits through the platform API with the **engineer as author and committer** and
      the trailer `Generated-by: footing-proposer@<version>`, pushes a new branch
      (`footing/<topic>/<short-id>`) with the engineer's token, and opens the PR
      ([ADR-0013](0013-change-request-identity-user-and-service.md)).
   5. Footing records the owner (`identity`) and the definition (`metadata.definition`) on the run and
      on the proposal.

   Using an engineer's Copilot entitlement from a server needs sign-off from the GitHub admin
   ([open question 13](../open-questions.md)). Until then, and wherever it's refused, config
   `agent.propose.owner: service` runs Propose on Foundry as Footing. The engineer is still author and
   committer of the PR. There is no silent fallback per request: an engineer without a linked login
   sees **link Copilot**, **run locally** or **ask a teammate**.
5. **Contract changes in the [Agent Run API](../specs/agent-run-api.md):**
   - `GET /v1/runs/{id}?wait=<0–25>`: long poll that returns as soon as the run's status changes or
     `wait` seconds pass. `Retry-After` stays. Footing's server keeps polling with `Retry-After`.
   - `metadata` is echoed on the run. Footing always sets `metadata.correlationId`. The host writes it
     on every log line and run event for that run, and passes it into the sandbox (`RUN_CORRELATION_ID`).
   - `result.usage` is optional. Footing's USD budget (`agent.dailyBudgetUsd`) applies to work that
     Footing owns (Judge, service-owned runs). On-behalf-of runs are bounded by the per-repo proposal
     limit, and their usage is recorded when present.
   - Inline skills total ≤ 32 KiB and must work when inlined into a prompt as one section (the
     platform's instruction limit).
   - New error code `login_required` (403, not retryable).
6. **The move maps owner to host:**

   | Owner | Platform host | Needs from the platform |
   | --- | --- | --- |
   | `on-behalf-of` | Sand service caller (`Sand.Service`, `x-sand-on-behalf-of`) | Engineers are Sand users with a Copilot login who granted Footing; Sand S1 (clone at a commit), S2 (input files), S3 (writable paths), S4 (no shell, no repo context files), S5 (timeout, turns), S6 (diff export), S7 (read-only sandbox); the service path leaves preview. The clone uses the engineer's Git login, read-only by S7 ([question 37](../open-questions.md#from-the-platform-team)) |
   | `service` | Agent Plane runs | Footing in the invoke list (A3); agent `footing` registered with a read-only Git policy and personas for `repo-reader` and `repo-author` ([question 38](../open-questions.md#from-the-platform-team)); run API A1–A4; Sand S1–S6 |
   | Judge (`ModelCallClient`) | stays a direct call unless the platform's R-2 offers a cheap tool-less run | — |

   The `agent-run-http` adapter picks the host per owner from config. A Propose pilot on the platform
   starts once S1, S6 and S7 exist.

## Amendment (2026-12-09): Judge is an agent run

The owner rejected decision 3 and the separate Azure OpenAI resource of the Phase 2 plan (D1):

> "we literally have agentplane and sand and sandboxes and our github copilot inference.. THATS what we should be
> using for any agentic/model work.. sure we could just do a simple chat completion.. but an agent can also do it.. i
> dont care that the work is fairly small."

1. **Judge is a run** on the [Agent Run API](../specs/agent-run-api.md), submitted through `AgentRunClient`: agent
   `footing`, persona `reader` (platform ADR 0013 R-8), `identity: service`. Inference is the agent's GitHub Copilot
   through Sand. Footing makes no direct model call; `ModelCallClient`, `model-call-openai` and `model-call-fake` are
   gone. `packages/managed-identity` stays (Azure DevOps and the Agent Plane token use it).
2. **Typed input, no file contents.** The run's `input` is `{ rulePackId, repoUrl, branch?, ref }` with `ref` the
   commit Footing assessed; the agent clones the repo in its sandbox with its own identity. One run per pack and
   commit grades every judged check of the pack; the output is keyed by check id. The agent sets the output with
   the output tools Agent Plane injects (up to 3 hints, then the run fails as stuck); Footing checks it again and
   recomputes the scores.
3. **Cache** by pack@version, rubric and skill versions, repo, commit and agent/persona; a second key with the graded
   files' hashes from the facts lets a commit that changes no graded file reuse the judgment.
4. **A daily run cap** (`agent.judge.dailyRunCap`) replaces `agent.dailyBudgetUsd`: Copilot inference has no
   per-call price. One usage row per run; tokens and model when the run reports them.
5. **Stale runs.** A run that does not end within `agent.judge.staleAfterSeconds` is left running (a run can resume)
   and its checks read `unknown` (`judge_stale`); the next assessment judges again.
6. **Access.** The `footing` agent identity needs read access to every judged repository on GitHub and Azure DevOps,
   and the Sand repository list must include those orgs.

Consequences: a judgment costs a sandbox (minutes, not seconds) and Phase 2 depends on Agent Plane's run API (A1
to A4) and the agent `footing`; until then the judge is off and judged checks read `unknown`.

## Amendment (2026-12-11): an engineer's Draft is the engineer's work

The owner decided (2026-12-11) how Phase 3 drafts run. It replaces decision 4 and the build plan's proposal D3
(drafts as service work of the agent `footing`):

> A Draft that an engineer starts in the web UI is that engineer's work (platform ADR 0006): an on-behalf-of Agent
> Plane run in the engineer's Sand context, using the engineer's inference, with the PR opened as the engineer. The
> scheduled Judge stays service work of the agent `footing`. Footing never selects the model provider and has no
> AOAI/Foundry client. An engineer signs in once (to Sand) for model access and Git; Footing adds no Copilot or
> GitHub login flow of its own.

1. **The owner is a parameter, not an assumption.** The contract's `identity` is a tagged union. Footing sends
   `{ mode: "on-behalf-of", subject: <Entra object id> }` for a Draft an engineer starts and `{ mode: "service" }`
   for the Judge. A team agent's run (automation that a team owns) is a later mode of the same union; it is not
   built. Config `agent.propose.owner` (`on-behalf-of`, the default, or `service`) picks the owner of Propose runs;
   the `agent_runs` table stores `owner_mode` and an optional `owner_subject`, so a third mode needs no schema
   change. Automated drafts (the maintenance bot, a lead's batch) will use service or team-agent inference, never a
   person's.
2. **Two runs per proposal, both on Agent Plane, agent `footing`:**
   - **Draft:** persona `author`, Git `read`, no pull request. Input `{ rulePackId, topic, repoUrl, branch?, ref,
     checks, suggestions, notes? }`; output `{ title, explanation, files: [{ path, reason, content }], stillToDo? }`.
     The file contents are in the output (Agent Plane returns no artifacts). Footing checks them itself
     (`checkProposal` in `@footing/rules`, the same checks as `footing propose`): only the topic's `proposalPaths`,
     regular text files, no secret-shaped text, CODEOWNERS owners from the engineer's notes, at most 20 files and
     200 KiB, and the diff is computed by Footing against the base it read through the connector.
   - **Apply:** persona `publish`, Git `push-branch` (prefix `footing/`), pull requests `draft`. Input: the approved
     files, the base commit, the branch name, the PR title and body and the commit trailer
     `Generated-by: footing-proposer@<version>`. Output `{ branch, commit, pullRequest: { url, number } }`. The push
     and the draft PR are the engineer's: Sand's Git proxy pushes with the engineer's GitHub login, and the PR goes
     through the engineer's own GitHub connection. Footing then reads the pushed commit's tree through its connector
     and compares it with the approved files (`checkPushedTree`); anything else marks the proposal `mismatch` and
     the page says to close the PR.
3. **Guardrails that do not depend on the agent:** the draft run can't push; the apply run can push only to
   `agent/footing/…` branches, never to a protected branch (Sand refuses `main`, `master` and the default branch), and
   can open only draft PRs (Sand refuses merges). A human reviews the draft PR before anyone merges it. Repo
   content is untrusted: the fixture repo `test/fixtures/repos/prompt-injection` and its tests
   (`apps/server/test/proposals.test.ts`) show that a draft that writes outside `proposalPaths` or carries a token
   is refused, and that a push of anything but the approved change, to another branch, or with a pull request in
   another repository is a `mismatch`, never `pr_open`.
4. **Footing holds no person's tokens.** No `/v1/logins`, no `/api/v1/me/model-login`, no contributor GitHub App
   with user authorization, no stored refresh tokens. The engineer's prerequisites are on the platform: a Sand
   account with `sand login github-copilot` and `sand login github`, a GitHub connection in Switchboard, and a grant
   that lets Agent Plane act for them.
5. **ADR-0017 is superseded.** Footing builds no pi host.

Consequences:

- Draft depends on Agent Plane running a persona **on behalf of a person** (platform R-7, not built): the Sand
  session is the person's (`x-sand-owner: user:<oid>`, Agent Plane as a person-mode Sand service caller), and the
  output tools accept that run. Until then the server refuses an on-behalf-of Propose with `unsupported_feature`
  and the Improve lens says drafts are not available yet; the flow runs end to end against `agent-run-fake` in
  development and tests.
- The draft's clone uses the engineer's Git login (open question 37): the engineer must be able to read the repo.
  Sand S7 (a read-only per-sandbox repo list) would make the draft session read-only by policy as well as by
  persona.
- Azure DevOps drafts wait for Sand to push to Azure DevOps for a person; GitHub comes first.

## Consequences

- (Before the 2026-12-09 amendment) Phase 2 needs no agent host: Judge is a model call from the server. The host, the sandbox job and
  the conformance suite move to Phase 3 with Propose.
- Footing's agent host now stores engineers' Copilot tokens: more security surface, same controls as
  the GitHub user tokens in [ADR-0013](0013-change-request-identity-user-and-service.md).
- Engineers' Copilot seats pay for Propose. Footing's budget covers Judge only, plus service-owned
  runs if licensing forces `agent.propose.owner: service`.
- After a move, the agent has a shell, egress is `open` or `deny`, and a person's sandbox can push to
  non-default branches until Sand S7. The safeguards are then the read-only Git credential for the
  clone and Footing's own patch validation. Footing doesn't rely on the host for either.
- The platform's open items gate the move: S1, S2, S6, S7 (Sand), A1–A4 (Agent Plane), R-2 (Judge).
  Footing owes the platform its contract, the conformance suite, volume estimates and feedback on
  their ADR 0013 ([open questions](../open-questions.md), [roadmap](../roadmap.md)).

## Alternatives considered

- **Drop `identity` from the contract; agents always own runs:** simpler, but the POC's Propose is the
  engineer's work, paid for by the engineer's seat, and it maps to Sand's person-owned path. The
  platform asked us to keep it.
- **Judge and Propose as Agent Plane agents now:** Agent Plane has no run API, no service-caller auth
  and no way to say "no shell, no web". Agent ownership fits later shared work, not the POC.
- **Call Sand directly as a service caller now:** preview, off by default, no clone at a SHA, no diff
  export, and a person's sandbox isn't read-only yet.
- **Keep Judge on the Agent Run API:** one path, but a container start per graded file and minutes per
  call on the platform.
- **Pass a user assertion (Entra OBO) in the request:** no host on the platform accepts one; Sand
  takes the person's id from a trusted caller plus a prior grant.
