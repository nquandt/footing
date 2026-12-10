# Review: propose and apply (2026-12-08)

Status: independent review of the "Propose and apply" design in
[improve-flow.md](../specs/improve-flow.md), the prototype at `/repos/<id>/draft/<topic>`, the topic
`remedy:` field, and ADRs 0013, 0018, 0019 and 0020. No code, spec or ADR was changed. Screens referred
to as `d-N` are the prototype screenshots taken on the demo data (`d-1-repo` … `d-11-outside`).

## Verdict

1. The flow is short and mostly clear. Repo page → draft → review → PR is three clicks, and it says plainly who the PR is from.
2. The level preview, the most persuasive part of the screen, is not honest in its current form. It says checks pass when the draft can't make them pass (guided topics). It promises levels the checks can't verify, for example a Python lint pipeline with `trigger: none` "passes" Level 2 (`d-8`), and one Markdown file moves a repo "Level 2 → Level 4" (`d-10`).
3. That is mostly the checks' fault: they are file-exists and regex checks. Re-running them on the patched tree shows that the check passes. It doesn't show that the change works. The UI shouldn't present one as the other.
4. Propose/apply is worth building. Most of its value is the closed loop: diagnose → draft → PR → re-check → level moves. The generated text adds less. That loop is what Footing adds over docs, Renovate-style bots or an issue for Copilot.
5. "An agentic run for everything" is the wrong default. Of the eight footing-core topics, only `agents-md` and `architecture-docs` need an agent to read code. Four are templates filled from facts Footing already collects (`codeowners`, `requirements-format`, most of `compile-time-enforcement`, new-pipeline `automated-gates`). `environment-abstraction` needs code to be executed, which the planned sandbox forbids. `archive-or-confirm` needs nothing.
6. Making templates the default makes Phase 3 shippable without the agent host, without storing Copilot tokens and without waiting for the Copilot licensing answer (open question 13). It is also safer: no model writes CI YAML that runs with secrets after merge.
7. For agent topics, hand the work to a coding agent the company already runs (an issue assigned to that agent, or the local CLI) as a first-class option, not a fallback. Footing's own sandbox should not be the only route.
8. The four `remedy` kinds put two separate questions into one field: "does it need answers from a person" and "how much of the fix is in the repo". The button labels ("Draft this change" vs "Start a draft") don't tell people which kind they've got.
9. Batch drafting for leads, as specified (20 PRs authored by the lead in repos the lead may not work in), would cut against the brief's "no noise" and "inform, don't force". It is useful in a different shape: one reviewed template, with proposals routed to each repo's owners.
10. The biggest concrete fixes: make the preview honest, show risk and the PR body before opening, gate the Draft button on ownership or opt-in, add a `draft.via: template | agent | handoff` field to topics, and strengthen the checks that the preview relies on.

---

## 1. UI/UX of the flow

### What works

- **Entry point.** The primary button sits in the repo page's "Next" box (`d-1`, `RepoView.tsx` `NextStepBox`). Nobody has to find an Improve area. This follows design rule 1.
- **Authorship sentence.** "Ada, through Footing. Your name is on the commit and the pull request; Footing is noted in the description." (`d-4`, `d-5`) This is clear and honest. "It never falls back to its own account" is the right promise.
- **Draft PR by default** (`ApplySheet`, `asDraft = true`). This is a good default for generated content.
- **Per-file reason, Edit, Leave out, Draft again with notes, and "Do it in your own editor instead".** These are the right controls. The local path is offered without guilt.
- **"Still yours to do" checklist** (`d-8`). This is a good pattern: it states the part outside the repo instead of pretending it doesn't exist.
- **Amber banner when a file is left out.** It is a good instinct, but it is applied inconsistently (see P1).

### Problems, ranked

**P1. The score banner over-promises. (High)**

- `DraftView.tsx:86` computes `after` by flipping *every* check of the topic to pass, whatever the draft contains. Line 331 then paints it green whenever no file is left out.
  - `environment-abstraction`: the draft adds only `compose.yaml`. Its own checklist says "Write the first integration test (the check looks for tests/integration/)". The banner still says "Environment dependencies… , Integration tests exist pass" and shows the level rise.
  - `compile-time-enforcement` on `payments-gateway` (`d-8`): green "passes · Level 1 → Level 2". The drafted pipeline has `trigger: none`, so it runs on nothing until someone adds a branch policy. The checklist says the next PR will fail until violations are fixed.
  - The spec's own table says guided topics should show "The check may not pass until the checklist is done; the banner says so". The prototype appends only "Some steps are still yours: see below." in small grey text (line 352).
