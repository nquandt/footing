# ADR-0017: A pi-based agent host implements the Agent Run API for the POC

- Status: Superseded (2026-12-11) by [ADR-0018's 2026-12-11 amendment](0018-run-definition-and-owner-judge-direct-call.md#amendment-2026-12-11-an-engineers-draft-is-the-engineers-work): drafts run on Agent Plane on behalf of the engineer; no pi host
- Date: 2026-12-08 (revised 2026-12-08 by [ADR-0018](0018-run-definition-and-owner-judge-direct-call.md): provider by owner, Git policy per definition, on-behalf-of via host-held Copilot logins, Judge not served; 2026-12-09: Judge is an Agent Plane run, see ADR-0018's amendment)

## Context

[ADR-0007](0007-agent-work-through-async-agent-run-api.md) puts all agent work behind an async Agent
Run API so Footing can move to Sand / Agent Plane later. Until then we need our own implementation that
is small, honest about its limits, and easy to delete.

The requester chose **pi** (`@earendil-works/pi-coding-agent`) as the harness, with **GitHub Copilot** or
**Microsoft Foundry** for inference. pi embeds in Bun through `createAgentSession()` and supports skills,
custom tools, in-memory sessions and both providers (`github-copilot` with `COPILOT_GITHUB_TOKEN`;
`azure` with `AZURE_OPENAI_API_KEY` + `AZURE_OPENAI_BASE_URL`, which serves Foundry models).

Sand will eventually handle agents' authentication and permissions to GitHub and Azure DevOps. For
the POC host a PAT per platform is enough.

## Decision

- **Three pieces:**
  - `apps/agent-host`: Bun + Hono. Serves the Agent Run API, keeps run state, dispatches runs, serves
    artifacts. Knows nothing about Footing.
  - `apps/agent-sandbox`: a Container Apps Job, **one execution per run** (the sandbox). Prepares the
    workspace, runs the agent, uploads artifacts, reports the result, and exits.
  - `packages/agent-worker`: the pi execution core (prepared workspace + run spec → result), used by
    the sandbox and by the CLI's local `footing skill run`.
- **Agent definitions are data** (`agents/*.yaml`): harness (`pi`), default provider/model, tool
  policy, limits and a system preamble. POC definitions: `repo-reader` (read-only file tools) and
  `repo-author` (read/write/edit limited to the workspace). No shell, no web fetch. Each definition
  also has a **Git policy** (`git: { access: read, allow: [<target globs>] }`), read-only for every
  owner ([ADR-0018](0018-run-definition-and-owner-judge-direct-call.md)).
- **Structured output:** the worker registers a `submit_output` tool whose parameters are the run's
  `output.schema`. The run succeeds only when the agent calls it with valid data.
- **Connections and credentials (POC):** the host resolves each requested connection to a **PAT**
  from Key Vault, one per platform host (`github.com`, `dev.azure.com/<org>`). The sandbox uses it
  only in bootstrap (clone over HTTPS with a credential helper) and then removes it from the
  environment before the agent starts. The host refuses connections outside a configured allowlist
  of orgs, and refuses `write` access entirely in the POC.
- **Providers by owner** ([ADR-0018](0018-run-definition-and-owner-judge-direct-call.md)): a
  `service` run uses Foundry (`azure`), key in Key Vault, injected into the sandbox job. An
  `on-behalf-of` run uses the subject's **GitHub Copilot** login (`github-copilot`), which the host
  holds. Host config: `providers: { service: [azure], onBehalfOf: [github-copilot] }`.
- **State:** SQLite behind a `RunStore` port, the same single-writer + Litestream pattern as the server
  ([ADR-0003](0003-sqlite-single-writer-with-litestream.md)), its own database file and Blob prefix.
  Artifacts in Blob (`agent-artifacts`), content-addressed.
- **Sandbox driver port:** `local-process` (dev: the worker in a subprocess and a temp dir) and
  `aca-job-queue` (Azure: Storage queue `agent-runs` → KEDA → sandbox job).
- **Ingress:** internal only (reachable inside the Container Apps environment). Auth: API key from Key
  Vault for the POC. The client adapter also supports Entra tokens, which Agent Plane is expected to use.
- **`identity: on-behalf-of` is supported** ([ADR-0018](0018-run-definition-and-owner-judge-direct-call.md)):
  the subject must have a Copilot login linked through the host's device flow (`/v1/logins`,
  host-specific, not in the contract), else `403 login_required`. Tokens are envelope-encrypted in the
  host database and deleted after 90 days unused. The owner picks the model login only; the clone
  still uses the read-only PAT.
- **Serves Propose only.** Judge is a direct model call from the server (`ModelCallClient`) and never
  reaches the host, so the host arrives in Phase 3.

Details: [agent-host spec](../specs/agent-host.md).

## Consequences

- A PAT is broad and tied to a person or service account. Accepted for the POC: read-only scope,
  org allowlist, Key Vault, rotation every 90 days, and it never reaches the agent's tools. Replaced by
  Sand-managed access (and OBO) when Footing moves to Agent Plane.
- The host stores engineers' Copilot tokens: more security surface, with the same controls as the
  GitHub user tokens in [ADR-0013](0013-change-request-identity-user-and-service.md).
- Using an engineer's Copilot entitlement from a server needs the GitHub admin's sign-off
  ([open question 13](../open-questions.md)). Until then, or wherever it's refused, Footing sets
  `agent.propose.owner: service` and Propose runs on Foundry as Footing.
- A second small single-writer service to operate. Same Bicep modules and runbook as the server.
- When Agent Plane is adopted, `apps/agent-host`, `apps/agent-sandbox`, `agents/` and their infra are
  deleted; `packages/agent-worker` stays only if the CLI still needs it.

## Alternatives considered

- **Run the agent inside the host process:** no sandbox per run; one bad run affects all.
- **Tokens in the run request:** would make the contract diverge from Sand's model, where the
  platform owns credentials, and would spread secrets through Footing's own data.
- **Blob-only run state (no SQLite):** viable and stateless, but a second storage pattern; keep one.
