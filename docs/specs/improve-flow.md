# Spec: Improve flow

Status: **Draft** · Lens: `apps/web/src/lenses/improve` · Server: `apps/server/src/improve`

The engineer-facing flow that turns a suggestion into a reviewed pull request. Tone: "we noticed some
opportunities", never "your repo is behind".

## Preconditions

- The repo's team has turned on the improve flow (policy `features.improve: true`), or the engineer
  starts it explicitly on a repo they contribute to. Viewing suggestions never requires opt-in;
  *proposing* does.
- With `agent.propose.requireOptIn`, Drafts require a matching team with `drafts: true`, or a manual claim held by
  the caller (or a team they belong to). The `codeowners` topic is the bootstrap exception: any contributor can claim
  a repo with no CODEOWNERS default owner and draft CODEOWNERS without team opt-in. The per-repo daily limit and
  contributor role still apply ([ownership](ownership.md#manual-claims-implemented)).
- **Draft and Apply are the engineer's work** ([ADR-0018 amendment](../adr/0018-run-definition-and-owner-judge-direct-call.md#amendment-2026-12-11-an-engineers-draft-is-the-engineers-work)): on-behalf-of Agent Plane runs in the
  engineer's Sand context. The engineer signs in to Sand once (`sand login github-copilot`, `sand login github`),
  connects GitHub in Switchboard, and grants Agent Plane to act for them. Footing has no login flow of its own.
  Without these the run fails and the page says which one is missing, with **Download patch** and **Run locally**
  as the way on. There is no silent fallback to a service-owned run.

## Steps

```mermaid
sequenceDiagram
  actor E as Engineer
  participant W as Web (improve lens)
  participant S as Server
  participant A as Agent Plane (agent footing)
  participant X as Sand (engineer's session)
  participant P as GitHub
  E->>W: open repo → Opportunities → Draft (optional notes)
  W->>S: POST /repos/{id}/proposals {topicId, notes?}
  S->>A: POST /v1/runs (persona author, identity on-behalf-of + subject)
  A->>X: session as the engineer: clone (engineer's Git login, read), engineer's inference
  X-->>A: output {title, explanation, files[{path, reason, content}], stillToDo}
  loop until terminal
    S->>A: GET /v1/runs/{id}
  end
  S->>P: content.read base tree + files at ref (Footing's connector)
  S->>S: checkProposal → ready / invalid
  E->>W: review status, diff, explanation, still to do, validation
  E->>W: Open draft PR
  W->>S: POST /proposals/{id}:apply
  S->>A: POST /v1/runs (persona publish, identity on-behalf-of + subject)
  A->>X: write approved files, commit with Generated-by trailer
  X->>P: push agent/footing/<topic>/<id> (engineer's Git login), draft PR as the engineer
  S->>P: read pushed tree → checkPushedTree
  loop PR tracking (poll)
    S->>P: pull request state
  end
  S->>S: suggestion → done (merged) / declined (closed)
```

1. **See opportunities.** Open suggestions for the repo, grouped by topic, each with a one-line reason
   from the check's `explain` template and the topic's effort estimate. Snoozed, won't-adopt and
   declined items sit in a collapsed "set aside" section with their reasons.
2. **Pick.** Checkboxes. One proposal = one topic by default (small, single-topic PRs). Combining
   topics is allowed but capped at 3 and warned against.
3. **Learn.** Renders the topic Markdown: what, why, risk of adopting, risk of not adopting, blast
   radius, links, plus alternative paths: "run it locally" (copyable CLI command), "do it by hand",
   "talk to the rule-pack owners" (configured link).
4. **Review.** File-by-file diff in a Monaco diff editor, editable. Per-file reason from the
   proposal. Reject a file → removed from the patch. "Regenerate with instructions" re-runs the
   skill with the engineer's notes. Edits are saved server-side as a new patch revision; the original
   generation is kept for audit.
5. **Apply.** Shows the branch, the PR title and who the PR is from: the engineer, as a **draft PR**. The server
   checks the approved files are unchanged at the default branch's head, then an apply run (persona `publish`, as the
   engineer) commits exactly the approved files on `<branchPrefix><topic>/<proposal-short-id>` (`agent.propose.branchPrefix`, `agent/footing/` on Agent Plane: its session policy lets the agent push only there) with the trailer
   `Generated-by: footing-proposer@<version>`, pushes through Sand and opens the draft PR. Footing checks the pushed
   tree against the approved files. The engineer becomes the suggestion's **assignee**: the owner of this improvement
   until the PR is merged or closed. A person reviews the PR and marks it ready; Footing never merges.

## PR template

```markdown
## {{topic.title}}

{{proposal.explanation}}

**Why:** {{topic.summary}}
**Risk of merging:** {{topic.risk.adopt.text}}
**Risk of not merging:** {{topic.risk.notAdopt.text}}
**Blast radius:** {{topic.blastRadius}}

### Files
{{#files}}- `{{path}}`: {{reason}}
{{/files}}

---
{{#userMode}}Opened by @{{requester}} via Footing{{/userMode}}{{#serviceMode}}Opened by Footing on behalf of @{{requester}} ({{policyRef}}){{/serviceMode}}
· drafted with `footing-proposer@{{definitionVersion}}` ({{provider}}/{{model}}, run owner: {{owner}})
and reviewed by the requester before
opening. Learn more: {{topic.docsUrl}}
```

## State tracking and noise rules

- Suggestion and proposal states as in the [domain model](domain-model.md#state-machines).
- A suggestion with an open PR is never proposed again. A declined one is never re-proposed unless a
  team member reopens it.
- Automated changes (maintenance bot, team-configured pushes) use service mode and a different PR
  footer naming the team policy ([maintenance bot](maintenance-bot.md)).
- No notifications are sent by the improve flow itself. Nudges are a separate, opt-in setting
  ([configuration](configuration.md)).

## Limits

- Proposals per repo per day: 10 (configurable). Prevents runaway cost from repeated regeneration.
- Patch size: 200 KB and 20 files per proposal (per-topic limits are tighter).
- Proposals expire after 14 days without apply.

## Propose and apply

The current web slice starts server-tracked Drafts from open opportunities in Improve and on repository pages. The shared `DraftAction` checks availability and active proposals before start; repos without a CODEOWNERS default owner use the ownership action to claim and start the `codeowners` Draft. Notes are optional for every topic (up to 2,000 characters); a `draft-with-input` topic opens the notes box, and the agent asks the engineer when it needs input. The answers are kept with the proposal and count like the notes in the checks (a CODEOWNERS owner) (`apps/web/src/ui/DraftAction.tsx`, `apps/web/src/ui/ClaimDraftAction.tsx`, `apps/web/src/lenses/improve/ImproveLens.tsx`, `apps/web/src/lenses/health/RepoView.tsx`).

Each proposal has a review page with status, owner, explanation, file diffs, left-out files, validation problems, still-to-do items, errors, branch and PR details, expiry, and server-provided actions (`apps/web/src/lenses/improve/ProposalView.tsx:10-173`). It refetches only while drafting or applying (`apps/web/src/api/client.ts:201-207`). Home and repository pages show the server-backed Drafts list, mine-first with an all toggle, status filter, repo/topic search and updated-time sort (`apps/web/src/ui/DraftsList.tsx:10-79`). The old `/repos/<id>/draft/<topic>` URL now redirects to its active proposal or back to the repo (`apps/web/src/lenses/improve/LegacyDraftRedirect.tsx:9-22`).

The remaining design below is the broader target; it is not a description of every control currently shipped.

### Design rules

1. **Start where the problem is shown.** The repo page lists open opportunities with their Draft actions, and the Improve lens shows the same action beside each draftable topic. Both use the shared server-backed action (`apps/web/src/lenses/health/RepoView.tsx:158-192`, `apps/web/src/lenses/improve/ImproveLens.tsx:197-224`).
2. **Show the result before asking for the click, and promise no more than the patched tree shows.**
   The review page opens with what the change does to each failing check, in one of three states:
   *passes with this change*, *passes once the steps below are done* (a setting outside the repo, a test
   still to write, the rest of a series), or *can't tell yet* (measured later, e.g. on merged PRs). The
   server gets these by re-running the pack's checks on the patched tree (the same engine, over the clone
   plus the patch) and running the topic's validators. A level change is shown only from checks that pass
   with this change, and not at all while TODOs remain or a file was left out; it is re-computed after
   every edit. A check that a draft could satisfy without the intended effect (a file that only *looks*
   right) is strengthened before its topic gets a draft.
3. **Leave the build green.** A proposal must not break the next build. Footing runs the build, the tests
   and, where relevant, the linter on the patched copy, and doesn't offer the PR if they fail. Topics that
   change what fails the build measure first (see [changes that need cleanup
   first](#changes-that-need-cleanup-first)).
4. **The person is the author.** The apply sheet says who the PR is from, in a sentence, before the
   button. Footing never falls back to its own account (ADR-0013). Without a sign-in, the sheet offers
   **Sign in**, **Download patch** and **Ask a teammate**. It never fails silently.
5. **Say what can't be done from the repo.** Branch protection, required checks, tracker templates and
   approvals outside the repo appear as a **Still yours to do** checklist under the diff. They are
   copied into the PR description so reviewers see them, and are not part of the patch.
6. **One topic, one small PR.** Batch work for leads (below) opens one PR per repo, never one PR across
   many topics.
7. **Leaving is safe.** A draft runs asynchronously. Closing the tab doesn't lose it: it waits under
   **In progress** on Home until it is proposed or expires (14 days).

### Four kinds of help

Each topic declares how much of the change an agent can make, in its frontmatter
(`remedy:`, default `draft`). The entry button and the flow change with it.

| `remedy` | Button | Flow | Examples |
| --- | --- | --- | --- |
| `draft` | Draft this change | Draft → Review → Propose → PR | AGENTS.md, CODEOWNERS |
| `draft-with-input` | Draft this change | **Answer** (2–4 questions, prefilled with Footing's guesses and where each came from) → Draft → Review, with TODOs counted ("2 to fill in") | architecture docs, requirement format |
| `guided` | Start a draft | Draft of the first step → Review with a **Still yours to do** checklist → Propose. The check may not pass until the checklist is done; the banner says so. Lint enforcement adds a **Measure** step first | lint enforcement, CI gates, local environment |
| `outside-repo` | See the steps | Numbered steps, then **I've done this: check again** or **We won't do this…** (with a reason). No PR | archive or confirm a repo |

The questions in `draft-with-input` are part of the topic: the topic's skill declares them, each with a
guess source (a fact or a file to read). A **Skip: leave TODOs for me** button drafts without them.

### Same yardstick before and after merge

A PR Footing helps open must be one Footing will score as passing once it merges. Otherwise a person
does the work, gets it merged, and is still told they're not there. So the draft is assessed **before
the person sees it**, by the same assessment that runs after merge:

- the same pack version, deterministic checks and validators;
- the same judge, rubric version and calibration (ADR-0006) for judged checks;
- over the patched tree, i.e. the repo as it would be after merge.

The drafting agent and the judge are separate: different prompts, and the judge never sees the agent's
reasoning, only the patched tree, as after merge. Disagreement is resolved in a loop:

1. The agent drafts.
2. Footing assesses: checks, validators, judge.
3. Each finding goes back to the agent, which revises. Up to a fixed number of rounds (default 3), so a
   stuck draft doesn't burn time and cost.
4. The person sees the result and the rounds: what the checks and the judge said and what the agent
   fixed. Anything still open is listed as "needs you" (typically intent the code can't show: a
   design rule, a team decision). While an item is open, the page says Footing wouldn't count the
   change after merge, and promises no level.

Edits the person makes on the review page re-run the assessment before **Propose** is enabled again.

After the PR opens, Footing adds a check to it (a GitHub check run or an Azure DevOps PR status) and
re-assesses on every push. If a reviewer's change would undo the gain, the PR shows it before merge.
The check is informational unless the team makes it required.

Two cases can't be settled before merge, and the page says so instead of promising:

- checks measured on behaviour (e.g. "most merged PRs link a work item") show *can't tell yet*;
- checks that need a platform setting show *passes once the steps below are done*.

If the pack version changes while a PR is open, the PR check re-assesses with the new version and says
what changed.

<a id="verify"></a>
**Built (2026-12-16): the deterministic part.** When a Draft passes Footing's file checks, the server runs
the pack's deterministic checks twice over the same file source: at the base commit, and with the Draft's
files laid over it (`apps/server/src/draft-verify.ts`). The connector and git facts of the snapshot hold for
both runs, so a difference is the Draft's. Each check of the practice shows `improved`, `regressed`,
`unresolved` or `unchanged`; a check of another practice shows only when the Draft improved or regressed it.
The Draft's result is one of `resolved`, `partly_resolved`, `unresolved`, `regressed` (a regression wins),
`not_checked` (only judged checks) or `failed` (the checks could not run; the Draft stays reviewable). The
Draft page shows it above **Open draft pull request**. A passing result is not approval: only that action
publishes. Not built yet: judged checks before and after with the same judge backend, model and rubric
version (they show `not_checked`), and the revise loop above.

### Changes that need cleanup first

Turning on lint or analyzer enforcement, nullable reference types, stricter type checking or a coverage
gate in a repo with 2,000 existing findings breaks the next build for everyone. Footing never proposes
that. These topics start with **Measure**:

1. Footing runs the tool on a copy of the default branch and shows the size of the job: findings by rule,
   how many the tool can fix itself, how many need code changes and in how many files.
2. The person picks how to get there:
   - **Enforce on new code only** (the default for large counts). Today's findings are recorded in a
     baseline (the linter's own baseline or suppression mechanism where it has one, else a count the build
     must not exceed). New findings fail the build; nothing breaks today. One PR. The check passes: new
     problems are blocked. The repo page shows the baseline shrinking ("1,240 left, down from 2,143") and
     can suggest the next batch.
   - **Fix everything, then enforce.** A series of PRs, each green: first the tool's automatic fixes (run
     by the tool, not written by an agent, so a reviewer can re-run the command instead of reading every
     line); then the remaining findings rule by rule or folder by folder, drafted by an agent; enforcement
     last, offered once the count is zero. The check passes when the last PR merges.
   - **Enforce what's already clean.** Rules with no findings become errors, the rest stay warnings. The
     smallest step; it can't break anything.
3. Whatever the route, Footing re-runs the tool on the patched copy before offering the PR.

The same pattern fits any topic where "turn it on" has a backlog behind it.

### How drafts get made

An agent in a sandbox makes the draft. Cost isn't a reason to avoid one: most of what makes a draft
useful (an AGENTS.md that says how *this* repo builds and what not to touch, an architecture document,
the fixes behind lint findings) needs reading the repo. Code does the parts where repeatability is the
point, as tools the agent calls and as gates after it:

| Part | Made by | Why |
| --- | --- | --- |
| Content about this repo: AGENTS.md, architecture and patterns, test and environment setup, code fixes | Agent | Needs reading and understanding the code |
| Facts in the content: commands, owners, versions, stack | Footing's facts, given to the agent | A model shouldn't invent a command or an owner handle Footing already knows. A validator checks the draft's commands are ones the repo has |
| CI, build and deploy files | Agent, fitting the repo's existing pipeline and shared templates; the company's fundamentals and reference pipelines are given to it as guidance, not imposed | No two repos have the same pipeline; what has to hold is the fundamentals (runs on every PR, builds, tests, lints, blocks the merge). Validated by running it (below) and by a risk scan the reviewer sees |
| Mechanical changes: formatter output, `--fix`, baselines | The tool itself | Exact and re-runnable; a reviewer can trust it without reading it |
| Measuring and verifying: findings counts, check re-runs, build and tests on the patched copy | Code | Must be the same every time |

Each topic declares validators beyond its checks: files parse, the draft's facts match Footing's facts,
the topic's rubric for prose (ADR-0006) and, where it matters, a build or lint run. The agent can run
these itself while it works, so it fixes its own mistakes before a person sees the draft.

Pipeline changes get two more:

- **It runs.** The changed pipeline runs on a draft branch (or the execution job, see open decisions)
  and passes before the PR is offered. A pipeline that has never run is not proposed.
- **Risk scan.** Repo content is untrusted: a README could tell an agent to add `curl … | sh`. Footing
  diffs the pipeline and lists for the reviewer anything that widens what it can do: new secrets or
  service connections used, new permissions, triggers that run on forks' code (`pull_request_target`),
  new third-party actions or tasks, downloads that are executed, deploy steps. These show at the top of
  the review page and in the PR description. A finding on that list can't be hidden by editing the
  draft. The [independent
review](../research/2026-12-08-propose-apply-review.md) has a per-topic table and a decision rule for
pack authors. It argues for templates on more topics, including all CI files; we chose agents plus
validation instead, and adopted its points on facts, verification and the risk of untrusted repo
content.

### Stages and states

In the current web slice, a proposal page uses the shared status label and hint; it refetches while `drafting` or `applying` and stops polling after those states (`apps/web/src/lenses/improve/ProposalView.tsx:28-38`, `apps/web/src/api/client.ts:201-207`).

| Proposal state | What the person sees | Where |
| --- | --- | --- |
| `drafting`, `applying` | Status and progress hint; the page updates while the run is active | Proposal page |
| `ready` | Title, explanation, file diffs and reasons, still-to-do list, **Open draft pull request**, **Discard**, and **Download patch** when files exist | Proposal page |
| `invalid`, `failed`, `stale` | Status, validation problems or error when present, and available actions | Proposal page |
| `pr_open`, `mismatch`, `merged`, `closed` | Pull request link/state when present, branch, and status-specific guidance; mismatch says to close the pull request | Proposal page |
| `discarded`, `expired` | Terminal status and the proposal details | Proposal page |

The Home and repo Drafts lists default to the current person's proposals and can switch to all proposals (`apps/web/src/ui/DraftsList.tsx:18-30,65-79`). Bookmarks to the former browser-only route resolve to an active proposal or the repository page (`apps/web/src/lenses/improve/LegacyDraftRedirect.tsx:9-22`).

### The local path

**Do it in your own editor instead** shows a command (`footing draft <topic> --repo <ns>/<name>`) that
runs the same topic skill with the person's own coding agent, on their machine, and a **Download patch**
link. Nothing leaves their machine until they push. Footing notices the change at the next check. Same
skill, same checks; only who runs it differs. This is the path for people without the contributor app,
for repos Footing can't write to, and for anyone who simply prefers their editor.

### For leads: one topic across many repos

The Improve lens's topic tiles ("6 repos could adopt AGENTS.md") get a **Draft for these repos** action.
It queues one draft per repo (within the daily limit), then shows a review queue: one row per repo with
its score banner and file count. **Review** opens the normal draft page. **Propose all reviewed** opens
the PRs, each from the lead, one per repo. Nothing is proposed without someone opening its diff. Not
in the prototype yet.

### Platform settings

Much of Level 4 lives outside the repo: required checks, branch policies, environment approvals and
tracker templates ([platform signals research](../research/2026-12-08-platform-signals-research.md)).
Footing doesn't change platform settings. It drafts the file half (the pipeline) and lists the setting
half under **Still yours to do**, with the exact place to change it for the repo's platform ("Branch
policies → Build validation" on Azure DevOps, "Rulesets → Require status checks" on GitHub). Once
platform facts exist, the next check confirms the setting, and the item ticks itself.

### Open decisions

- **Running code in the sandbox.** Measuring findings, applying automatic fixes and verifying the build
  need a sandbox that can run the repo's toolchain. The planned platform sandbox can't (no shell). The
  options are an execution job Footing runs itself (a CI-like runner with the repo's toolchain), running
  in the repo's own CI on a draft branch, or handing these topics to the person's or the company's
  coding agent. Until one exists, lint enforcement can only be offered as a hand-off.
- **Draft visibility.** Implemented: contributor role and server availability gate Drafts. Team opt-in applies by default; a manual claim opts in its owner, and Claim and draft CODEOWNERS bootstraps unowned repos without team opt-in ([ownership](ownership.md#manual-claims-implemented)).
- **Service mode for batches.** Should a lead's batch open PRs as Footing (service mode, team policy)
  rather than as the lead? User mode keeps "a person is the author", but one lead becomes the author of
  20 PRs in repos they may not work in.
- **Where the verification runs.** Re-running the checks on the patched tree is cheap for file checks.
  For facts that come from the platform (branch rules, pipelines), the banner can only say "will pass
  once the pipeline is added as a required check". Should those checks be shown as "pending"?
- **Questions as part of the pack.** Declaring a `draft-with-input` topic's questions in the topic file
  makes them reviewable by the topic owner. The alternative is letting the skill ask whatever it needs.
- **ADO sign-in.** With Entra on-behalf-of there is usually no extra sign-in step. The sheet should say
  "as you" without a button when the token is already there.