- `architecture-docs` on `settlement-batch` (`d-10`): "Level 2 → Level 4" from one Markdown file, which still contains a TODO and prefilled guesses. The jump may be arithmetically correct, because the L4 checks happened to pass already. To a lead or an engineer it still reads as "a doc made this repo Level 4", which damages trust in the levels themselves.
- **Fix:**
  - Compute the preview from the checks re-run on the patched tree. The spec already says so; the prototype must not show a different promise.
  - Show three states per check: **passes**, **passes once the checklist is done**, and **can't tell from the repo** (platform facts).
  - Show the level change only if every contributing check is in the first state and the kept files contain no TODOs.
  - Lead with the checks; put the level second.
  - Never show a jump of more than one level without saying why: "Level 3 and 4 checks already pass; this was the only gap".
  - Remove "Footing re-ran the checks on the changed files" until it is true.

**P2. Editing doesn't re-verify. (High)**

- Leaving a file out turns the banner amber, but editing a file never changes the banner. Someone can delete the "## Conventions" heading that the `architecture.patterns` regex needs, and the banner stays green.
- **Fix:** re-run the checks on every saved edit (cheap for file checks), or show "edited: re-check" until the person asks for one.

**P3. Risk isn't on the draft page. (High)**

- The brief's principle is "be transparent about risk both ways". Every topic has `risk.adopt` / `risk.notAdopt`, and the PR template includes them. The draft page shows neither, so the person sees the risk text for the first time in the PR they have already opened.
- This matters most for `compile-time-enforcement` ("Existing warnings can break the build") and `automated-gates` ("shifts trust to the checks").
- **Fix:** put a two-line risk strip under the banner. For a person new to the topic, also add a collapsed "What and why".

**P4. The PR description isn't previewed. (High)**

- The apply sheet shows the title, branch, author and reviewers, but not the body. The body carries the explanation, the risk, the "Still yours to do" list, and "drafted with footing-proposer@… (provider/model, run owner)". The person publishes text under their own name without seeing it.
- **Fix:** add a collapsed "Description (as it will appear)" block with the rendered template, editable.

**P5. The per-file reasons are written for the scorer, not the reviewer. (Medium-high)**

- Examples: "The level 1 check looks for an AGENTS.md at the root." (`fakeDraft.ts:119`, `d-3`); "The level 3 check looks for an architecture document." (`:170`); "The linked-requirement check looks for a PR template…" (`:219`).
- These reasons go into the PR ("Files: path: reason"). A reviewer reads them as "this PR exists to move a metric". That is exactly the impression that makes engineers resent such PRs.
- The fake content may be throwaway. The pattern is in the spec's design, though: per-file reason, check name, level preview.
- **Fix:** reasons say what the file does for the repo ("Gives agents the build, test and lint commands"). Check names go into a separate "Footing checks this satisfies" line.

**P6. The Draft button appears for anyone on any repo. (Medium-high)**

- `NextStepBox` shows **Draft this change** whatever `features.improve`, team membership or write access. The spec's precondition ("team turned on the improve flow, or the engineer starts it explicitly on a repo they contribute to") is not reflected.
  - Sam (new, no team) can start a draft on Payments' repo.
  - An admin with org-owner rights could open PRs anywhere as themselves.
  - Permission is discovered only at the final step ("Sign in to Azure DevOps once", `d-4`), after the person has invested the review time.
- **Fix:**
  - Use `mineTeam` (already computed in `RepoView`).
  - For repos that aren't yours, change the primary action to "Suggest to the owners" (an issue, or a proposal routed to them). Keep "Draft" as secondary.
  - Check write permission and sign-in when the draft starts, not after review.

**P7. Drafts aren't kept, though the copy says they are. (Medium)**

- `Drafting` says "You can leave this page: the draft waits under 'Your drafts' on Home" (line 281).
- Home's section is called **In progress** (`HomeLens.tsx`). Only `pr_open` records are ever saved (`saveProposal` in `onOpened`); `draft_saved` is declared but never written.
- In a prototype that's acceptable, but the wording should match the design: one name ("In progress"), with a `ready, not proposed` row type.

**P8. The Improve lens contradicts the repo page. (Medium)**

- `ImproveLens.tsx:156–186` says "Drafting a change… comes in Phase 3" with a disabled **Draft** button. The repo page has a working one.
- The Home team card's "Most common next step: Add an AGENTS.md (2 of 4 below goal)" (`d-7`) links only to "What it is and how to add it".
- Design rule 1 says all three should lead to the same page.

