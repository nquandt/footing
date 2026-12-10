# ADR-0007: Agent work goes through an async Agent Run API

- Status: Proposed
- Date: 2026-12-08 (revised 2026-12-08 by [ADR-0018](0018-run-definition-and-owner-judge-direct-call.md): Judge is a direct model call; `identity` is the owner; no `agent-plane` adapter; amended 2026-12-09: Judge is an agent run again, see ADR-0018's amendment)

## Context

Two workloads need an LLM agent:

1. **Judgment:** grade an AGENTS.md (later ARCHITECTURE.md, skills, …) against a rubric and the repo's
   detected facts. Structured, comparable output.
2. **Proposal:** draft a change (AGENTS.md, CODEOWNERS) in a checkout of the repo using a shared skill,
   returning a patch and an explanation.

The company is building an agent platform: **Sand** (sandboxes, with authentication and permissions for
agents to GitHub, Azure DevOps and other systems) and **Agent Plane** (a REST API: post the name of an
agent, a prompt, connection rules / MCP servers and skills; a sandbox is started behind the scenes; the
caller polls until the run is done and then reads the result). Footing should use it once it's ready,
but must be buildable now without it.

## Decision

1. **Footing is only a client of an Agent Run API.** Agent work that needs a workspace or tools
   (Propose) is a *run*: `POST /v1/runs` → `202 Accepted` with a run id → `GET /v1/runs/{id}` until
   terminal → structured `output` plus named `artifacts` (e.g. a git diff). Asynchronous
   request-reply, polling only, no callbacks. Contract: [agent-run-api spec](../specs/agent-run-api.md).
   Judge is a direct structured model call shaped like a run request, not a run
   ([ADR-0018](0018-run-definition-and-owner-judge-direct-call.md)).
2. **The contract is generic.** A run names an *agent definition* (e.g. `repo-reader`, `repo-author`),
   a prompt, skills, workspace inputs, the *connections* it needs (repo + access level), optional MCP
   servers, an output JSON Schema and limits. Nothing in it is specific to Footing, so any platform
   that runs agents in sandboxes can serve it.
3. **Credentials belong to the agent platform, not the request.** A run declares *what* it needs to
   reach (`github.com/org/repo`, `read`); the platform decides *how* to authenticate. Footing never puts
   tokens in a run request. The `identity` field is the run's *owner*: `{ "mode": "service" }` or
   `{ "mode": "on-behalf-of", "subject": "<Entra object id>" }`. No user assertion: the caller names
   the person, who granted it beforehand; the owner decides the model login, never the clone's Git
   access ([ADR-0018](0018-run-definition-and-owner-judge-direct-call.md)).
4. **Footing ships its own small implementation** of the API for the POC (`apps/agent-host` +
   `apps/agent-sandbox`, built on pi; [ADR-0017](0017-pi-based-agent-host.md)). It serves Propose,
   `on-behalf-of` the engineer. It is a separate deployable with its own state, and Footing reaches it
   only over HTTP.
5. **Footing-side ports: `AgentRunClient`** (`submit`, `get`, `artifact`, `cancel`, `agents`) for runs
   and **`ModelCallClient`** (`call`) for Judge. Adapters: `agent-run-http` (our host; platform run
   hosts later), `agent-run-fake`, `model-call-foundry`, `model-call-fake`. There is no `agent-plane`
   mapping adapter: Agent Plane's run API will adopt this contract. The Footing-specific logic for
   judge and propose (prompts, output schemas, validation, caching) lives in `packages/agent-tasks`,
   above the ports ([agent-tasks spec](../specs/agent-tasks.md)).
6. **A conformance suite** (`packages/agent-run-contract/conformance`) runs the same scenarios
   against any base URL. It proves our host meets the contract now and goes to the platform team as
   input to their run API.
7. **Footing validates everything it gets back.** Output is parsed with zod; patches are checked
   against per-topic allowed paths and size limits before they're shown to anyone. Nothing depends on
   the agent platform enforcing those limits.

## Consequences

- Moving to Sand / Agent Plane = point `agent-run-http` at a platform run host (base URL + auth per
  owner), run the conformance suite, retire `apps/agent-host` and `apps/agent-sandbox`. No change to
  rules, assessment, the improve flow or the UI.
- Agent runs leave the Footing runner. The server submits runs and polls them
  ([ADR-0008](0008-stateless-runners-in-container-apps-jobs.md)).
- Engineers running skills locally (`footing skill run`, pi, Claude Code) don't go through the API;
  they use the same skills directly ([ADR-0016](0016-skills-and-content-by-reference.md)).
- Polling adds latency (seconds). Acceptable for Propose; the improve lens shows run progress.
- **Risk:** the platform's run API isn't there yet. Mitigated by sending our contract as its first
  draft; the move is tracked against the platform's open items (Sand S1, S2, S6, S7; Agent Plane
  A1–A4; R-2 for Judge) in [ADR-0018](0018-run-definition-and-owner-judge-direct-call.md) and
  [open questions](../open-questions.md).

## Alternatives considered

- **Embed pi in Footing's runner** (the first draft of this ADR): simplest now, but the move to
  Agent Plane would rewrite the agent path, and the runner would hold model keys and repo
  credentials next to Footing's own data.
- **Wait for Agent Plane:** blocks Phases 2–3 on another team's timeline.
- **Callbacks/webhooks instead of polling:** fewer requests, but needs an inbound endpoint and retry
  semantics on both sides; the target platform polls.
