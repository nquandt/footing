# ADR-0020: Built-in capabilities, shipped packs, plugins, and company and team strategies

- Status: Proposed
- Date: 2026-12-08
- Deciders: Footing maintainers

## Context

[Factory's Agent Readiness model](../research/2026-12-08-agent-readiness-analysis.md) has 81 criteria
in nine pillars and five levels. A language model judges each criterion, and the set is fixed for every
customer. Footing needs to decide three things:

- which of these signals to build in;
- which to leave to optional packs or plugins;
- how a company, and the teams in it, choose their own, without breaking the comparable canonical score
  (ADR-0015).

## Decision

1. **Capabilities, not criteria, are built in.** The engine ships:
   - units (applications in a repo) with `scope: repo | unit` and `n/m` results;
   - a `config-query` check type;
   - data-driven signature lists for tool families;
   - a dependency inventory with a `deps-includes` check type;
   - CI definitions as facts with a `ci-uses` check type;
   - platform security and CI facts that report `unknown` when the reader lacks rights;
   - git-history facts;
   - a per-level gate rule (`all` or `{ ratio }`).
   
   Agent judgment stays for the few questions that need reading.
2. **`footing-core` stays small and agent-specific.**
   - Level 1: context.
   - Level 2: style and standards are enforced when the code builds.
   - Level 3: architecture and patterns are written down in the repo.
   - Level 4: environments are abstracted and automated checks replace manual gates.
   - A health category, including a standard requirement format.
   
   Levels 2–4 follow the platform team's delivery ladder (see the analysis doc). Breadth beyond it goes to
   optional packs.
3. **Breadth ships as optional first-party packs**, off by default: observability, security, delivery,
   code quality, dev environment, task discovery, agent adoption signals.
4. **Plugins add fact sources only.** Vendor tools, issue trackers and deploy platforms come in through
   the connector and analyzer SPI (ADR-0004). Running repo code to verify it (tests run, devcontainer
   builds) is an agent run on the agent plane, stored as facts.
5. **A company strategy file is the canonical choice.** It is config as code in one repo and says:
   - which packs score every repo;
   - the gate rules;
   - parameters per archetype.
   
   Company packs may define levels.
6. **Team strategy changes the team's view, not the canonical score.** A team may:
   - set a goal level;
   - add packs for its own view;
   - add health-only checks;
   - mark "won't adopt" with a reason;
   - tune thresholds (ADR-0015's second evaluation).
   
   Changes are PRs to the strategy repo; the UI opens them.

## Consequences

- Most new signals are YAML, not code. A company can match a Factory-like breadth without forking
  Footing.
- Results stay deterministic and cheap where they can be. A model is used where reading is required, and
  it is calibrated and cached.
- Monorepo support (units) becomes a Phase 2 prerequisite for any per-application check.
- `teams[].targetLevel` in today's config becomes part of the team strategy. A migration is needed when
  the strategy file lands.
- More moving parts: pack versions per company, a strategy repo, plugin trust. Plugins run in the
  collect runner and need the same review as connectors.

## Alternatives considered

- **Ship all 81 criteria as footing-core.** It would be noisy for most companies, and about a quarter
  doesn't apply to a given repo. It also mixes engineering maturity into the agent-readiness level.
- **Judge every criterion with a model, as Factory does.** It is simple to author but costs more,
  varies between runs, and lets the model decide applicability.
- **Let teams change canonical levels.** Company numbers stop being comparable (ADR-0015).
- **Custom criteria that never count (Factory's choice).** It is safe, but a company can't encode its own
  standard as levels.