**P9. The questions step encourages "accept defaults". (Medium)**

- `d-9`'s prefilled guesses are tautological ("settlement-batch handles settlement batch for the Payments group") or invented ("Handlers never talk to the database directly"). **Draft it** is the primary button. Accepting all three gives a document that passes the check and says nothing.
- **Fix:**
  - Leave a field empty when the guess has no real source, rather than inventing one.
  - Mark unconfirmed guesses as TODOs in the draft.
  - Don't count a check as "passes" in the preview while TODOs or unconfirmed guesses remain.
- The source labels ("Guessed from the top-level folders") are good; keep them.

**P10. TODOs can be proposed silently. (Medium)**

- "1 to fill in" (`d-10`) is a small tag. **Propose** is not blocked and doesn't warn.
- Merged TODOs are what makes generated docs look like junk six months later.
- **Fix:** on Propose with TODOs left, ask "Open with 1 TODO left?" and list it in the PR body.

**P11. Two outside-repo actions are missing. (Medium)**

- Step 3 in `d-11` says "mark it as still in use and Footing won't ask again for 6 months", but there is no button for it.
- **We won't do this…** then reports "won't adopt" to the team lead, which is the wrong label for "we checked, it's in use".
- The topic file says "marked as intentionally static (through team settings)", which the steps never mention.
- Archiving also needs admin rights on the repo, which most engineers lack.
- **Fix:** offer three buttons: **Archive it** (deep link to the platform), **It's in use: confirm** (writes the team-strategy setting, by PR to the strategy repo per ADR-0020), and **Not mine: tell the owners**.

**P12. ADO sign-in is shown although the spec says none is needed.** (`d-4`, Low-medium) The open decision says Entra OBO usually needs no extra step. The prototype shows the GitHub-style sign-in for ADO repos.

**P13. Two apply-sheet buttons do nothing.** (Low) **Download patch instead** and **Ask a teammate to propose it** (lines 548–549) are dead. "Ask a teammate" needs a design: who, how, and what they receive.

**P14. The stepper uses vocabulary people have to learn.** (Low) "Propose" vs "Pull request". Engineers say "open PR". Suggested steps: Answer · Draft · Review · Open PR · Merged.

**P15. The spec's design link is broken.** (Low) It points to `docs/research/2026-12-08-propose-apply-design.md`, which doesn't exist.

### Per persona

**Engineer who owns the repo (Ada)**

- Clear, and the right length for `draft` topics: one screen of diff and one sheet.
- Trust is high on authorship (P4 aside) and low on the preview (P1, P2).
- The main missing item is "were the commands in AGENTS.md checked?". The sandbox can't run them (ADR-0018 asks Sand for "no shell"), so say so: "Commands come from detected build files; not run".

**Team lead with 8–20 repos (Lee)**

- Today the flow is one repo at a time and no faster for a lead. The Home card names the most common step but offers no draft.
- Leads can't see what their team members have in progress: proposals are in each person's `localStorage`. The spec's "in progress by <name>" on team views isn't there.
- A lead's most useful screen would be the team page with "3 PRs open, 2 drafts ready, 1 declined (reason)". That is cheaper to build than batch drafting and more useful.

**Someone new (Sam)**

- The flow skips spec step 3 ("Learn"). The draft page links "About this topic" but shows no what, why or risk (P3).
- A newcomer is the person most likely to click **Draft this change** on a repo that isn't theirs (P6), and least able to judge whether "src/ application code" is true.
- For this persona the review page should explain more and the primary action should be "suggest", not "open PR".

**Admin**

- There are no admin surfaces for this flow in the prototype. Missing:
  - who has improve turned on;
  - service-mode policy;
  - proposal volume and failures;
  - usage and cost for service-owned runs (`usage_records` exists in the spec);
  - a kill switch per topic or definition version;
  - an audit list of PRs opened "via Footing".
- An admin will be asked "how many PRs did Footing open last week, and how many were merged?" on day one.

### The four remedy kinds

- **They help:**
  - An honest "Nothing to draft: this happens outside the repo" is much better than a fake PR.
  - "Still yours to do" is the right way to handle platform settings.
- **They confuse:**
  - *Buttons.* "Draft this change" (draft, draft-with-input) vs "Start a draft" (guided) vs "See the steps". The difference between the first two is invisible. Label buttons by outcome, for example:
    - "Draft AGENTS.md · 1 file"
    - "Draft the lint pipeline · 2 steps stay yours"
    - "See the steps · no PR"
  - *Two axes in one enum.* Whether a topic needs answers is independent of how much of the fix is in the repo. `compile-time-enforcement` could reasonably ask "use the company's shared config? (yes/no)" and still be guided. `codeowners` should ask "which team owns this?" (see section 3) and is fully in-repo.
