# Spec: Assessment pipeline

Status: **Draft** · Packages: `packages/rules`, `apps/runner`, `apps/server`

How a repo goes from "discovered" to "scored with suggestions".

## Jobs

| Job | Trigger | Runs in | Output |
| --- | --- | --- | --- |
| `discover` | schedule (default daily per connection), admin action, `installation_repositories` webhook | server | Namespace + Repository upserts; `collect` jobs for new/changed repos |
| `collect` | new repo, `pushedAt` changed, push webhook (debounced 15 min), missing facts, weekly refresh | runner | Snapshot + facts |
| `assess` | snapshot complete, rule pack activated, policy changed (policy evaluation only) | runner | Assessment + check results (deterministic); judgment cache misses reported to the server |
| `judge` | an `agent-judgment` check with no cache hit | assess process (an Agent Plane run per pack and commit through `AgentRunClient`, bounded pool, daily run cap) | judgment result; then the server finalizes the assessment |
| `agent-run: propose` | engineer action in the improve lens | server (submits to the Agent Run API, polls) | validated proposal patch |
| `reconcile-prs` | every 6 h | server | ChangeRequest states |

Dedupe key per job: `(kind, repoId, inputs digest)`. A newer `collect` for the same repo supersedes a
queued one.

## Collect

Content and history come from a shallow clone; the API is for discovery and platform facts
([ADR-0019](../adr/0019-collect-content-from-a-clone.md)).

