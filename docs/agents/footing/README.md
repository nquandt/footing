# The agent `footing` (proposed)

Footing's judge is a run of the agent `footing`, persona `reader`, on Agent Plane (platform ADR 0013,
[agent tasks](../../specs/agent-tasks.md#judge-footing-judge)). This folder is Footing's proposal for its registry
entry, for review here and then registration in the platform's `agents` repository:

| File | Goes to (agents repo) |
| --- | --- |
| [`footing.yaml`](footing.yaml) | `agents/footing.yaml` |
| [`reader/preamble.md`](reader/preamble.md) | `agents/footing/reader/preamble.md` (the persona's reviewed instructions) |
| [`reader/input.schema.json`](reader/input.schema.json) | `agents/footing/reader/input.schema.json` |
| [`reader/output.schema.json`](reader/output.schema.json) | `agents/footing/reader/output.schema.json` |
| [`author/preamble.md`](author/preamble.md) | `agents/footing/author/preamble.md` |
| [`author/input.schema.json`](author/input.schema.json) | `agents/footing/author/input.schema.json` |
| [`author/output.schema.json`](author/output.schema.json) | `agents/footing/author/output.schema.json` |

Keep the two copies the same: a change here goes to the agents repository in the same change (and back).

The two schemas are `READER_INPUT_SCHEMA` and `READER_OUTPUT_SCHEMA` of `packages/agent-tasks/src/judge.ts`, written
out; a test fails if they differ. The output schema is in the portable subset (R-13): an object root,
`additionalProperties: false`, top-level fields `commit`, `rulePack`, `results`, `summary`, each set through Agent
Plane's output tools.

## Identity

For testing, the agent's environment identity is **footing-id** (its client ID goes in `entraAgentId`),
the same managed identity the Footing service uses to call Agent Plane: no more identities can be added to the ADO
org (decided 2026-12-09). It is a config value (`environments.<env>.entraAgentId` and the Sand identity it
maps to); a deployment can give the agent its own identity later (for example a team's shared identity) without changing
Footing or the persona. That identity needs read access to every judged repository (GitHub and ADO) and to the
rule-pack repository, and those orgs in Sand's repository list. Decided 2026-12-09 for other deployments: the
judge runs as one shared identity (footing-id style), and Sand denies every sandbox Agent Plane's audience
(`tokenAudienceDeny`), so a sandbox of that identity cannot start runs as the Footing service
([deploy](../../deploy.md#identities)).

## Persona `author`

Applies one practice (a topic of a rule pack) to one repository as a change for review. `git: read`,
`pullRequest: none`: it edits its copy and sets `title`, `explanation`, `files` and `stillToDo`; it never commits,
pushes or opens a pull request. `footing propose` runs it locally and commits the listed files on a new branch
([local runs](../../specs/local-runs.md), [ADR-0022](../../adr/0022-local-judge-and-propose.md)). The CLI embeds this
folder (`bun run embed` after a change here).

## Persona `reader`

`git: read`, `pullRequest: none`: it clones and reads; it cannot push or open a pull request. The rubric and the
grader skill are not in the request: the agent reads them from the rule pack (below). Footing still checks every
result (rubric id and version, each criterion once, integer scores on the scale) and recomputes the score from the
weights.

## Where the rule pack comes from

The input names the pack, `rulePackId: "<id>@<version>"`, and where it is: `rulePackRepo` (the https URL of the
repository that holds `rulepacks/<id>/`) and `rulePackRef` (the tag that pins the version). Footing sets both from
its config (`agent.judge.rulePacks.repo`, and `.tag`, default `rulepacks/{id}/v{version}`;
[configuration](../../specs/configuration.md)), so the persona names no repository and another organization's
Footing uses the same persona with its own rule-pack repository. The POC's config names this repository,
`https://github.com/nquandt/footing`. One source of truth: the pack Footing loads is the pack in that repository, and
a tag pins a version. So:

- **Every pack version Footing assesses with must be tagged** (`rulepacks/<id>/v<version>` by default) on the commit
  whose `rulepacks/<id>/pack.yaml` has that version (release step; [rule packs](../../specs/rule-packs.md)).
- The agent echoes `rulePack: { id, version, commit? }` and each result's `rubric` (`<id>@<version>`); Footing throws
  away a run that graded another pack or commit, and a result graded with another rubric.
- The agent's identity needs read access to the rule-pack repository.
- Both fields are optional in the input schema, so the persona accepts the input of a Footing that does not send
  them yet (0.1.3 and earlier); for that input only, the preamble falls back to the POC's repository. Remove the
  fallback once no such Footing runs.

Simpler options were rejected: sending the rubric and skill in the request (Agent Plane takes only the typed input),
a copy of the pack in the agents repo (two sources that drift), or a packs API on Footing (a new endpoint the agent
must authenticate to).

## Persona `author` (later)

`git: push-branch` (only `agent/footing/...`), `pullRequest: draft`; outputs `branch`, `pullRequestUrl`, `explanation`.
Proposed with Propose (F4), not here.