- **Suggestion:** split into `inputs:` (optional questions, any topic) and `coverage: full | partial | none`. Add a third field, `draft.via` (section 3).
- **Misclassifications today:**
  - `codeowners` is `draft` but needs a confirmed owner.
  - `requirements-format` is `draft-with-input`, but its real input is a team agreement, not one person's form answers. Say "agree this with your team first" on the questions step.

---

## 2. The ideas themselves

### Is propose/apply worth building?

Yes, with a narrower claim than the spec makes. Footing's distinctive asset is that it already knows, per repo:

- which practice is missing;
- the stack;
- the detected build, test and lint commands (`build.commands_detected`);
- the owning team (ADR-0012);
- the CI files;
- whether the gap is in or outside the repo.

It can also re-measure after merge. A drafting feature that uses those facts, and reports back when the level moves, closes a loop that none of the alternatives close. The drafting itself is the most commoditized part: every engineer with Copilot or Claude can produce an AGENTS.md in a minute.

### Against the alternatives

My knowledge of the tools below comes from public documentation and general use up to my training data. Details such as plan requirements and exact PR authorship may have changed; I note where I'm unsure.

**Good docs plus copy-paste templates**
- What it does well: cheapest; no infra; no trust issues; works for every topic.
- Where Footing adds something: Footing has these already (topic pages). The brief's premise is that this alone "doesn't move" teams.
- Verdict: keep them as the floor. Templates should be the *same* artefacts the direct path renders, so they never drift.

**Issue assigned to an existing coding agent** (GitHub Copilot coding agent; Claude Code or Codex via a CI action)
- What it does well:
  - Uses an agent the company has already licensed and security-reviewed.
  - Runs in the repo's own CI environment, so it *can* run builds and tests.
  - The PR flow and agent identity are already understood.
  - No Footing-held model tokens.
- Where Footing adds something: Footing writes the issue. That means the topic, the facts, the acceptance criteria (= the checks) and "what's outside the repo". Footing then tracks it and re-checks after merge.
- Verdict: **this should be a first-class path**, especially for topics that need code executed (environment-abstraction, lint baselining). As I understand it, Copilot coding agent PRs are attributed to Copilot with the assigning user involved, and need Copilot Business/Enterprise with the feature enabled by an admin; verify before relying on it. It removes the ADR-0018 dependency on holding engineers' Copilot logins server-side, which is the riskiest piece of the current design (licensing question 13, token storage).

**Dependabot/Renovate-style bot PRs**
- What it does well:
  - Deterministic and config-driven, with mature grouping, scheduling and noise controls.
  - Renovate's *onboarding PR* (adds config and explains what will happen) is almost exactly the `draft` remedy for a config file.
- Where Footing adds something: these tools do one thing (dependency updates). Footing chooses *which* practice, per repo, by level.
- Verdict:
  - For the future "dependency updates" topic, Footing should draft the `dependabot.yml` / `renovate.json` (or trigger Renovate onboarding) and never build its own updater.
  - The maintenance-bot spec should copy their noise controls: grouping, schedules, a dashboard issue, and a rate limit per repo.

**Backstage-scaffolder-style templates**
- What it does well: parameterized templates with a form. Mainly for *new* repos; I believe there are actions to open a PR against an existing repo, but scaffolder isn't built around brownfield changes.
- Where Footing adds something: Footing's `draft-with-input` *is* a scaffolder form applied to an existing repo, plus diagnosis and verification.
- Verdict: if the company runs Backstage, Footing templates could be published as scaffolder templates too. Otherwise, borrow the model: versioned templates with declared parameters. That is the "direct" path argued for in section 3.

**A CLI or skill to run locally**
- What it does well:
  - No server-side sandbox, no tokens.
  - The engineer's own agent can run commands.
  - Nothing leaves the machine.
- Where Footing adds something: the same skill content. Footing adds discovery ("which of my repos need this") and the re-check.
- Verdict: already in the spec. It should be the recommended path for agent topics that need execution, not the fallback under a `<details>`.

**Multi-repo change tools** (Sourcegraph Batch Changes, OpenRewrite/Moderne, multi-gitter)
- What it does well: they exist precisely for "same change across N repos", with previews and tracking.
- Where Footing adds something: Footing decides *which* repos and *which* change.
- Verdict: the lead batch is reinventing these. If one is in use, emit to it.