1. Claim job; receive repo, connection, read-only clone/API credentials.
2. **Change detection** (no API calls). Collect when the repo is new, `--force` is given, the last snapshot
   lacks a fact the active pack reads (or has an older fact catalog), its weekly refresh is due, its
   `pushedAt` changed since the last collect, or its default branch head (`git ls-remote`) differs from the
   last snapshot's commit. Otherwise the job is `skipped`: the stored facts are assessed again, nothing is
   fetched. `agent-judgment` checks read the judgment cache in both cases; `--rejudge` skips it and starts a judge
   run ([agent tasks](agent-tasks.md#judge-footing-judge)). Refreshes are spread over the week: each repo's slot is
   a stable hash of its key modulo `collect.refreshDays`.
3. Connector `collectPlatformFacts` (API, inside the connection's budget; ETags make an unchanged repo a 304).
4. Build `FileSource`:
   - **clone** (default, connectors with `clone`): `git clone --depth 1 --single-branch --branch <b>
     --filter=blob:limit=512k --no-tags` into a fresh directory under the OS temp dir; regular files under
     the blob limit are checked out (no symlinks, submodules, LFS or hooks), larger ones are in the tree with
     no content. Analyzers read through the path guard. `git log -1` gives the head commit, so
     `activity.recent-change` needs no extra fetch. History (`git fetch --shallow-since=<window>
     --filter=blob:none`) only when a check declares `historyWindowDays`. An empty repo is not cloned:
     its tree is empty, so file facts say "absent", as on the API path. Azure DevOps refuses
     `blob:limit` (HTTP 400): its clones are `--depth 1` with no filter, and files over the limit are left
     out of the checkout all the same. The directory is deleted when the job ends, also on failure.
   - **API** (connectors without `clone`, `collect.mode: api`, or a repo over `collect.maxRepoBytes` from
     discovery, which is reported): API tree + lazy blob reads.
5. Run analyzers in dependency order. Paths requested: union of analyzer `wantsPaths` and rule pack
   `files.present` patterns / judgment `files`.
6. Store the snapshot. Large file contents go to the blob store by hash.
7. Record the job (`collect_jobs`): status (`collected`, `skipped`, `deferred`, `failed`), reason, mode, API
   calls (and 304s), git requests, bytes fetched, duration. `footing assess` prints the totals:

   ```text
   summary: 1 assessed, 1 skipped (unchanged), 0 deferred, 0 failed · API calls 1 (304: 1) · git requests 3 · 0.0 MB · 0.1 s
   ```

Budget: each connection's `ctx.http` keeps 20% headroom of the platform limit, at most 20 requests in flight
and 600 a minute. When it is spent the job is `deferred` with a not-before time (the CLI prints `deferred
until <time>` and goes on with other repos and connections); nothing sleeps. Clones have their own limit,
`collect.concurrentClones` per connection (default 4).

## Assess

1. Load the active rule pack version (cached by digest) and the snapshot facts.
2. Check required facts; if missing, enqueue `collect` with `reason=missing_facts` and stop.
3. Topologically sort checks by `dependsOn`; evaluate deterministic checks in-process.
4. For `agent-judgment` checks, compute
   `cacheKey = sha256(rubric@version, skill@version, provider/model, file hashes, relevant fact values)`.
   Cache hit → reuse. Miss → the server makes a judge call; the check is `pending` until it's done.
5. When all checks are final: compute levels, write the canonical Assessment, derive suggestions.
6. If the repo's team has threshold overrides, evaluate again with policy parameters and store as
   `evaluation: policy` ([ADR-0015](../adr/0015-visibility-and-canonical-scoring.md)).

## Judge

An Agent Plane run of the agent `footing`, persona `reader` (agent task `footing-judge`, owned by Footing), on
GitHub Copilot inference ([ADR-0018](../adr/0018-run-definition-and-owner-judge-direct-call.md), amended
2026-12-09). Built and validated by `packages/agent-tasks` ([agent tasks](agent-tasks.md#judge-footing-judge)).
Input: the typed run input `{ rulePackId, repoUrl, branch, ref }` (the agent clones the repo at the assessed commit;
Footing sends no file contents), the rubrics, selected facts and the grader skills. One run per pack; output per
check id.
Output (validated):

```ts
{
  criteria: { id: string; score: number; rationale: string; quotes?: string[] }[];
  overall: number;            // computed by engine from weights, not trusted from the model
  summary: string;            // 1–3 sentences, shown on the repo page
  suggestions: string[];      // concrete edits, fed to the author skill if the team proposes a fix
}
```

The engine recomputes `overall` from per-criterion scores and weights. A call that fails, or output that
fails validation, is retried once, then the check is `unknown` with reason `judge_invalid_output` or
the call's error code.

## Suggestions

For every topic, collect its checks' results. If any check that has the topic is `fail` (or `warn` with
`suggestOnWarn: true`), the topic has an open opportunity. Upsert one Suggestion per (repo, topic),
honoring existing state ([domain model](domain-model.md#suggestionstate)). If all the topic's checks pass
and the suggestion is `open`, move it to `resolved`.

Built (`deriveSuggestions` in `packages/domain`, `recordSuggestions` in `packages/rules`, called by `footing
assess` in the unit of work that writes the assessments, also when an unchanged repo is assessed again):

- "Pass" means every check of the topic is `pass`, `not_applicable` or a `warn` that does not count. An
  `unknown` or `error` result changes no state: Footing cannot tell.
- A snoozed suggestion resolves like an open one (a snooze only hides it for a while).
- `checkIds` and `lastSeenAssessmentId` follow each assessment that still sees the opportunity; the state a
  person chose (snoozed, won't adopt, declined) and the proposal states are kept.
- A `resolved` or `done` suggestion whose topic fails again opens again, with the same id: one per (repo, topic).
- A stored suggestion whose topic no loaded pack has resolves with reason `topic_retired`, unless it is finished.
- Each state change is an `AuditEvent` with actor `footing` and action `suggestion.state`.

## Rollups

Computed by the server on read, cached per pack version:

- **Company:** repos per level per category, % at each level, trend (one point per week, from the last
  canonical assessment that week). Archived and disabled repos are excluded by default, with a toggle.
- **Team:** same, for repos whose resolved owner is that team. `inferred` owners count under the team
  but are flagged; `unowned` repos form their own bucket.
- **Repo:** latest canonical assessment, policy evaluation if any, check history.

Trend charts draw a marker when the active rule pack changes, because a new pack can move many repos at
once without anything changing in the repos.
