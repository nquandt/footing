# Docs

- [Architecture overview](architecture/overview.md)
- [ADRs](adr/README.md)
- [Deploy the POC](deploy.md)
- [Roadmap](roadmap.md) · [Phase 2 and 3 build plan](plans/phase-2-3-build-plan.md)
- [Open questions](open-questions.md)
- [Glossary](glossary.md)
- [Guide: a rule pack for your team](guides/team-rule-packs.md)

## Specs

| Spec | Covers |
| --- | --- |
| [Domain model](specs/domain-model.md) | Entities, ids, state machines |
| [Connectors](specs/connectors.md) | Connector SPI, capabilities, connections, GitHub, Azure DevOps, migration detection |
| [Facts](specs/facts.md) | Fact shape, producers, catalog v1, heuristics |
| [Rule packs](specs/rule-packs.md) | Pack format, check types, topics, rubrics, calibration, levels, publishing |
| [Assessment](specs/assessment.md) | Jobs, collect/assess/judge pipeline, suggestions, rollups |
| [Ownership](specs/ownership.md) | Ownership sources, resolution, teams and people |
| [Deploy events](specs/deploy-events.md) | `footing.deployment.v1`, push endpoint, pull sources |
| [Agent Run API](specs/agent-run-api.md) | Generic async run contract (first draft of the platform's run API), owner (`identity`), errors, polling, conformance suite |
| [Agent tasks](specs/agent-tasks.md) | Footing side: the `AgentRunClient` port, judge runs, propose runs, validation, skills |
| [Agent host](specs/agent-host.md) | POC implementation for Propose: pi sandboxes, agent definitions, PAT connections, Copilot login linking |
| [Improve flow](specs/improve-flow.md) | Suggestion → proposal → review → PR |
| [Local runs](specs/local-runs.md) | `footing judge` and `footing propose` on a developer's computer: local Agent Run host, worktree runner, Copilot CLI |
| [API](specs/api.md) | REST endpoints by phase, internal runner API |
| [Web UI](specs/web-ui.md) | Lenses and screens |
| [Storage](specs/storage.md) | Store port, SQLite, retention, backup |
| [Security](specs/security.md) | Threats and controls |
| [Infrastructure](specs/infrastructure.md) | Bicep into an existing resource group, Container Apps |
| [Configuration](specs/configuration.md) | Deployment config, team policy, nudges |
| [Maintenance bot](specs/maintenance-bot.md) | Future: opt-in scheduled PRs |

## Research

- [Platform report](research/2026-12-08-platform-report.md): the Sand / Agent Plane team's report on their platform's state, as received.
- [Platform guidance](research/2026-12-08-platform-guidance.md): the Sand / Agent Plane team's guidance for Footing, as received.
- [UX review](research/2026-12-08-ux-review.md): the web app as engineers, leads, new users and admins see it; open decisions.
- [Agent readiness analysis](research/2026-12-08-agent-readiness-analysis.md): Factory's 81 criteria, what Footing builds in, what becomes packs and plugins, and company and team strategies.
- [Platform signals research](research/2026-12-08-platform-signals-research.md): branch rules, pipelines, approvals and work trackers across GitHub, Azure DevOps, Jira and others; normalized facts, judgment as facts, team declarations, first checks.