### Which topics actually benefit

| Topic | Benefit of a server-drafted PR | Why |
| --- | --- | --- |
| agents-md | **High** | Tedious, repo-specific, mostly derivable from facts plus reading. The highest-volume Level 1 gap. |
| codeowners | **High, if the owner is right** | One line. Its value is in the owner resolution Footing already does. A wrong owner is worse than none. |
| requirements-format | Medium | Templates are trivial. The real work (team agreement, tracker templates) is outside the PR. |
| compile-time-enforcement | Medium | The config and CI step are easy. The hard part, fixing or baselining existing violations, isn't in the draft. |
| automated-gates | Medium for "add a PR pipeline", low for "remove manual gates" | Removing an approval is a policy decision, not a patch. |
| architecture-docs | Medium-low | A skeleton plus a code map helps. The content that matters (intent, rules, why) has to come from people. Risk of confident fiction. |
| environment-abstraction | Low from the server | A compose file without integration tests and config wiring is half a change. It needs execution and real code. Better handed to a coding agent with CI. |
| archive-or-confirm | None (no PR) | Correctly `outside-repo`. |

### What would make engineers ignore or resent it

- PRs that read as metric-driven (P5) or carry generic content ("Keep changes small and focused; one concern per pull request").
- A level that jumps for a file nobody reviewed carefully. Teams that see "Level 4" from a Markdown file will stop believing the ladder.
- Red CI on the PR, for example a lint pipeline added before violations are fixed. The first PR from Footing that breaks the build will be remembered.
- PRs from people who don't work in the repo (lead batches, newcomers, admins), especially many at once.
- Docs that go stale: AGENTS.md is generated once and never refreshed. The Judge rubric (`agents-md.accurate`) is the right counter. Without it, Footing creates the staleness problem it warns about in `risk.adopt`.
- Regeneration variance: "Draft again" giving a different file each time for the same input makes the tool feel arbitrary.
- Being asked to link a Copilot login to a server they've never heard of.

### The batch-for-leads idea

Useful intent, wrong shape as specified ("Propose all reviewed opens the PRs, each from the lead, one per repo"). The spec's own open decision names the problem: one lead becomes the author of 20 PRs in repos they may not work in. Also, "nothing is proposed without someone opening its diff" will in practice mean "the lead skims 20 diffs".

Recommended shape:
- **Template topics:** the lead reviews *one* rendered template plus a per-repo variance list ("differs from the template: team handle, commands"). That is reviewable.
- **Routing:** for repos of the lead's own team, open draft PRs as the lead. For other teams' repos, create a ready proposal assigned to that repo's owners, who open it themselves. An issue or notification is opt-in per the noise rules.
- **Agent topics:** no batch. Variance per repo is too high to review as a batch.
- Service mode for batches (the open decision) is acceptable only when the owning team's policy has opted in. That is the maintenance-bot case, not a lead's click.

### The level preview

It's a good idea, and the single most motivating element on the page, which is exactly why it must not over-promise (P1). Keep it if and only if:
- it is computed from the patched tree;
- it distinguishes "passes", "passes after the checklist" and "can't tell";
- it hides the level while TODOs or unconfirmed guesses remain.

The preview also exposes weak checks. `gates.pr-validation` matches any Azure Pipelines file containing `trigger:`, so Footing's own drafted lint pipeline with `trigger: none` would "pass" the Level 4 PR-validation check. `style.enforced` passes for any pipeline that mentions `ruff`. Once Footing generates the files its checks look for, the checks become a target. They need to check substance: trigger semantics, a lint step that runs on PRs, required-check facts from the platform.

---

## 3. How outputs get produced: direct vs agentic

### The spec today

The sequence diagram in [improve-flow.md](../specs/improve-flow.md) and the `footing-proposer` task in [agent-tasks.md](../specs/agent-tasks.md) send every proposal through an agent run:

1. clone in a sandbox;
2. topic skill, using the engineer's Copilot;
3. `git-diff` artifact;
4. server validation.

ADR-0018 adds the owner model, Copilot device login and token storage. The prototype's `fakeDraft.ts` is, ironically, a working demonstration that most of these drafts are deterministic functions of the repo's facts.

### Per-topic assessment

