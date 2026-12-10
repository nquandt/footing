<!-- Received from the Sand / Agent Plane platform team on 2026-12-08. Kept as received; don't edit.
     Citations and relative links point into the platform team's repositories. -->

# Platform report for Footing (Sand / Agent Plane)

Answer to Footing's request of 2026-12. Status as of 2026-12-08. Versions: Sand 0.19.7 (`nquandt/sand@f7e10a0`),
Agent Plane 0.7.2 (`nquandt/agentplane@6b6de3e`), Switchboard 0.11.1 (`nquandt/switchboard@b716d69`). Citations are
`<repo>@<version> <path>`; `platform` is this repository.

We could not read Footing's repository when we wrote this, so section 5 maps the field list in the request, not the full
`docs/specs/agent-run-api.md`.

## Summary for Footing

- **Sand and Agent Plane are a proof of concept run by one owner in one tenant.** They are not a product that other
  teams can onboard to yet. The POC scales to zero, and downtime is acceptable by policy (platform
  `docs/releases.md`, "A breaking change"). Plan on your stand-in host for longer than "until it is available".
- **Agent Plane today is a chat API (Teams semantics), not a batch run API.** It has chats, threads, a long poll,
  `clientRequestId` and interrupt. It has no JSON Schema output, no artifacts, no diff export, no usage per run and no
  client-defined agents. A generic invoke API ("invoke agent + persona with input, actor, correlation ID → events,
  result, artifacts, log") is **Planned** as phase 4 (platform `docs/agent-plane.md` §10–11), with no date.
- **Your contract is close to what that phase 4 invoke API should be.** We would like to use it as input to that
  design (section 6).
- **Judge does not need a sandbox.** It needs no repo access and no tools, so a direct model call with structured
  output is cheaper and faster than any Sand session (startup can take minutes). Keep Judge off Sand/Agent Plane
  unless you need the platform's audit or funding.
- **Propose fits the platform's model:** a read-only agent identity, a Git proxy that refuses pushes, and a
  server-side PR. The pieces that are missing are clone at a SHA, input files, a diff artifact and structured output.

## Report

### 1. Overview

| Question | Answer | Status | Source |
| --- | --- | --- | --- |
| What each product does | **Sand** is compute: sandboxes, sessions, harnesses, inference (model logins kept outside the sandbox), and the Git, identity and gateway proxies. **Agent Plane** owns agents: definitions (a git registry), identity bindings, who may invoke an agent, channels and conversations. **Switchboard** is the MCP gateway: tool rules, upstream credentials, audit. | Shipped (POC) | platform `README.md`; platform `docs/adr/0007-agent-plane-owns-agents.md`; platform `docs/adr/0011-sand-is-for-sandboxes.md` |
| Can a client use Sand directly? | Yes, as a "service caller": an app-only token with app role `Sand.Service` plus `x-sand-on-behalf-of: <person>`, or a delegated (OBO) token. The work is then owned by **a person**, who must grant the service (`sand services grant`, 90-day expiry), and it uses that person's model logins. A service cannot set an agent identity, `env` or `egress`. This is how Orchestra calls Sand. It is **preview** and off by default. | Shipped (preview) | sand@0.19.7 `docs/service-callers.md` |
| Does every Agent Plane run happen in a Sand sandbox? | Yes. Agent Plane creates agent-owned Sand sessions (owner `agent:<identity>`) with the app role `Sand.AgentHost`. Only Agent Plane may create agent-owned sessions (ADR 0007). | Shipped | sand@0.19.7 `docs/agent-host.md` §11, §13 |
| Maturity and users | An owner POC, deployed in Central US (`rg-sand`, `rg-agentplane`, `rg-switchboard`). Clients today: Orchestra (on Sand) and Agent Plane's own web UI. Admission of coworkers is gated on licensing and policy; the POC "is not a production deployment". | POC | sand@0.19.7 `docs/poc-rollout.md`; platform `docs/releases.md` |
| When other teams can onboard | No date, gating or quotas are defined. | Unknown | — |
| Owner, support, onboarding | One owner (the `nquandt` GitHub account). Work items are in Azure Boards, project Platform. Request access by contacting the owner; there is no formal channel. Adding an agent is a pull request to the registry repository `nquandt/agents` plus manual Entra and Sand steps (platform `docs/agent-onboarding.md`). | Shipped (manual) | platform `README.md`; platform `docs/agent-onboarding.md` |

**Architecture.**

```text
Client (web UI, Teams later, Orchestra later, your service later)
  │  Entra token, scope AgentPlane.Use
Agent Plane (Container Apps, 0–1 replica, SQLite on Azure Files; registry from git)
  │  managed identity, app role Sand.AgentHost; x-sand-owner: agent:<id>, x-sand-actor: <person>
Sand control plane (Container Apps): sessions, transcripts, model gateway (keys sealed here),
  │                                   Git proxy, identity token endpoint, relay to MCP gateways
  ├── sandbox: Azure Container Apps Sandboxes (microVM); egress proxy adds the sandbox token outside the VM
  └── relay ──► Switchboard (MCP gateway): rules, upstream credentials (GitHub App, ADO MI), audit
```

### 2. Agent Plane API

| Topic | Answer | Status | Source |
| --- | --- | --- | --- |
| Endpoints | `GET /v1/version`, `/v1/me`, `/v1/people`, `/v1/agents`, `/v1/directory`, `/v1/agents/{id}`; `GET/POST /v1/chats`, chat members; `GET /v1/rooms`, `GET/POST /v1/rooms/{team}/threads`; `GET /v1/conversations/{id}`, `GET/POST .../messages` (long poll `?after=&wait=` up to 25 s), `POST .../interrupt`. No `/v1/runs`. | Shipped | agentplane@0.7.2 `docs/api.md` |
| Versioning | `GET /v1/version` gives `api`, the contract version; a breaking change increments it. Products may break each other's APIs in the POC with notice (release notes plus a PR in each consumer). No deprecation window for outside clients. No OpenAPI file. | Shipped (POC rules) | agentplane@0.7.2 `docs/api.md`; platform `docs/releases.md` |
| Caller auth | Entra access token, audience the Agent Plane API app, delegated scope `AgentPlane.Use`; app role `AgentPlane.Auditor`. **Only people (delegated tokens)** are designed for. No app role for a service caller such as a managed identity yet. | Shipped for people; Gap for services | agentplane@0.7.2 `README.md`, `src/auth.ts` |
| Reachability | Public Container Apps ingress (Central US). No private endpoint or VNet integration. | Shipped (public only) | platform `docs/releases.md` |
| Agent definitions | Defined by the platform, as YAML in the registry repo `nquandt/agents`, changed by PR and checked by `agentplane check`. Fields: id, team, sponsors, maintainers, invoke list, visibility, environments (Entra agent ID, Sand identity, GitHub App, pools), personas (instructions file, Switchboard profile), grants (`upstream` + `maxTier`), A2A edges. A team can have a `repo-reader` agent added by PR. **A definition does not choose the harness, model, tools (shell, web) or limits.** One deployment setting picks the harness for all agents (`AGENTPLANE_SAND_HARNESS`, default `omp`), and the model is Sand's default unless `AGENTPLANE_SAND_MODEL` is set. "No shell, no web" is not expressible. | Shipped (partial) | agentplane@0.7.2 `src/registry/schema.ts`, `README.md` |
| Prompt and skills | System prompt = a header + the persona file, at most 32 KiB. No Agent Skills support in Agent Plane (inline or registry). Sand installs its own skills (for example `sand-handoff`) in the image. Switchboard has a skills-gateway idea under research. | Gap; skills Unknown | agentplane@0.7.2 `src/registry/instructions.ts`; platform `docs/switchboard-gaps.md` |
| Workspace | Agent Plane sends no repositories. Sand's `POST /v1/sessions` has `repos: [{repo, baseBranch?}]` (at most 5, GitHub only), cloned with a plain `git clone` of the default branch. **No clone at a SHA, no depth, no extra input files, no writable-path limits.** Services have no file access. | Gap | sand@0.19.7 `src/contract/session.ts`, `src/control/service.ts` (`CLONE_SCRIPT`), `docs/service-callers.md` |
| Structured output | None. The result is the agent's chat messages (Markdown). | Gap | agentplane@0.7.2 `docs/api.md` |
| Artifacts | None in Agent Plane. Sand has `sand result` (final text, usage, uncommitted files) for people, and workspace checkpoints; no diff export API. For agent-owned sessions, `sand pull`, exec and file access are refused for everyone. | Gap | sand@0.19.7 `docs/turns.md`, `docs/agent-host.md` |
| Lifecycle | Conversation `status` `idle`/`working`/`failed`; turn phase `idle`/`starting`/`working`/`failed`/`stopped`. Long poll instead of `Retry-After`. `clientRequestId` makes every create and message idempotent. `POST .../interrupt` cancels the turn. No server timeout or max turns (Sand's `--max-time` is client side; a lost bridge interrupts after 5 min). No webhooks; Sand has an event feed `GET /v1/events` (status only, 7 days) for its own services. | Shipped (chat shape) | agentplane@0.7.2 `docs/api.md`; sand@0.19.7 `docs/control-plane.md`, `docs/turns.md` |
| Errors | `{ "error": { "code", "message" } }`, not problem+json. Codes: `not_found` (also for a refused read), `member_cannot_invoke`, `not_member`, `not_allowed`, `wrong_room`, `conflict`, `not_working`, `not_started`, `502 sand`. Retryability is not documented; a `clientRequestId` retry is always safe. | Shipped | agentplane@0.7.2 `docs/api.md` |
| Usage and cost | Not reported per run by Agent Plane. Sand keeps per-request usage records and `sand usage` for people. No cost-center attribution. Agent sessions pay through a provider login that an admin makes for the agent (`sand admin agent-login <identity> github-copilot`), ideally a service account. | Gap | sand@0.19.7 `docs/agent-host.md` §12, `docs/control-plane.md` |
| Metadata | Sand sessions take opaque `labels`; Agent Plane may set only `agentplane.*`. No caller metadata echo in Agent Plane. Correlation IDs across products are a known need (ADR 0007, "Harder"). | Gap | sand@0.19.7 `docs/agent-host.md` §12 |
| Models | Providers `github-copilot` and `anthropic` (`SAND_PROVIDERS`). Microsoft Foundry is not a provider yet; an agent identity paying with an Entra token on a Foundry/Azure OpenAI resource is the preferred design but **Planned**, not built. Copilot is per seat, which is why agents use an admin-made login today. | Shipped (2 providers); Foundry Planned | sand@0.19.7 `docs/configuration.md`, `docs/agent-host.md` §7 |
| MCP servers | Agent Plane gives a session the gateway tools of the agent's grants (`<upstream>__*` on one gateway). Sand's `POST /v1/sessions` also takes `mcp.servers` (URL entries, no secrets) and `tools` patterns that filter the list; Switchboard's rules decide each call. Not exposed in Agent Plane's API to a caller. | Shipped (platform-chosen) | sand@0.19.7 `docs/mcp.md`; switchboard@0.11.1 `docs/rules.md` |
| Limits | Sandbox default 2 vCPU / 4 GiB / 20 GiB. Prompt ≤ 200,000 characters, instructions ≤ 32 KiB, ≤ 5 repos. Agent Plane: one replica (SQLite). No concurrency quota is enforced; the operating rule is one sandbox per person. No SLA; the POC scales to zero (cold start of Switchboard ≈ 26 s; a new sandbox can take minutes). | Shipped (POC) | sand@0.19.7 `docs/poc-rollout.md`, `src/contract/session.ts`; agentplane@0.7.2 `README.md` |
| Observability | A reader of a conversation sees the agent's messages and an `activity` list (tool calls with input/output cut to 2 KiB). Transcripts live in Sand. Retention is not decided (open decision AP-7). | Shipped (read); retention Unknown | agentplane@0.7.2 `docs/api.md`; platform `docs/agent-plane.md` §12 |
| Dev and test | Agent Plane runs locally with dev sign-in and an in-memory fake Sand (`AGENTPLANE_DEV_AUTH=1 AGENTPLANE_FAKE_SAND=1`). Sand has a `fake` backend for tests. No shared non-prod environment for outside teams. | Shipped (local only) | agentplane@0.7.2 `README.md` |

### 3. Sand sandboxes and access

| Topic | Answer | Status | Source |
| --- | --- | --- | --- |
| Runtime | Cloud: Azure Container Apps Sandboxes, a microVM per sandbox. Local: Docker with a separate egress-proxy container. Default 2 vCPU / 4 GiB / 20 GiB; callers can set `limits`. `/state` survives stop and move; idle sandboxes suspend after 15 min; compute retires after 48 h idle and restores from a checkpoint. Startup is not measured (target 15 s warm; "some minutes" for a new one). | Shipped | sand@0.19.7 `docs/architecture.md`, `docs/poc-rollout.md`, `docs/session-state.md` |
| Image customization | The base image has Bun 1.3, Azure CLI, Python 3, mise, git. Agents can install toolchains with mise at run time. Services may use only images in `SAND_SERVICE_IMAGES` (default: the base image only), so a custom image needs the operator. | Shipped | sand@0.19.7 `images/base/Dockerfile`, `docs/service-callers.md` |
| Git authentication | No Git token in the sandbox: Git goes through Sand's Git proxy (smart HTTP only). A person's session uses the person's GitHub App user token (`sand login github`). An agent's session uses a GitHub App installation token, scoped by the identity's Git policy to listed repos and `contents: read` or `write`. | Shipped (person); preview, not tested against real GitHub (agent) | sand@0.19.7 `docs/git.md` |
| Branch and workflow rules | The proxy refuses pushes to `main`, `master` and the default branch. Workflow files fail when the App has "Workflows: no access" (the documented setup). | Shipped | sand@0.19.7 `docs/git.md` |
| Read-only guarantee | For an agent identity, policy `access: "read"` makes the proxy refuse every push (403) before GitHub sees it, and a read-only App is the outer limit. **This is the safe path for Propose.** For person or service sessions, a per-sandbox repo list and read-only flag are only planned (GIT-3, GIT-5). | Shipped (agent, preview); Planned (person) | sand@0.19.7 `docs/git.md` |
| Azure DevOps | Person: `sand login azure-devops` with Entra OBO (device code as fallback), no PAT. Agent: a managed identity of the control plane, because ADO does not accept Entra agent IDs. Neither is verified against real ADO; clone at create is GitHub only. | Preview / In progress | sand@0.19.7 `docs/azure-devops-design.md` |
| Identity model | Person-owned work (service caller with `x-sand-on-behalf-of`, the person's grants and logins) or agent-owned work (Agent Plane, `agent:<identity>`, the agent's App and identity). No mixing (platform ADR 0006). OBO for ADO is preview; there is no OBO for GitHub (GitHub uses the App's user token from a device flow). A client like Footing cannot pass a user assertion to Agent Plane. | Shipped (both modes, preview) | platform `docs/adr/0006-...md`; sand@0.19.7 `docs/service-callers.md` |
| Connection rules | A run does not declare what it reaches. The operator sets Git and Azure policy per identity in `SAND_IDENTITIES` (a deploy); the GitHub org admin sets the App installation. Services and agent hosts cannot set `egress`. | Shipped (operator-defined) | sand@0.19.7 `docs/git.md`, `docs/service-callers.md` |
| Secrets | Cloud sandboxes hold only a placeholder; the egress proxy adds the sandbox token outside the VM. Model keys stay sealed in the control plane, and its model gateway adds them. The agent can *use* the access it has. Exception: MCP `secretEnv`/`secretHeaders` do put secrets in the sandbox. | Shipped | sand@0.19.7 `docs/agent-identity.md`, `docs/control-plane.md`, `docs/mcp.md` |
| Network egress | Azure: `open` (default) or `deny`; **allow-lists are refused on Azure**. Docker: allow-lists too. Package registries and public endpoints are reachable when open; private and corporate networks are deferred. The platform installs its proxy CA; custom corporate CAs are not handled. | Shipped (open/deny) | sand@0.19.7 `src/backends/azure.ts`, `docs/poc-rollout.md` |
| MCP gateway | Switchboard: GitHub (person OAuth or the agents' GitHub App), Azure DevOps (MCP sidecar), and others by preset. Agents may post review comments but not approve. A client can add its own MCP server as a Switchboard upstream (operator) or as a URL entry on a Sand session. | Shipped | switchboard@0.11.1 `docs/design.md`; platform `docs/adr/0004-...md` |
| Handoff | `sand pull` (writes `refs/sand/<name>/<branch>` locally) and the `sand-handoff` skill, for person-owned sandboxes; the web chat and `sand agent` TUI share one session. **Agent-owned sessions refuse `sand pull`, exec, file and attach for everyone.** An engineer can run Footing skills by hand in their own sandbox. | Shipped (person); Gap (agent) | sand@0.19.7 `docs/agents.md`, `docs/agent-host.md` |
| Audit | Git pushes and refusals, identity tokens, Azure writes, relay calls, service refusals, terminal opens, usage records; Switchboard `tool.call` records (90 days). No egress log and no command that reads Sand's audit. | Shipped (partial) | sand@0.19.7 `docs/git.md`, `docs/service-callers.md`; switchboard@0.11.1 |

### 4. Security, data handling and compliance

| Topic | Answer | Status |
| --- | --- | --- |
| Storage | Transcripts and audit: SQLite with Litestream to private Blob, or Postgres. Workspace checkpoints: private Blob, the last 20 per session. Agent Plane: SQLite on Azure Files (it keeps people's thread messages; other text stays in Sand). Region: Central US. Logs: Log Analytics, 30 days. | Shipped |
| Retention | Sand's event feed: 7 days. Transcript retention and purge: not decided (Sand next-version topics; Agent Plane AP-7). | Unknown |
| Data classification | Not defined. | Unknown |
| Reviews before production | Not defined; the POC is not production. | Unknown |

### 5. Mapping to Footing's Agent Run API

| Footing field / behavior | Our equivalent | Status | Notes |
| --- | --- | --- | --- |
| `GET /v1/agents` | Agent Plane `GET /v1/agents` (the agents the caller may invoke) | Shipped | Delegated tokens only. |
| `POST /v1/runs` + `Idempotency-Key` | `POST /v1/chats` + `clientRequestId` in the body | Partial | Chat, not a run; idempotency is in the body, not a header. |
| `agent`, `prompt` | `agentId`, `content` (+ optional `persona`) | Shipped | |
| `skills[]` inline / registry | — | Gap | Only the persona's instructions (≤ 32 KiB). |
| `workspace.repositories[]` (clone at `ref`, `depth`) | Sand `repos[]` (default branch, full clone); not in Agent Plane | Gap | No SHA, no depth. |
| `workspace.files[]` | — | Gap | Could be carried in the prompt for small files. |
| `workspace.writablePaths[]` enforcement | — | Gap | |
| `connections[]` (`git`, `access: read/write`) | The agent identity's Git policy (`access: read`), set by the operator | Partial | Per agent, not per run. Enforced by the Git proxy. |
| `mcpServers[]` | The agent's grants → gateway tools; Sand `mcp.servers` | Partial | Platform-chosen, not per run in Agent Plane. |
| `identity.mode` `service` / `on-behalf-of` | Agent Plane = agent identity (service); Sand service caller = on behalf of a person | Partial | Two different APIs; no OBO through Agent Plane. |
| `output.schema` (JSON Schema) | — | Gap | |
| `output.artifacts[]` `git-diff` / `file` | — | Gap | |
| `model` hint, `limits` | Deployment-wide `AGENTPLANE_SAND_MODEL`; Sand `limits` (CPU, memory, disk) | Gap / Partial | No per-run model, timeout or max turns. |
| `metadata` echo | Sand `labels` (Agent Plane uses `agentplane.*` only) | Gap | |
| Status values, `Retry-After`, cancel | Conversation/turn status, long poll `wait` ≤ 25 s, `POST .../interrupt` | Partial | Long poll instead of `Retry-After`. |
| Error codes (problem+json) | `{ error: { code, message } }` | Partial | Not problem+json; retryability undocumented. |
| `result.usage` (tokens, cost) | — (Sand keeps usage records internally) | Gap | |
| Retention ≥ 7 days | Not decided (AP-7) | Unknown | |

**Conformance suite:** yes, we are willing to run it once there is a non-prod environment for outside clients. Today
there is none, and most checks would fail on the gaps above.

### 6. Advice

- **Keep your stand-in host, and keep the contract generic.** It is the right call. The POC has no date for outside
  clients, and the run shape you need is Agent Plane phase 4, which is not started.
- **Take Judge out of the sandbox path.** A grading call with a rubric, facts and a file, no tools and a JSON Schema
  is a single model request with structured output. A sandbox per repo adds minutes of startup and cost for nothing.
- **Read-only + server-opened PRs is the right model,** and matches the platform: an agent identity with
  `access: "read"` cannot push, and your server decides about the PR. Keep the diff check on your side whatever the
  host promises.
- **Think about who pays for and sees on-behalf-of runs.** In this platform, work for a person uses that person's
  grants and model logins and stays private to them; shared work is an agent's (platform ADR 0006). Opening the PR
  "as the requesting engineer" fits the person model; running the agent itself as the engineer means their model
  seat pays.
- **Contract details to consider:** accept both a long poll (`wait`) and `Retry-After`; put the idempotency key where
  your callers expect it (we use a body field). Carry a correlation ID end to end; this is a known gap across our
  products.
- **Sharp edges other consumers hit:** cold starts (scale to zero: ≈ 26 s for Switchboard, longer for a new sandbox);
  one replica of Agent Plane; prompts queue in order with no server deadline; transcript retention not decided.
- **What we would like from Footing:** the full `agent-run-api.md` and your conformance suite, as an input to Agent
  Plane's invoke API (phase 4); your volume estimates (runs per day, repos, sizes); and a pilot on Propose once
  clone-at-SHA and a diff artifact exist.
