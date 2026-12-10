# ADR-0008: Stateless runners in Container Apps Jobs, fed by a queue

- Status: Proposed
- Date: 2026-12-07 (revised 2026-12-08: agent work moved to the Agent Run API; revised 2026-12-08 by [ADR-0018](0018-run-definition-and-owner-judge-direct-call.md): Judge is a model call from the server; amended 2026-12-09: Judge is an Agent Plane run, see ADR-0018's amendment)

## Context

Collection and deterministic assessment of 1,000+ repos is bursty and sometimes needs a shallow clone.
The server must stay the single SQLite writer ([ADR-0003](0003-sqlite-single-writer-with-litestream.md)).
Propose runs on the Agent Run API, and Judge is a direct model call from the server; neither runs in the
runner ([ADR-0007](0007-agent-work-through-async-agent-run-api.md),
[ADR-0018](0018-run-definition-and-owner-judge-direct-call.md)).

## Decision

- Work is described as typed **jobs**, persisted in the server database (`jobs` table) as the source
  of truth for status, retries and dedupe.
- **Runner jobs** (`collect`, `assess`) run in `footing-runner`, an **Azure Container Apps Job**,
  event-triggered by the KEDA `azure-queue` scaler, 0..N parallel executions, one message per execution.
- **Server jobs** run in the server process: `discover` (cheap, API-only), judge model calls
  (`ModelCallClient`, concurrency 10), `agent-run` orchestration for Propose (submit to the Agent Run
  API, poll, validate, persist; [agent-tasks](../specs/agent-tasks.md#orchestration-in-the-server)),
  `reconcile-prs`, retention.
- The dispatcher puts a small message (`{jobId, kind}`) on a **`WorkQueue`** port:
  `queue-inprocess` for local dev and tests (runner code invoked as a subprocess), `queue-azure-storage`
  in Azure (Storage queue `footing-jobs`).
- A runner execution claims its job (`POST /internal/jobs/{id}:claim`), gets a short-lived **job
  token** plus read-only, single-repo SCM credentials, does the work in a temp dir, posts results back,
  and exits. It holds no model keys and no write credentials.
- Jobs are idempotent: results are keyed by `(jobId, attempt)`; the server rejects stale attempts.
- Concurrency and per-connection rate budgets are enforced by the dispatcher, not the runner, so one
  org's API quota can't be exhausted by parallel runners.

## Consequences

- Runners scale out without touching the database; a crashed runner just means a retry.
- Runners are plain deterministic code: no LLM, no prompt-injection surface.
- Agent runs are waited on by polling from the server, which adds a few seconds of latency and keeps
  the runner simple.
- Two hops (server → queue → runner → server) for collection. Fine for batch work.

## Alternatives considered

- **All work in the server process:** clones and analysis would share the process that owns the
  database and write credentials, and couldn't scale.
- **Server starts job executions via the ARM API:** needs broader RBAC for the server identity and
  reimplements what the KEDA queue trigger already does.
- **Runner also polls agent runs:** a runner execution would sit idle for minutes while it polls;
  the server's poll loop is cheaper.