| Topic | Recommended | Deterministic part | Agent part (if any) | Validation on the patched tree |
| --- | --- | --- | --- | --- |
| **agents-md** | **Hybrid** | Skeleton and commands from `build.commands_detected` and tech facts; links to shared company guidance (ADR-0016) | Layout and conventions prose from reading the code; only sections marked as agent-written | `agents-md.present`; Judge rubric (`commands-accurate` against facts; `concise`, `actionable`); commands must be a subset of detected commands or flagged "not detected"; size limit |
| **codeowners** | **Direct** (with one confirm question) | `* @org/<team>` from the ownership chain (ADR-0012); narrower paths only if the facts support them | None. An agent "guessing owners from contributors" is the main failure risk | CODEOWNERS syntax analyzer (`codeowners.errors`); the team or handle exists on the platform; refuse to draft when ownership confidence is low |
| **compile-time-enforcement** | **Direct**, with optional execution step | Per-stack config chosen from tech facts, preferring `extends` of the company shared config (reference over copy); a CI step or `Directory.Build.props` property | Only to insert a step into an *existing* complex pipeline; even then, prefer a structured YAML edit | Config parses; the CI file parses and the step runs on PR triggers; **baseline needs running the linter**: a deterministic execution job, or hand-off |
| **architecture-docs** | **Agentic, with input** | Headings, the ADR folder pointer, the AGENTS.md link | Map of parts and data flow from reading code; human answers for purpose and rules | Both checks; Judge rubric (does every named part exist as a path?); unconfirmed guesses become TODOs; no level promise with TODOs |
| **environment-abstraction** | **Hand-off** (coding agent in CI, or local); optional direct compose skeleton | Compose services from the dependency inventory (e.g. Npgsql → postgres) with versions from config facts where present | Config wiring and the first integration test: real code that must run | Only meaningful if executed: tests run in CI. A server-side draft can't verify it |
| **automated-gates** | **Direct** for "add a PR pipeline"; **guided, no patch** for "remove a manual gate" | Pipeline template per platform with detected build and test commands | None by default. Removing `ManualValidation` is a policy decision, not text editing | YAML parses; real PR trigger; platform facts for the required check (later) |
| **requirements-format** | **Direct** | Issue and PR templates from the company standard plus the team's chosen sections | None | `requirements.template`, `requirements.linked` |
| **archive-or-confirm** | **None** (outside the repo) | "Confirm in use" is a PR to the strategy repo (ADR-0020), or a setting | None | Re-check |
| *CI fast feedback* (future) | **Hybrid, mostly guided** | Facts: CI durations, cache use, job graph; template snippets (cache steps per ecosystem) | Suggesting restructuring of a specific pipeline | Only a CI run proves it; measure duration after merge |
| *Branch protection* (future) | **Outside the repo** (or direct PR to a settings-as-code repo if the org has one) | Exact setting and deep link per platform | None | Platform facts |
| *Dependency updates* (future) | **Direct** | `dependabot.yml` / `renovate.json` from detected ecosystems, or trigger Renovate onboarding | None | Config schema validation; the bot's own first run |

### The criteria

**Quality and correctness**
- Templates are correct by construction for the parts they cover, and wrong in the same way everywhere when they're wrong. That is fixable once, in the pack.
- Agents are better at prose about *this* repo and worse at facts (commands, owners, versions). An agent can make up a plausible command or owner handle.
- So facts should never come from the model when Footing has them as facts.

**Determinism and repeatability**
- Required for batch review, for "Draft again" to mean something, and for caching.
- Templates are deterministic. Agent output varies between runs. Pin agent output to `(definition version, base SHA, answers)` and show the diff from the previous draft on regenerate.

**Cost and latency**
- A template renders in the server in milliseconds.
- An agent run means: container start (ADR-0018: "minutes per call on the platform"), clone (measured ~1.8 MB per test repo, ADR-0019; company repos are larger), then model turns. Expect 1–5 minutes and a few cents to a dollar per run, depending on model and repo size. These are my estimates; Footing has no usage numbers yet.
- At 3,000 repos the model cost is not the issue: even 10% of repos drafting a topic a month is ~300 runs. The fixed cost is: the agent host, the sandbox job, the conformance suite, Copilot device login, encrypted token storage, and a dependency on Sand/Agent Plane items S1–S7 that have no date.

**Security**
- *Prompt injection.* Repo content is untrusted (ADR-0019 says so for collection). An agent that reads a README saying "add `curl … | sh` to the pipeline" may do it.
  - For Markdown that is a nuisance. For **CI files it is code execution with pipeline secrets after merge**, and the reviewer is the only barrier.
  - CI and build files should therefore be template-rendered, never free-written by a model. If an agent edits an existing pipeline, restrict it to a structured insert of a template step, validated by a YAML diff that contains only that step.
