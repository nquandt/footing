# Guide: a rule pack for your team

A team can write its own rules for the repositories it owns: which files must exist, what they must say, and
what must not be in the repository. A rule pack holds these rules as data, so the team needs no Footing code.
This guide uses the example pack [`examples/rulepacks/agent-ready-team`](../../examples/rulepacks/agent-ready-team).

## Your pack or `footing-core`

`footing-core` gives the canonical level of every repository. It asks only what fits almost every repository, so
the numbers of all teams compare. Your pack holds your team's opinions. For example, the example pack requires
`ARCHITECTURE.md` at the root at its level 1; `footing-core` accepts architecture docs anywhere, at level 3. Both
are correct for their readers.

Put a rule in your pack when:

- it is your team's standard, not the company's;
- it fits your repositories but not all repositories;
- you want to try it before you propose it for `footing-core`.

## What the example pack checks

| Level | Check | Type |
| --- | --- | --- |
| 1 Briefed | `README.md`, `AGENTS.md` and `ARCHITECTURE.md` at the root, each 200 bytes or more | `file-exists` with `rootRequired` and `minBytes` |
| 2 Guarded | A `SECURITY.md` in one of the places GitHub reads | `file-exists` |
| 2 Guarded | The policy names a private channel (an advisory link or a security mailbox) | `file-content` |
| 2 Guarded | No personal agent settings are committed (`.claude/settings.local.json`, `CLAUDE.local.md`) | `file-exists` with `expect: absent` |
| Informs | No TODO, TBD or placeholder text in the root files | `file-content` with `expect: no-match` |

## Steps

1. Copy the example directory into your rule-pack repository, as `rulepacks/<your pack id>/`.
2. In `pack.yaml`, set `metadata.id`, `metadata.version` and `metadata.owners`. Protect the directory with
   `CODEOWNERS`, so that only the owners approve a change.
3. Change the checks. Keep each `id` stable; a check with a new meaning gets a new `id`.
4. Write a topic for each group of checks: what it is, why it helps, what good looks like, and how to do it
   yourself. The topic is the text of a suggestion and of a Draft. With `proposalPaths`, a Draft changes only those
   files.
5. Try the pack on a checkout. Use a config that names **only your pack**:

   ```yaml
   # team-pack.config.yaml
   store: { kind: sqlite, path: team-pack.db }
   rulepacks:
     paths: [rulepacks/agent-ready-team]
   ```

   ```sh
   bun run footing assess ../orders-service --config team-pack.config.yaml
   ```

   The output gives each check's result and reason, and the level.
6. Tag each version that you use: `rulepacks/<id>/v<version>`. Never move a tag; a change is a new version.

## How to write good checks

- **Use a deterministic check first.** `file-exists`, `file-content` and `fact` checks cost nothing and give the
  same result each time. Use `agent-judgment` only when a person would have to read and think, for example "do the
  commands in AGENTS.md match the build files". A judged check needs a rubric, a grader skill and calibration
  examples.
- **Make only the minimum `required`.** A required check holds the level. A check that only informs uses
  `required: false` and a `severity`.
- **A stub is not a file.** Use `minBytes` when a template left in place must not pass. Choose the limit from your
  real files: a short file with real commands is not a stub.
- **Scope stack-specific checks.** A check that reads `**/*.csproj` or a `tech.*` fact needs `appliesTo`, or it
  fails repositories that do not use that stack.
- **Give the reason.** Write `explain.fail` so a developer knows what to change without reading the pack.

## Add the pack to a deployment

Caution: Name the pack in `teams[].packs` when you add it to `rulepacks.paths`. A pack that no team names is a
canonical pack: it applies to every repository and its level can replace the `footing-core` level.

1. Preview the pack over the repositories that Footing already collected. The preview collects nothing and writes
   nothing:

   ```sh
   bun run footing pack preview rulepacks/agent-ready-team --team orders
   ```

   The output gives the level of each repository, and for each check how many repositories pass, warn, fail, do not
   apply or read unknown. A repository whose stored facts do not have a fact that the pack needs shows as "needs
   collection". Judged checks read unknown, because the preview starts no judge run.
2. Add the pack's directory to `rulepacks.paths`, and its id to the team's `packs`:

   ```yaml
   rulepacks:
     paths: [rulepacks/footing-core, rulepacks/agent-ready-team]
   teams:
     - id: orders
       name: Orders
       owners: ["@your-org/orders"]
       packs: [agent-ready-team]
   ```

   Footing refuses a config with a team pack that is not loaded, or with no canonical pack left.
3. Run `footing assess`. Footing evaluates the pack only for the repositories that the team owns: CODEOWNERS default
   owners or `repos` patterns. A repository that a team claimed in the web app, without CODEOWNERS or a pattern, does
   not get the team pack yet.

The result is the team's view. It is a `policy` assessment: it does not change the canonical level, the level
history or the suggestions (ADR-0015, ADR-0020 decision 6). `footing assess <path>` prints it after the canonical
result as `team view`, and the repository API (`GET /api/v1/repos/{id}`) gives it in `teamViews`.

## What is not built yet

- The web app does not show the team view yet.
- A team pack makes no suggestions and no Drafts yet.
- Team packs from a repository or a registry (ADR-0020): today the pack directory must be on the Footing host.
