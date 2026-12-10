# Spec: Opt-in maintenance bot (future)

Status: **Sketch** · Phase 5+

From the brief's "Future option". Written now so earlier phases leave room for it; nothing here is
built before Phase 5.

## What already exists by then

- Suggestions with a full state machine, including `declined` and `wont_adopt` that never reopen on
  their own ([domain model](../specs/domain-model.md#suggestionstate)).
- Proposals drafted by skills and applied as PRs by the contributor identity
  ([improve flow](improve-flow.md)).
- Team policy with `features.maintenanceBot` and a cadence ([configuration](configuration.md)).

The bot is a **scheduler over the improve flow with no human in the drafting step**, so it reuses all of
it. That's why the noise rules below are strict.

## Additions

- **Guideline items:** rule-pack topics marked `botEligible: true` (only `local` topics whose skills are
  deterministic or highly constrained, e.g. "add link to shared guidance in AGENTS.md").
- **Bot run:** per opted-in team, on its cadence: pick at most **one** open, bot-eligible suggestion per
  repo (oldest first), draft, and open **one** PR in **service mode**, naming the team policy that
  enabled it ([ADR-0013](../adr/0013-change-request-identity-user-and-service.md)). Mark it `pr_open`.
- **Self-check before opening:** the proposal's explanation must be complete (all PR template fields
  filled), patch within per-topic limits, and the grader (where one exists) must score the result as
  pass. Otherwise the run skips the item and records why. "If we can't explain it, it doesn't ship."
- **Back-off:** if a team leaves two bot PRs unmerged for more than one cadence period, the bot pauses
  for that team and tells them once.

## Open questions

Default cadence and PR size (brief), and whether bot PRs can bundle several small items of the same
topic family. Tracked in [open questions](../open-questions.md).
