# Repo Health Platform — Idea Brief

Dec 5, 2026 · @Nick

> Source document for Footing. Kept as written; decisions that refine it live in
> [`docs/adr`](../adr) and [`docs/specs`](../specs). Open questions are tracked in
> [`docs/open-questions.md`](../open-questions.md).

## The idea

Build an internal platform that shows every repo in the company, who owns it, and how agent-ready it is, then lets each team pick and apply improvements themselves, one reviewed pull request at a time. It is an internal take on Factory's agent readiness tool, built so the rules can change as practice changes.

**Framing: a repo health platform.** We recommend agents across the company, so agent readiness and repo health mostly overlap. A repo that is clearly owned, kept current, regularly deployed and well documented is one agents and people can both work in. The platform measures that health, starting with agent readiness, and gives engineers tools that make their work simpler and faster. It could later cover projects as well as repos.

The problem: we want every engineer working in repos with agents, but most people don't know where to start. Telling a team "add an AGENTS.md, here are some examples" doesn't move them. Opening PRs in every repo and asking for approval doesn't either. Teams need to see where they stand, understand why a change matters and what it risks, and have a low-effort way to make it.

Three jobs, one platform:

1. **See** — an inventory of all repos with owners, contacts, tech stack and status.
2. **Assess** — score each repo against a maturity model and roll it up to company and team views.
3. **Improve** — give engineers suggested changes with explanations and risk, which they review and apply as a PR.

## Principles

- **Visibility, not a leaderboard.** The goal is to understand where we are as a company, and spot teams who are further along so others can learn from them.
- **Inform, don't force.** Teams decide what to adopt, ideally with their architects or the CoP. The tool makes the case; it doesn't make the change on its own.
- **Be transparent about risk both ways.** Every suggestion states the risk of adopting it and the risk of not adopting it. Today most are near zero risk (an AGENTS.md is just a file); later ones won't be.
- **Teach along the way.** Each suggestion explains what the thing is and why it helps, so engineers learn rather than rubber-stamp.
- **Standards in process, not in technology.** Maturity means shared practices: clear boundaries, low coupling, less tech debt, room to change. It doesn't mean everyone uses the same stack.
- **Commonality is a side benefit.** Teams that follow the same suggestions end up more alike, which makes agents and people more effective across repos.
- **Built to evolve.** If a study says "drop AGENTS.md, do X instead", we update the rule set once, not 200 repos by hand. We won't chase every trend, but we can move when we choose to.
- **Reference over copy.** Where content is the same for everyone, share it from one place so we never ask 1,000 repos to make the same edit.
- **No noise.** Every PR, alert or nudge has to earn its place. Spam turns engineers away from the whole effort.
- **Opt-in and tunable.** Teams turn features on, turn them off, or tune them (cadence, which checks, how strict). If it doesn't make their lives easier, it shouldn't be on.

## Part 1: Repo inventory

A read-only catalog of every repo, refreshed on a schedule. Simple, but it is the base everything else stands on.

| Field | How we'd get it |
| --- | --- |
| Repo name, org, URL | GitHub and Azure DevOps APIs |
| Owner / contact | CODEOWNERS, then team mappings, then top recent contributors as a fallback |
| Top contributors | Commit history over the last 6–12 months |
| Activity | Last commit, open PRs, archived or not |
| Tech tags | Languages, frameworks, build tools, detected from files |
| Patterns | Monorepo, service, library, IaC, etc. |
| Maturity level | From Part 2 |
| Migration status | ADO → GitHub: not started, in progress, done |

Ownership is the hard part. Where a repo has no clear owner, flag it rather than guess; finding owners is itself a useful outcome. Many repos have no CODEOWNERS file today, so adding one is a suggestion in its own right (see Repo health checks).

The ADO-to-GitHub migration fits here naturally as another lens on the same data, either a view in this tool or its own front end on the shared backend.

## Part 2: Maturity assessment

An agent runs against each repo and checks it against a versioned set of rules. Some checks are simple file detection; others need judgment, like whether an AGENTS.md actually matches the repo it describes.

**Draft levels** (a starting point, expected to change):