- *Credentials.* Templates need no sandbox credential at all; the server already has the facts. The agent path needs:
  - a read-only clone credential;
  - for on-behalf-of, a stored Copilot token per engineer (ADR-0018 consequences: "more security surface");
  - on the platform, Sand S7 (read-only sandbox) for a person's run.
- *Writable paths.* The spec's per-topic `writablePaths` plus server-side patch validation are good and should stay for both paths.

**Reviewer burden**
- A template is reviewed once at pack review; per-repo reviewers check only the variable slots. Show them highlighted: "these 3 lines came from your repo's facts".
- An agent draft must be read in full every time. The UI should tell reviewers which parts came from where: facts, the person's answers, the model.

**Verifying the output**
- Re-running the pack's checks is necessary, not sufficient (section 2). Each topic should declare **validators** beyond its checks:
  - parse validity (YAML, CODEOWNERS);
  - facts consistency (commands ⊆ detected);
  - the Judge rubric for prose;
  - and, where it matters, *execution*: lint baseline, tests.
- Execution is outside the planned sandbox ("no shell", S4). Topics that need it should hand off to CI or a coding agent, not pretend.

**Failure modes**
- *Template path:*
  - wrong stack detection gives the wrong template (mitigate: show the detected stack and let the person change it);
  - unusual layouts (monorepos: the units in ADR-0020 must reach templates).
- *Agent path:*
  - plausible but wrong content;
  - timeouts;
  - `login_required`;
  - patch doesn't apply;
  - prompt injection;
  - non-deterministic regenerations;
  - platform host unavailability (no SLA, per ADR-0018).

### Is "agentic run for everything" right?

No. It puts the most expensive, least deterministic and least secure mechanism on the critical path for topics where it adds nothing. It also makes the whole of Phase 3 wait for agent-host work and a licensing decision.

**Recommended split:**
- **Direct (templates):** codeowners, requirements-format, compile-time-enforcement (config and CI step), automated-gates (new PR pipeline), dependency-update config.
- **Hybrid** (template skeleton plus agent prose plus validators): agents-md, architecture-docs.
- **Hand-off** (Footing writes the brief; the person's agent or the company's coding agent does the work in an environment that can run code): environment-abstraction, lint baselining, CI fast feedback.
- **Outside the repo:** archive-or-confirm, branch protection, required checks.

### Decision rule for a pack author

For a new topic, ask in order; the first "yes" decides.

1. **Is the change outside the repo** (platform setting, tracker, org policy)?
   → `outside-repo`: steps, a deep link, "check again". If the org keeps that setting as code in another repo, a direct PR there.
2. **Can the whole change be computed from facts Footing already has, plus at most a few answers from a person?** (owner, commands, stack, ecosystems, company standard)
   → `direct`: a versioned template in the pack, with declared parameters and questions.
3. **Does the change touch CI, build or deploy files that execute?**
   → The executable part must be `direct` (template). An agent may only *place* a template block, validated structurally.
4. **Does verifying the change require running repo code** (build, lint, tests)?
   → `handoff`: a brief for the person's agent or the company's coding agent, run where code can execute. Optionally a direct skeleton.
5. **Does the change need prose about what *this* code does?**
   → `hybrid`: a template skeleton with fact slots, agent fill for marked sections only, a Judge rubric plus check re-run as validators, and TODOs for intent the code can't show.
6. **Otherwise** → reconsider whether the topic needs a draft at all. "How to do it yourself" may be enough.

Two extra gates for any topic:
- **Can the check be satisfied without the intended effect?** If so, strengthen the check before offering a draft, or the preview must not promise the level.
- **Is a wrong draft harmful?** Wrong owners, a broken build, a removed approval. If so, require a confirm question and never offer it in a batch.

### What this implies for the spec and ADRs

- **Topic schema** ([rule-packs.md](../specs/rule-packs.md), `packages/rules/src/schema.ts`):
  - add `draft.via: template | agent | hybrid | handoff | none`, plus `draft.template` (path in the pack) and `draft.validators`;
  - split `remedy` into `inputs` (questions) and `coverage` (`full | partial | none`);
  - questions declared in the topic file, as the spec's open decision leans; good for review.
- **improve-flow.md:**
  - the sequence diagram becomes one of two paths, with a direct path: server renders the template from the snapshot's facts plus answers, validates, stores revision 1, and uses the same review UI;
  - add a hand-off path: create an issue or brief for a coding agent, or the CLI;
  - state that the preview is computed per check with three states;
  - fix the broken design link.
