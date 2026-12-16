# Spec: Agent tasks (Footing side)

Status: **Draft** · Port: `packages/agent-run-contract/src/client.ts` (`AgentRunClient`) ·
Tasks: `packages/agent-tasks` · Adapters: `packages/adapters/agent-run-http`, `agent-run-fake`

Implements the client half of [ADR-0007](../adr/0007-agent-work-through-async-agent-run-api.md), as
revised by [ADR-0018](../adr/0018-run-definition-and-owner-judge-direct-call.md). Footing has two agent
tasks (its definitions), **`footing-judge`** and **`footing-proposer`**, each versioned by its skill
(`footing-proposer@<skill version>`). Both are runs on the [Agent Run API](agent-run-api.md) with an owner
(`identity`): Judge is an Agent Plane run of the agent `footing`, persona `reader`; Propose a run with the author
persona. Footing validates what comes back. Footing makes no direct model call (owner direction 2026-12-09: agentic
and model work goes through Agent Plane, Sand and GitHub Copilot inference) and never imports pi.

## Port

```ts
// packages/agent-run-contract/src/client.ts
interface RunAnswer { run: AgentRun; retryAfterMs?: number }   // retryAfterMs from Retry-After while not terminal
export interface AgentRunClient {
  agents(): Promise<AgentSummary[]>;
  persona(agent: string, persona: string): Promise<RunPersona>;   // GET /v1/agents/{id}/personas/{persona}
  submit(req: AgentRunRequest, opts: { idempotencyKey: string }): Promise<RunAnswer>;
  get(runId: string, opts?: { waitSeconds?: number }): Promise<RunAnswer>;
  artifact(runId: string, name: string): Promise<{ bytes: Uint8Array; mediaType: string; sha256: string }>;
  cancel(runId: string): Promise<AgentRun>;
}
// waitForRun(client, runId, { clock, sleep, timeoutMs, cancelAtDeadline?, deadlineMarginMs?, wake?, wakeFallbackMs? })
// applies the polling rules of the spec. `resuming` is active (keep waiting). deadlineMarginMs: give up at the run's
// deadlineAt + margin instead of a local timeout. cancelAtDeadline: false leaves a run that is still going and
// answers its last state (the judge marks it stale). wake(run, ms): wait for a webhook instead of sleeping.
```

The port lives in the contract package, not in `packages/ports`: the contract imports nothing but zod (a
dependency rule enforces it), so the conformance suite that drives the port runs from another repo. Every refusal is
an `AgentRunError` with a contract code.

| Adapter | Use |
| --- | --- |
| `agent-run-http` | Any host over HTTP: Agent Plane's `/v1/runs` (agent-owned runs, build plan F3.1), a local host. Auth: none, `api-key`, or a bearer provider; `managedIdentityAuth(ctx, { audience, clientId })` gets the configured managed identity's app-only token for Agent Plane's audience (the POC uses `FOOTING_AGENT_PLANE_CLIENT_ID`, falling back to `FOOTING_ID_CLIENT_ID`; shared `@footing/managed-identity`). Checks artifact digests. Also the `bun run conformance` CLI. |
| `agent-run-fake` | Tests: an in-memory Agent Plane on an injected clock (queued, running, resuming, terminal by time; no sleeps): agents with run personas (input and output schemas, limits, models), Agent Plane's order of request checks, typed input checked against the persona, outputs set field by field (`outputs`, `missing`, `invalid`; `no_output` / `output_invalid`), resumes, idempotency, cancel, timeouts, callback hosts; `fakeRunServer` puts any `AgentRunClient` behind the HTTP API; `conformanceAgent` + `conformanceScript` answer the suite. |

There is no `agent-plane` adapter against Agent Plane's chat API: it would lose structured output, the
diff and clone at a SHA ([ADR-0018](../adr/0018-run-definition-and-owner-judge-direct-call.md), decision 1).

The direct model path (`ModelCallClient`, `model-call-openai`, `model-call-fake`) was removed on 2026-12-09: Judge
is a run like any other agent work.

## Tasks

`packages/agent-tasks` depends on `domain`, `ports` and the contract types. It builds requests from
domain inputs and parses results into domain types.

### Judge (`footing-judge`)