| Level | What it looks like | Example checks |
| --- | --- | --- |
| 1 — Foundations | Agents have basic context | AGENTS.md exists; it is accurate for this repo's stack, build and test commands |
| 2 — Tooling | Agents can do more than read | Repo skills, MCP configs, ARCHITECTURE.md or similar |
| 3 — Structure | Code maps to intent | Hierarchical definitions; clear module boundaries; code traceable to specs or requirements |
| 4 — Process | The team's SDLC is agent-native | An agreed agentic SDLC; readiness for software-factory tools (e.g. Factory droids, Warp) |

Levels 3 and 4 are future work. The point of naming them now is that the system must handle them later without a rewrite.

**Outputs:**

- Company view: how many repos at each level, percentages, trend over time.
- Team view: where each team's repos sit, and which teams are ahead and could share what worked.
- Repo view: each check, pass or fail, with the reason and the suggested fix.

## Repo health checks

Alongside the agent readiness levels, the platform tracks a few general health signals. Each one can lead to a suggestion, just like a missing AGENTS.md.

| Signal | What we measure | Why it matters | Suggestion it leads to |
| --- | --- | --- | --- |
| CODEOWNERS | File exists; owners still match who actually commits (freshness from recent commit history) | Clear owners for reviews, routing, and agents that need a contact | Add or refresh CODEOWNERS |
| Last changed | Date of the last commit to the default branch | A long-quiet repo may be dead | Confirm it's still needed, or archive it |
| Last deployed | Date of the last production deploy | Undeployed code never picks up security patches, even if the business logic is fine | Redeploy on a regular cadence |
| Dependency drift | Floating vs exact pins; Dependabot or Renovate set up; open update PRs and how old they are | Decides how patches reach production | Depends on the pinning style (below) |

**Last changed and last deployed are different signals.** A repo can be stable (no code changes) and still need regular deploys to stay patched.

**How patches reach production depends on pinning:**

- **Floating versions** (e.g. a Docker base image on the latest minor, or npm, Bun or NuGet ranges): every rebuild pulls in the latest patches. That's good for security, but only if the repo is actually rebuilt and redeployed. A periodic redeploy of unchanged code is worth doing.
- **Exact pins:** nothing changes until someone bumps the version. That needs Dependabot or similar to propose the update, the team to own and merge it, and then a deploy.
- **Batched releases** (e.g. a CAB that ships changes every two weeks): merged fixes can wait a long time before they're live. Tracking time from merge to deploy shows where patches get stuck.

**Measuring deploys is the hard part.** Teams deploy with Azure Pipelines, AWS CodePipeline, Octopus Deploy and others. We'd need a connector per system, or a standard deploy event that every pipeline sends to the platform. Last changed is easy (git history); last deployed will take more work.

## Part 3: Engineer-facing improvement flow

The tone is "we noticed some opportunities in your repo", never "your repo is behind". The engineer walks through it one topic at a time:

1. **See the opportunities.** A list of suggestions for this repo, each with a short reason.
2. **Pick what to do.** Check the boxes for the ones the team wants.
3. **Learn the topic.** For each one (e.g. AGENTS.md): what it is, why it helps, risk of adding it, risk of not adding it, links to internal docs.
4. **Review the change.** A proposed diff, generated by an agent using a shared skill, file by file. Edit or reject as needed.
5. **Apply.** Opens a pull request so the rest of the team reviews it like any other change.

**Other ways in, same content:**

- Run the same agent skill locally in Claude Code or similar, instead of in the web tool.
- Read the docs and do it by hand.
- Book time with an architect or the CoP.

The skills and docs are the real asset. The UI is one way to use them.

## Architecture: build once, keep evolving

The rules are data, not code. When practice changes, we publish a new rule pack and every repo is re-scored; the collector, agent and front ends stay the same.

_[embedded content: platform architecture · shared backend, several front ends]_

The dashboard, improve flow and migration tracker are separate front ends on one catalog, so new lenses are cheap to add. The same skills power both the web flow and local agent runs, so teams can pick whichever suits them.

Keeping clear boundaries here matters for the same reason we recommend it to teams: each part has one job, and we can swap one without touching the others.

## Scaling strategy: reference, don't copy

With 1,000+ repos, we can't ask every team to make the same edit every time guidance changes. Wherever it makes sense, repos should point to shared content instead of holding their own copy, so updates reach everyone without anyone touching their repo. That is inversion of control: the central source pushes freshness out; teams don't have to pull it in.

