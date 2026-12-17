# Footing screens: Understand and Improve (2026-12-17)

The owner agreed this draft on 2026-12-17 as the target of the Footing web UI revamp. Do not edit these files.
When the design changes, add a new dated folder next to this one, with a "Changes" list in its README.

## Contents

- `Main.dc.html`: **Understand**, one repository. The repository list of a team on the left. On the right, the health
  per rule pack (level 0 to 4, pass, open, set aside), then the checks of one pack. The filter is Open, Pass or Set aside.
  An open check expands to its evidence, the reason it matters (with a link to the guide), and three actions:
  Draft a fix, Snooze 30 days, Won't adopt (with a reason).
- `Improve.dc.html`: **Improve**, one practice. The practices on the left, with the most repositories that need
  them first. On the right, a table of the repositories that need the practice (team, evidence, state), with a
  check box on each row and the same three actions on each row and for all selected rows. Each Draft is one pull
  request for each repository. Below, the set-aside repositories with their reason and a Reopen button.
- `canvas.json`: the design canvas index. The `.dc.html` files need the canvas runtime to render. You can read them
  as HTML for the exact sizes, colours, words and sample data.

The navigation has two paths, Understand and Improve, then Guide and CLI. A search box finds a repository or a practice.
Colours are the current tokens of `apps/web/src/ui/styles.css` (light). All names in the set are placeholders.

## What the build changes

1. Understand replaces Home, Organization and Repos as the entry: organization, then team, then repository.
2. Snooze 30 days and Won't adopt are on every open finding, also on the repository page (today: only in Improve).
3. Improve groups by practice and acts on many repositories at once.
4. The web app keeps TanStack Query and Router, with no page reload on a page change.
