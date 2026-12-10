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

The two schemas are `READER_INPUT_SCHEMA` and `READER_OUTPUT_SCHEMA` of `packages/agent-tasks/src/judge.ts`, written
out; a test fails if they differ. The output schema is in the portable subset (R-13): an object root,
`additionalProperties: false`, top-level fields `commit`, `rulePack`, `results`, `summary`, each set through Agent
Plane's output tools.

## Identity

For testing, the agent's environment identity is **footing-id** (client ID `16606612-91eb-4026-bd8b-098176f98601`),
the same managed identity the Footing service uses to call Agent Plane: no more identities can be added to the ADO
org (owner decision, 2026-12-09). It is a config value (`environments.<env>.entraAgentId` and the Sand identity it
maps to); a deployment can give the agent its own identity later (for example the work team's) without changing
Footing or the persona. That identity needs read access to every judged repository (GitHub and ADO), and those orgs
in Sand's repository list.

## Persona `reader`

`git: read`, `pullRequest: none`: it clones and reads; it cannot push or open a pull request. The rubric and the
grader skill are not in the request: the agent reads them from the rule pack (below). Footing still checks every
result (rubric id and version, each criterion once, integer scores on the scale) and recomputes the score from the
weights.

## Where the rule pack comes from

The input names the pack, `rulePackId: "<id>@<version>"`. The agent reads it from **Footing's repository at the tag
`rulepacks/<id>/v<version>`**, directory `rulepacks/<id>/` (`https://github.com/nquandt/footing`). One source of
truth: the pack Footing loads is the pack in its repo, and a tag pins a version. So:

- **Every pack version Footing assesses with must be tagged** `rulepacks/<id>/v<version>` on the commit whose
  `rulepacks/<id>/pack.yaml` has that version (release step; [rule packs](../../specs/rule-packs.md)).
- The agent echoes `rulePack: { id, version, commit? }` and each result's `rubric` (`<id>@<version>`); Footing throws
  away a run that graded another pack or commit, and a result graded with another rubric.
- The agent's identity needs read access to `nquandt/footing`.

Simpler options were rejected: sending the rubric and skill in the request (Agent Plane takes only the typed input),
a copy of the pack in the agents repo (two sources that drift), or a packs API on Footing (a new endpoint the agent
must authenticate to).

## Persona `author` (later)

`git: push-branch` (only `agent/footing/...`), `pullRequest: draft`; outputs `branch`, `pullRequestUrl`, `explanation`.
Proposed with Propose (F4), not here.