| Copy into each repo | Share by reference |
| --- | --- |
| Every change needs a PR in every repo | Change once, every repo picks it up |
| Content goes stale at different rates | Everyone runs the latest version |
| Teams spend time on upkeep they didn't ask for | Teams spend time only on what is specific to them |

**Where it fits:**

- **A company skills registry.** Shared skills live in one place and load into each engineer's harness (or on repo open), always fresh. Teams add their own repo-specific skills on top.
- **Shared guidance referenced from repo files.** Company-wide rules sit centrally; a repo's AGENTS.md covers what is specific to that repo and links to the rest.

**Where it doesn't:** anything that has to describe the repo itself. A full AGENTS.md can't be centralized, because it needs repo-specific build commands, structure and conventions. The test for each new practice: is this the same for everyone, or specific to the repo? Shared content goes by reference; repo-specific content stays local.

We won't get this right every time, but every design choice in the platform should ask the question.

## Future option: opt-in maintenance bot

For changes that do have to land in each repo, teams could opt in to a bot that opens PRs for company-wide guidance on a schedule they choose. Turning it on is the team taking ownership of that upkeep, with AI doing the legwork.

**How it would work:**

1. We maintain a checklist of company guidelines per repo in the platform (e.g. items from a weekly architecture brief).
2. A team turns on the bot and picks a cadence: weekly, monthly, or other.
3. On each run, the bot opens at most one PR covering open items, and the platform marks each item **PR opened**.
4. When the PR is merged, the platform marks the items **done**. If it is closed, they are marked **declined**, and the bot doesn't reopen them unasked.

**Rules to avoid noise:**

- **Opt-in only.** No team gets bot PRs unless they turn it on.
- **The team sets the cadence.** Daily is too much; for some teams, even weekly is.
- **Small, single-topic PRs.** Each one says what it changes, why, the risk of merging, the risk of not merging, and the blast radius.
- **No PR they can't understand.** If we can't explain a change clearly, it doesn't ship. Big, unexplained AI diffs and drive-by PRs from other teams end up sitting unmerged for months.
- **Track state centrally.** The platform knows what is already proposed, merged or declined, so it never resends the same change.

## Phased rollout

Start with the smallest thing that gives real visibility, then add the improvement flow once we know where we stand.

1. **Phase 1: Inventory and basic health.** List all repos across GitHub and ADO with owners, contributors, tech tags, CODEOWNERS presence and last changed date. Read-only.
2. **Phase 2: Level 1 agent readiness scan.** Detect AGENTS.md and judge its quality. Publish the first company and team snapshot.
3. **Phase 3: Guided fix for a few topics.** AGENTS.md and CODEOWNERS: explanation, generated draft, review, open PR. Pilot with a few willing teams.
4. **Phase 4: Wider health and level 2.** Skills, MCPs and architecture docs; deploy freshness and dependency drift; migration status view.
5. **Phase 5 and later:** Levels 3–4, the shared skills registry, the opt-in maintenance bot, and items from the backlog below, once earlier phases are working and the CoP agrees on what comes next.

## Ideas backlog

Good ideas parked for later, so the early phases stay narrow and teams know where to start. Each one moves into a phase only when there's a clear need.

| Idea | What it adds | Earliest phase |
| --- | --- | --- |
| Archive candidates | List repos with no changes or deploys in N months, confirmed with their owners | 2 |
| Single-contributor risk | Flag repos where one person made nearly all recent commits | 2 |
| Ownership freshness | Flag CODEOWNERS entries for people who left or haven't committed in a long time | 3 |
| Merge-to-deploy time | How long merged fixes wait before going live | 4 |
| End-of-life runtimes | Flag repos on runtimes or frameworks past end of support | 4 |
| Security tooling in place | Secret scanning, dependency alerts, branch protection turned on | 4 |
| CI and test basics | Has a pipeline, runs tests on PRs, build is green | 4 |
| Stale PRs | Open PRs, including bot PRs, untouched for weeks | 4 |
| Project-level view | Roll repos up into projects or products, not just teams | 5 |
| Software-factory readiness | Suggestions for teams wanting Factory droids, Warp or similar | 5 |

## Open questions

Moved to [`docs/open-questions.md`](../open-questions.md), where each has a proposed answer and an owner.