An Agent Plane run of the agent `footing` with persona `reader` (platform ADR 0013 R-8), owned by Footing
(`identity: service`): batch work no one person asked for. The run has a **typed input** only; the agent clones the
repository at the exact commit Footing assessed, in its sandbox and with its own identity, reads the rule pack, and
grades the files there. **Footing sends no file contents, no prompt, no rubric and no skill**: the rubric and the
grader live with the agent (in the pack it reads). One run grades every `agent-judgment` check of one pack that is not
in the cache. The persona's files (preamble, input and output schemas) are proposed in
[docs/agents/footing](../agents/footing/README.md).

| Request part | Value |
| --- | --- |
| `agent`, `persona` | `config.agent.judge.agent` / `.persona` (`footing` / `reader`) |
| `identity` | `{ mode: "service" }` |
| `input` | `{ rulePackId: "<pack id>@<version>", repoUrl, branch?, ref }`: `ref` is always the commit that was assessed (the snapshot's `commitSha`); no commit → no run (`judge_no_commit`) |
| `correlationId` | the assessment or snapshot id |
| `limits.timeoutSeconds` | `config.agent.judge.timeoutSeconds` (600); Agent Plane caps it at the persona's |
| `callback` | `{ url }` when `agent.judge.callback` is set ([webhooks](#webhooks)) |
| `metadata` | `purpose=judge`, `definition=footing-judge@<skill versions>`, `pack`, `repo-id`, `assessment-id` |

**Where the pack comes from.** The input names it: `rulePackRepo` (`agent.judge.rulePacks.repo`) and `rulePackRef`
(`agent.judge.rulePacks.tag` filled in, default `rulepacks/<id>/v<version>`). The agent reads `rulepacks/<id>/` from
that repository at that tag: one source of truth, pinned by the tag; every pack version Footing assesses with is
tagged ([rule packs](rule-packs.md#publishing)). The POC's config names Footing's own repository.

**Outputs** (R-13 subset; the agent sets each field with Agent Plane's output tools, which check it against the
persona's output schema, with up to 3 hints, then `no_output` / `output_invalid`):

| Field | |
| --- | --- |
| `commit` | the full SHA the agent graded |
| `rulePack` | `{ id, version, commit? }`: the pack it read (and the tag's commit) |
| `results[]` | per check `{ checkId, rubric: "<id>@<version>", criteria: [{ id, score (integer), rationale, quotes[] }], summary, suggestions[] }`; set again after each check, so a run that stops part way keeps what it graded |
| `summary` | optional, over the pack |

**Footing checks the outputs again** (`readOutputs`, `parseJudgment`): the commit is the one asked for (a prefix of 7
or more characters matches), the pack is `id@version` as asked, each result's rubric is the pack's, every criterion
exactly once, integer scores on the scale, and the **overall score recomputed from the weights** (never a model
total). A run that graded another commit or pack is not used at all (`judge_invalid_output`); a result that fails is
`unknown` (`judge_invalid_output`) and the other results of the run are kept. **Partial outputs:** Footing reads
`run.outputs` whatever the end, so a valid result of a run that failed, timed out or was cancelled is used; the
retry covers only the checks left. A run that **succeeded** without a check's result makes that check
`judge_invalid_output` (not retried). The judgment records the run (`run: { id, agent, persona }`), the model
(`run.model`, else `result.usage`, else `agent` / `footing/reader`), and the graded files' hashes from Footing's facts
(the engine's stale check).

**Cache.** Each valid judgment is stored under two keys:

- by commit: `sha256(footing-judge, agent/persona, pack@version, check, rubric@version, skill@version, repo,
  commit)`, looked up first;
- by content: the same with the graded files' hashes in place of the commit.

The facts already carry each graded file's hash at the commit (`files.content_ref`), so telling whether a graded file
changed costs nothing: a new commit that leaves the graded files alone is answered from the content key with no run;
a commit that changes one is judged again, and only the checks whose files changed are taken from the run. Re-judging
on every new commit would spend a run per push for unchanged files. Usage goes to `usage_records` (one row per run);
a Judge run creates no `agent_runs` row.

**Repository access.** The `footing` agent's identity clones every repository it judges, so it needs **read access to
every judged repository, on GitHub and on Azure DevOps** (and to the rule-pack repository, `agent.judge.rulePacks.repo`), and **the Sand
repository list must include those orgs**. For testing it is `footing-id`, the Footing service's own identity (decided
2026-12-09; a config value a deployment can split later). A repo the agent cannot clone fails the run, and
its checks read `unknown`. Local checkouts (`file://` URLs) cannot be judged by a remote host.

### Webhooks

Optional (`agent.judge.callback`); polling is the default and stays the fallback. Agent Plane POSTs a thin Standard
Webhooks body `{ id, status, updatedAt }` to `callback.url` on each change of a run's status, with an **app-only
Entra bearer token from its managed identity** for the audience registered with the callback (Footing's sign-in app,
`api://<clientId>`), and with Standard Webhooks headers (`webhook-id`, `webhook-timestamp`, `webhook-signature`:
`v1,` + base64 HMAC-SHA256 of `id.timestamp.body`, when the callback host has a `whsec_` secret).

**No open path** (decided 2026-12-09): `/hooks/*` is behind Easy Auth like every path but `/healthz` and `/v1/version`; nothing
is excluded and no ingress is opened. Easy Auth validates the token (issuer, audience, and `allowedApplications` when
set) and puts its claims in `X-MS-CLIENT-PRINCIPAL`; the server checks them again.

1. The server's `POST /hooks/agent-runs` (outside `/api`, a service and not a person) checks the caller first:
   Easy Auth's principal must be an app-only token (no `scp`) whose app id (`azp`, or `appid` in a v1 token) is in
   `allowedCallers` and that carries the app role `role` (default `Footing.Webhook`) in `roles`. No principal is
   `401`; another app, a person's token or no role is `403` (`serviceCallerFromHeaders` in `identity-easyauth`).
   The header is read only with `identity.kind: easyauth`, the same rule as for people; with the dev identity
   (local) it is never read and every caller is accepted, which refuses `NODE_ENV=production` (`devServiceCaller`).
2. With `secretRef` set it also checks the signature and the timestamp (5 minutes): a bad one is `401`. Without it
   the Entra token is the authentication. A body that is not a run is `400` (`verifyWebhook` in the contract,
   `handleRunWebhook` in `agent-tasks`). A deployment may use both.
3. It drops a repeat `webhook-id` (`204`); without a `webhook-id` (unsigned) the body's run, status and `updatedAt`
   stand in for it.
4. It reads the run from Agent Plane (`GET /v1/runs/{id}`, with the configured client identity's token); the body is a hint, never the
   truth. Agent Plane down → `503` (Agent Plane delivers again); not Footing's run → `204`, nothing kept.
5. It keeps a signal (`agent_run_signals`: `webhook-id`, run, status and `updatedAt` as read) and prunes signals
   older than 3 days.

The judge waiting in the assess process gives `waitForRun` a `wake(run, ms)` that reads the store every
`checkSeconds` and returns as soon as a signal is newer than the run as last read; then it polls. Without a signal
it polls after `fallbackPollSeconds` (300) anyway, so a lost delivery costs time, never a result.

### Propose (`footing-proposer`)

A proposal is two runs of the agent `footing` ([ADR-0018 amendment](../adr/0018-run-definition-and-owner-judge-direct-call.md#amendment-2026-12-11-an-engineers-draft-is-the-engineers-work)). Both carry the same owner, from
`config.agent.propose.owner`: `on-behalf-of` (default) → `{ mode: "on-behalf-of", subject: <engineer's Entra object
id> }`; `service` → `{ mode: "service" }`. A team agent's mode comes later and fits the same field and the same
`agent_runs` columns.

**Draft** (persona `config.agent.propose.persona`, default `author`; Git `read`, no pull request):

| Request part | Value |
| --- | --- |
| `input` | `{ rulePackId, rulePackRepo?, rulePackRef?, topic, repoUrl, branch?, ref, checks, suggestions, notes? }`: `ref` is the assessed commit (the default branch's head); `checks` are the finding: each check of the topic with `status`, `message` and `evidence` (JSON text, at most 2000 characters); `notes` are the engineer's, marked as such in the prompt |
| `output.schema` | `{ title, explanation, files: [{ path, reason, content }], stillToDo?, noChange? }`: `noChange` (`outside-repo`, `already-met`, `no-useful-change`) with `files: []` when the agent makes no change |
| `metadata` | `purpose=propose`, `definition=footing-proposer@<version>`, `correlationId`, `repo`, `topic`, `proposalId`, `requestedBy` |

After `succeeded` the server reads the base tree and each file at `ref` through the connector's `content.read` and
runs `checkProposal` (`@footing/rules`, the same checks as `footing propose`). An output with no files is a
`no_change` Draft: it shows the explanation and the reason, has nothing to apply, and opens the suggestion again (an
output with `noChange` and files is `invalid`). Files the path policy refuses (outside the topic's `proposalPaths`
when it has them, else CI definitions, CODEOWNERS, `.gitmodules` and unsafe paths) or without content are left out; each kept file must be a regular UTF-8 text file under 64 KiB with no
control characters, no secret-shaped text and a final new line; CODEOWNERS owners must come from the engineer's notes
or the current file; at most 20 files and 200 KiB. Footing computes the diff itself. A proposal with problems is
`invalid` and shows them; nothing from it can be applied.

**Apply** (persona `config.agent.propose.publishPersona`, default `publish`; Git `push-branch` with prefix `footing/`,
pull requests `draft`):

| Request part | Value |
| --- | --- |
| `input` | `{ repoUrl, base, branch: "<branchPrefix><topic>/<short-id>", title, body, trailer: "Generated-by: footing-proposer@<version>", files: [{ path, content }] }` |
| `output.schema` | `{ branch, commit, pullRequest: { url, number } }` |

Before the run the server checks that the approved files are unchanged at the default branch's head (else the
proposal is `stale`: draft again). After it, the server reads the pushed commit's tree and runs `checkPushedTree`:
the commit must change exactly the approved files, with the approved text. Otherwise the proposal is `mismatch` and
the page says to close the PR. The suggestion moves to `pr_open` with the engineer as assignee; PR tracking moves it
to `done` (merged) or `declined` (closed).

Footing never pushes, commits or opens a PR itself, holds no person's token and has no login flow: the engineer signs
in to Sand once (Copilot and GitHub) and connects GitHub in Switchboard.

## Orchestration in the server

Propose runs are long-running external calls, so the **server** owns them; the runner isn't involved
([ADR-0008](../adr/0008-stateless-runners-in-container-apps-jobs.md)).

- Table `agent_runs` (Propose only): `id` (also the idempotency key), `purpose` (`draft` \| `apply`), `proposal_id`,
  `owner_mode` (`on-behalf-of` \| `service`; a team agent later), `owner_subject?`, `agent`, `persona`, `definition`
  (`footing-proposer@<version>`), `external_run_id`, `status`, `submitted_at`, `next_poll_at`, `poll_count`,
  `deadline_at`, `output?`, `error_code?`, `error_message?`.
- **Judge runs:** on a cache miss the pack's run takes a slot in a bounded pool (`agent.concurrency.judge`,
  default 10), counts against the **daily run cap** (`agent.judge.dailyRunCap`, default 500 runs per UTC day, from
  `usage_records`; runs in flight count too), is submitted with a fresh idempotency key and waited for with
  `waitForRun` (long poll, then `Retry-After`; `resuming` counts as active). The pool lives in the assess process (the
  CLI the server's schedule starts), where checks are evaluated. The same checks at the same commit asked twice at
  once share one run. A run not ended by its `deadlineAt` (created + timeout; resumes do not move it) plus
  `agent.judge.staleMarginSeconds` (600) is **stale**: Agent Plane ends runs at their deadline, so this means a broken
  host. Footing stops waiting and leaves the run as it is (no cancel); its checks read `unknown` (`judge_stale`, with
  the run id) and the next assessment judges again. Outcomes that are not a judgment: `judge_not_configured`,
  `judge_no_commit`, `run_cap_reached`, `judge_invalid_output`, `judge_stale`, `judge_failed:<code>`; each makes the
  check `unknown`.
- **Judge again:** `footing assess --rejudge` skips the cache lookup for that assessment: every `agent-judgment` check
  that applies goes to a run, as on a miss, and the new judgments replace the cached ones under the same keys. The pool
  and the daily run cap apply as usual. It does not collect again (`--force` does; the two combine): an unchanged repo
  is judged on its stored facts, at the commit of its last snapshot. Use it to test the judge end to end, or after a
  change on the agent's side (its persona, its model) that the cache key does not hold.
- **Why a run count, not dollars:** GitHub Copilot inference has no per-call USD price, so a USD budget cannot be
  computed. A run count bounds the load on Agent Plane, Sand and Copilot directly. Usage (tokens, model, cost) is
  still recorded when a run reports it.
- **Submit (Propose):** when an engineer starts a proposal or applies one. Runs in flight are capped by
  `agent.concurrency.propose` (5; more wait as `queued`); drafts per repo per UTC day by
  `agent.propose.perRepoDailyLimit` (10). A proposal not applied expires after `agent.propose.expireDays` (14).
- **Poll loop (Propose):** every 2 s the server picks runs with `nextPollAt <= now`, calls `get`, and sets
  `nextPollAt` from `Retry-After` (fallback: back off ×1.5 from 2 s, cap 30 s). Footing doesn't use the
  contract's `?wait=` long poll. Local give-up at the run timeout + 120 s: cancel, mark `timeout`.
- **Retry:** a failed run (`error.retryable`: every run code but `cancelled`) is retried once with a new
  idempotency key, for the checks it left without a valid result; then those checks become `unknown`
  (`judge_invalid_output` after `no_output` / `output_invalid`, else `judge_failed:<code>`) or the proposal `failed`
  with the error shown to the engineer. A refused request (`invalid_input`, `unauthorized`, ...) is not retried; a
  stale run is not retried.
- **Webhooks:** optional for the judge ([webhooks](#webhooks)); the poll stays as the fallback.
- **Correlation:** Footing sets `metadata.correlationId` on every call and run; the host logs it and
  passes it to the sandbox as `RUN_CORRELATION_ID`.
- **Progress:** the improve lens shows queued / running / validating from `agent_runs` via SSE.

## Model and provider choice

Agent Plane picks the model: the agent `footing` runs on GitHub Copilot inference through Sand; Footing has no model
resource of its own (the Azure OpenAI account of the earlier plan was rejected on 2026-12-09). An on-behalf-of Draft
runs in the engineer's Sand context with the engineer's own inference; Footing never selects the model provider. Footing does not know the model before a run, so the judge's cache key
holds the agent and persona, not the model. A change of the persona's model for `judge` requires calibration to pass
first ([rule packs](rule-packs.md#calibration)).

## Skills

```
skills/
  agents-md-author/SKILL.md      draft or refresh AGENTS.md for this repo
  agents-md-grader/SKILL.md      grade an AGENTS.md against a rubric + detected facts
  codeowners-author/SKILL.md     draft CODEOWNERS from teams + contributors, flag uncertainty
```

Agent Skills format (frontmatter `name`, `description`; body with steps, constraints, output
expectations). A grader skill ships in the rule pack that uses it (`rulepacks/<pack>/skills/<name>/SKILL.md`, with a
`version` in the frontmatter), so a pack version pins its rubric and its grader together. Skills must:

- link to the topic content instead of repeating it
  ([ADR-0016](../adr/0016-skills-and-content-by-reference.md));
- work without Footing: in pi, Claude Code or Copilot locally, when `inputs/` doesn't exist, the skill
  discovers the facts itself;
- say what they won't do ("never invent owners; leave `# TODO(owner)` and list the gap");
- total ≤ 32 KiB inline and work when inlined into a prompt as one section (the platform's instruction
  limit).

Footing sends skills **inline** (pinned to the version in this repo) so the web flow and the CLI use
identical content. When a skills registry exists (Phase 5), requests switch to
`{ type: "registry", version }`.

Local use: `footing skill install` copies skills into the engineer's harness; `footing skill run
agents-md-author` runs `packages/agent-worker` in-process against the current repo with the engineer's
own provider (typically their GitHub Copilot seat). No Agent Run API involved.

## Cost and usage

Every run Footing submits gets a row in `usage_records` (run id, purpose, checks, repo); tokens, model and cost
are filled when the run reports `result.usage` (optional) and are null otherwise. The admin lens shows monthly
totals. `agent.judge.dailyRunCap` bounds the work Footing owns: when it's reached, new Judge runs wait until the next
UTC day (checks read `unknown`, `run_cap_reached`); cache hits, collection and deterministic assessment continue.
On-behalf-of runs are bounded by the per-repo proposal limit (10 per day).
