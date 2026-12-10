# Glossary

| Term | Meaning |
| --- | --- |
| **Agent definition** | The host's named agent (e.g. `repo-reader`, `repo-author`): harness, tools, limits, default model and a read-only Git policy (`git: { access: read, allow: […] }`). |
| **Agent host** | Footing's POC implementation of the Agent Run API for Propose (pi in per-run sandboxes; holds engineers' linked Copilot logins). Replaced by Sand / Agent Plane run hosts later. |
| **Agent run** | One unit of agent work that needs a workspace or tools (Propose): submitted to the Agent Run API with an agent task, an agent definition and an owner, polled until done, returns structured output and artifacts. |
| **Agent Run API** | The generic async request-reply contract Footing uses for agent runs (`POST /v1/runs`, poll `GET /v1/runs/{id}`). Judge and Propose both use it (Agent Plane hosts it). |
| **Agent task** | Footing's definition of a piece of agent work (`footing-judge`, `footing-proposer`), versioned by its skill (`footing-proposer@<skill version>`): skill, prompt template, inputs, output schema, workspace rule, artifacts. |
| **Analyzer** | Platform-agnostic code that derives facts from a repo's files (tech tags, CODEOWNERS entries, pinning style). |
| **Archetype** | Kind of repo (service, library, monorepo, IaC, docs, …). Drives applicability and thresholds. |
| **Assessment** | Result of evaluating one rule pack version over one snapshot: check results + levels. *Canonical* uses defaults; *policy* uses a team's tuned settings. |
| **Assignee** | The person who owns an improvement (a suggestion) while it's in progress, usually the engineer who opened its PR. |
| **Canonical key** | Human-readable unique repo id: `<connectionKind>:<host>/<path>`. |
| **Capability** | Something a connector can do (`content.read`, `changes.write`, …). Missing capabilities make dependent checks `not_applicable`. |
| **Change request** | A pull request opened by Footing, in *user mode* (as the engineer who asked) or *service mode* (as Footing, for automation). |
| **Check** | One rule in a rule pack, with a type, parameters, optional level and topic. |
| **Check type** | Code that evaluates a kind of check (`file-exists`, `fact`, `agent-judgment`, …). |
| **Connection** | A configured instance of a connector: one GitHub org, one ADO organization, one deploy source. |
| **Connector** | Adapter for an external platform implementing the connector SPI. |
| **Contributor identity** | The platform app / principal allowed to open PRs; installed only on opted-in repos. Acts as the engineer (user mode) or as itself (service mode). |
| **Deployment / observation** | A real deploy (deduplicated) / one received report of it, from push or pull. |
| **Fact** | A typed, timestamped observation about a repo, with its source. Checks read facts only. |
| **Judgment** | A rubric-based grading of files, with per-criterion scores and evidence, from an Agent Plane run of the agent `footing`, persona `reader` (`footing-judge`). |
| **Lens** | A front-end module (inventory, health, improve, migration, admin) over the shared API. |
| **Level** | Maturity step in a levelled category (agent readiness 1–4). Reached when all required checks up to it pass. |
| **Model call** | Retired (2026-12-09): Footing makes no direct model call; Judge is an agent run. |
| **Owner** | Whose work an agent run is: a person (`on-behalf-of`) or Footing / an agent (`service`). Decides the model login, who pays and who sees the run; never the clone's Git access. The contract's `identity` field. |
| **Ownership claim** | One source's assertion of who owns a repo, with confidence `declared`, `mapped` or `inferred`. |
| **Policy** | Org/team/repo settings: opt-ins, hidden checks, tuned thresholds, notifications. Never changes the canonical score. |
| **Proposal** | A drafted patch for one or more suggestions, reviewed and edited before apply. |
| **Reader identity** | Read-only platform identity used for discovery and collection. |
| **Rubric** | Weighted criteria for a judgment, versioned with calibration examples. |
| **Rule pack** | Versioned bundle of levels, checks, topics and rubrics. Data, not code. |
| **Runner** | Stateless job executor (collect, deterministic assess) running as a Container Apps Job. No LLM. |
| **Sandbox** | The isolated environment one agent run executes in (a Container Apps Job execution in the POC host). |
| **Skill** | Agent instructions in Agent Skills format (`SKILL.md`), shared by the platform and local harnesses. |
| **Snapshot** | Immutable set of facts about a repo at a point in time. |
| **Suggestion** | An opportunity for a repo, one per topic, with a lifecycle (open, snoozed, won't adopt, proposed, PR open, done, declined, resolved). |
| **Topic** | Teaching content for a practice: what, why, risk of adopting, risk of not adopting, blast radius, links, skill. `local` or `reference`. |
