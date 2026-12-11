# ADR-0015: Results are visible to everyone; scoring is canonical; policy tunes nudges, not scores

- Status: Proposed
- Date: 2026-12-07

## Context

Principles: "visibility, not a leaderboard", "opt-in and tunable", "no noise". Open question: should
team results be visible to everyone? If teams can switch checks off and that changes their level,
company-wide numbers stop being comparable.

## Decision

- **Visibility default: open.** Every signed-in employee sees inventory, levels and check results for
  every repo and team. (*Amended 2026-12-10:* every person with a Footing role; signing in alone gives none,
  [ADR-0010](0010-entra-id-identity-port.md).) A deployment setting (`visibility.teamResults: open | team-and-leadership`) can
  restrict team and repo detail; company aggregates stay open.
- **No rankings.** The UI never orders teams by score, never shows "bottom N", and never shows
  per-person metrics. Team views highlight *what worked* ("teams at level 2 used these skills") with
  links to those teams' contacts.
- **Canonical scoring.** Every repo is assessed against the active rule pack with default thresholds
  (or the archetype default). That result is what company and team rollups use.
- **Policy is a presentation and nudge layer.** Org, team and repo policies can: hide or snooze
  suggestions, mark a check "won't adopt" with a reason, set cadence and notification preferences, opt
  in to features (improve flow, maintenance bot), and tune thresholds. Tuned thresholds produce a
  second, team-facing evaluation ("by your team's settings"), shown alongside, never instead of, the
  canonical one.
- **"Won't adopt" is a valid, visible outcome**, recorded with its reason, and doesn't generate
  nudges.

## Consequences

- Company numbers are comparable across teams and over time (within a rule pack version).
- Teams keep control of what they're asked to do.
- Two evaluations per repo when a team tunes thresholds. Cheap: same facts, different parameters.

## Alternatives considered

- **Policy changes the score:** comparability lost; incentive to switch off checks.
- **Restricted visibility by default:** contradicts learning from teams that are further along.