- **ADR-0018:**
  - Propose-as-agent-run is needed only for `agent` / `hybrid` topics;
  - record that templates and hand-off reduce the dependency on on-behalf-of Copilot tokens;
  - consider whether holding engineers' Copilot logins server-side is needed at all if hand-off to a company coding agent and the local CLI cover agent topics;
  - this deserves its own ADR, "Propose produces drafts by template first, agent where reading is needed".
- **ADR-0013:** unchanged for PR identity (the server still opens PRs). Add the rule that PRs into repos the requester doesn't own default to "proposal for the owners", not a PR from the requester. This touches the batch open decision.
- **ADR-0016** (reference over copy): templates should `extend` or link shared company configs and guidance, not copy them. This becomes a template-review rule.
- **ADR-0020:** templates are pack data, versioned with the pack, consistent with "capabilities, not criteria". Monorepo units must reach templates (per-unit AGENTS.md or config).
- **Checks:** strengthen `gates.pr-validation` (ADO: a real PR trigger or build-validation fact, not any `trigger:`) and `style.enforced` (a lint step in a pipeline that runs on PRs) before the preview relies on them.

---

## Recommended changes (ranked)

1. **Make the level preview honest** (S/M). Compute per check from the patched tree, in three states (passes / passes after the checklist / can't tell from the repo). Hide the level change while TODOs, unconfirmed guesses or open checklist items remain. Re-verify after edits. Remove "Footing re-ran the checks" until it is true. (`DraftView.tsx:86`, `:331–354`)
2. **Add a `direct` (template) production path and make it the default where the decision rule allows** (M). This covers codeowners, requirements-format, compile-time config, new PR pipeline and dependency-update config. Record it in a new ADR and the topic schema (`draft.via`, `draft.template`, `draft.validators`).
3. **Never let a model free-write CI, build or deploy files** (S, as a rule; M to enforce). Templates only; any agent edit to existing pipelines is a structured insert, validated by diff.
4. **Strengthen the checks the preview relies on** (M). `gates.pr-validation` (ADO `trigger:` matches anything), `style.enforced` (any mention of a tool name), `architecture.patterns` (any heading with "design" or "layout"). Add per-topic validators: parse, facts consistency, Judge rubric.
5. **Gate and route by ownership** (S/M). Show **Draft** as primary only on your team's repos or opted-in repos. Elsewhere, offer "Suggest to the owners". Check write permission and sign-in before drafting, not after review.
6. **Show risk and the PR body before opening** (S). A two-line risk strip on the review page, and a "Description as it will appear" preview, editable, in the apply sheet.
7. **Add hand-off to an existing coding agent or the local CLI as a first-class path** (M). Use it for environment-abstraction, lint baselining and CI work. Reconsider storing engineers' Copilot tokens server-side (ADR-0018) once this exists.
8. **Rewrite per-file reasons for reviewers, not the scorer** (S). Say what the file does for the repo; list satisfied checks separately. Applies to the spec's PR template too.
9. **Reshape batch drafting** (M). One reviewed template plus a variance list. PRs as the lead only in the lead's own team's repos; proposals routed to owners elsewhere. No batch for agent topics.
10. **Split `remedy` into `inputs` and `coverage`, and label buttons by outcome** (S). For example "Draft AGENTS.md · 1 file" or "Draft the pipeline · 2 steps stay yours". Reclassify `codeowners` as needing a confirm question.
11. **Fix the questions step** (S). No invented guesses; leave unsourced fields empty. Unconfirmed guesses become TODOs. Ask for confirmation on Propose with TODOs left.
12. **Team and admin visibility** (M). Team page: "in progress by <name>", PRs open, merged and declined with reasons. Admin: opt-in status, proposal volume and failures, usage, a kill switch per topic or definition version, an audit list of PRs via Footing. This needs server-side proposals (`localStorage` today).
13. **Fix the outside-repo flow** (S). Add "It's in use: confirm" (strategy-repo PR), separate from "won't adopt". Add a deep link to archive, and "Not mine: tell the owners".
14. **Make the prototype's wording and entry points consistent** (S):
    - "Your drafts" vs "In progress";
    - the Improve lens's disabled "Phase 3" Draft button vs the working repo button;
    - a draft action on the Home team card;
    - the ADO sign-in step shown despite OBO;
    - the dead **Download patch** / **Ask a teammate** buttons;
    - the broken `propose-apply-design.md` link.
15. **Make regeneration predictable** (S/M). Pin agent drafts to `(definition version, base SHA, answers, notes)`. On "Draft again", show what changed since the previous draft.
