# Spec: Agent Run API

Status: **Draft, aligned with Agent Plane** (2026-12-09) · Contract package:
[`packages/agent-run-contract`](../../packages/agent-run-contract) (zod schemas, the `AgentRunClient` port,
[`openapi.json`](../../packages/agent-run-contract/openapi.json) version 0.2.0, Standard Webhooks helpers, conformance
suite) · Adapters: `packages/adapters/agent-run-http`, `packages/adapters/agent-run-fake`

Implements [ADR-0007](../adr/0007-agent-work-through-async-agent-run-api.md), as revised by
[ADR-0018](../adr/0018-run-definition-and-owner-judge-direct-call.md). Generic: nothing here is specific to Footing.
**Agent Plane's typed runs are the reference** (platform ADR 0013 with amendments 4 to 8; Agent Plane `docs/api.md`,
`docs/runs.md`, its `/v1/openapi.json`; agentplane PRs 24 to 26). This contract matches them field for field: the
schemas, the statuses, the error codes and the order of the request checks. Where Agent Plane and this spec differ,
Agent Plane is right and this spec is a bug.

The first contract (a prompt, inline skills, an output schema, a workspace and connections in each request) is gone:
a **run persona** in the agent's registry file holds the instructions, the input schema, the output schema, the
limits and the Git and pull-request capabilities; the caller sends only the typed `input`.

## Interaction pattern

Asynchronous request-reply: poll (with an optional long poll), plus an optional thin signed webhook.

```mermaid
sequenceDiagram
  participant C as Client (Footing)
  participant A as Agent Plane
  participant S as Sand
  C->>A: POST /v1/runs (Idempotency-Key) {agent, persona, input}
  A-->>C: 202 run {status: queued} · Location · Retry-After
  A->>S: prompt (persona preamble + input), output tools
  S->>A: set_<field>(value) ... (each checked against the output schema)
  opt callback
    A-->>C: POST callback.url {id, status, updatedAt} (Standard Webhooks)
  end
  loop until terminal
    C->>A: GET /v1/runs/{id}?wait=25
    A-->>C: 200 run {status, outputs, missing, invalid} · Retry-After
  end
```

## Endpoints

| Method & path | Purpose |
| --- | --- |
| `GET /v1/agents` | `{ agents: [{ id, displayName?, description?, team?, personas: [{ id, kind: conversation \| run, description?, default? }], features?, limits?, defaultModel? }] }`. A service sees only the agents with run personas it may invoke. |
| `GET /v1/agents/{id}/personas/{persona}` | A run persona: `{ agent, id, kind: "run", description?, default?, inputSchema, outputSchema, limits: { timeoutSeconds, maxTurns?, hints? }, model?, models[] }`. Unknown → `404 not_found`. |
| `POST /v1/runs` | Create a run. `202` + the run + `Location` + `Retry-After`. |
| `GET /v1/runs/{id}` | The run. `Retry-After` while active. `?wait=<0–25>`: long poll, returns when the status changes or `wait` seconds pass. |
| `POST /v1/runs/{id}/cancel` | Cancel. `202` + the run; idempotent (a terminal run is answered as it is). |
| `GET /v1/runs/{id}/artifacts/{name}` | Artifact bytes, `Content-Type`, `Digest`. Agent Plane has no artifacts yet: `404 not_found`. |

Auth: `Authorization: Bearer <Entra access token>` (a service's app-only token for Agent Plane's audience; Footing:
`footing-id`). Errors are RFC 9457 problem+json with a `code` (below); `invalid_request` and `invalid_input` add
`errors: string[]`.

## Run request

```jsonc
{
  "agent": "footing",                       // from GET /v1/agents; unknown → 400 unknown_agent
  "persona": "reader",                      // a run persona; default: the agent's first; unknown → 400 invalid_request
  "input": {                                // checked against the persona's inputSchema → 400 invalid_input + errors
    "rulePackId": "footing-core@0.3.0-draft.1",
    "repoUrl": "https://github.com/contoso/api",
    "branch": "main",
    "ref": "9f1c2ab…"
  },
  "requestedBy": "user:<Entra object id>",  // optional, for the record; gives no credentials
  "correlationId": "asm_01J…",              // optional, ≤ 128; on every log line and the Sand label
  "metadata": { "purpose": "judge" },       // optional, ≤ 16 keys ^[a-z0-9][a-z0-9._-]{0,47}$, values ≤ 256; echoed
  "model": { "provider": "github-copilot", "name": "gpt-5-mini" },   // optional; the persona's model/models → else 400 model_not_allowed
  "limits": { "timeoutSeconds": 600, "maxTurns": 40 },                // optional; min(request, persona)
  "identity": { "mode": "service" },        // optional; any other mode → 400 unsupported_feature
  "callback": { "url": "https://footing.example.com/hooks/agent-runs" }  // optional; https, port 443, a host registered for the caller
}
```

The request is strict: an unknown field is `invalid_request`. Agent Plane checks in this order (the fake does the
same, through `parseRunRequest` and its own steps):

1. The fields of the first contract: `prompt` → `invalid_request`; `skills`, `output` → `unsupported_feature` (the
   persona holds them); `workspace`, `connections`, `mcpServers` → `unsupported_feature`.
2. The strict schema → `invalid_request` with `errors`; `identity.mode` other than `service` → `unsupported_feature`.
3. The agent → `unknown_agent`; the persona → `invalid_request`.
4. The input: missing → `invalid_input` (`errors: ["(input): required"]`); not matching the input schema →
   `invalid_input` with the problems.
5. The model → `model_not_allowed`. 6. The limits: the smaller of the request and the persona.
7. The callback: https, port 443, a registered host → else `invalid_request`.
8. Idempotency: `Idempotency-Key` (required); the same key with another request (hashed with the persona) →
   `409 idempotency_conflict`; the same request → the same run.

## Run resource

```jsonc
{
  "id": "run_01J…", "agent": "footing", "persona": "reader",
  "status": "running",            // queued | running | resuming | succeeded | failed | cancelled | timed_out
  "requestedBy": null, "correlationId": "asm_01J…", "metadata": { … }, "identity": { "mode": "service" },
  "input": { … },                 // echoed
  "model": "github-copilot/gpt-5-mini",       // optional
  "callback": { "url": "…" },                 // optional, echoed
  "limits": { "timeoutSeconds": 600, "maxTurns": 40, "hints": 3 },
  "createdAt": "…", "startedAt": "…", "updatedAt": "…", "finishedAt": null,
  "deadlineAt": "…",              // createdAt + timeoutSeconds; resumes do not move it
  "expiresAt": null,              // finishedAt + 7 days; null while active
  "resumes": 0,                   // ≤ 2
  "outputs": { "commit": "9f1c2ab…" },        // the fields set so far, each valid; kept whatever the end
  "missing": ["results"],         // required fields not set yet
  "invalid": [],                  // [{ field, problems[] }]: the last invalid set of a field
  "result": null,                 // succeeded only: { output (= outputs), text?, artifacts: [], usage? }
  "error": null                   // failed | cancelled | timed_out: { code, message, retryable }
}
```

`deadlineAt`, `expiresAt`, `resumes`, `outputs`, `missing` and `invalid` are always there. `error.retryable` is true
for every run code but `cancelled`.

**Outputs (R-13).** The persona's output schema has an object root, `additionalProperties: false` and at least one
property; field names `^[A-Za-z][A-Za-z0-9_]{0,59}$`. The agent sets each top-level field with an injected output
tool (`set_<field>`); a value that does not match is refused with the problems, as a hint. After at most `hints` (3)
hints with no new valid field, or at the end of the agent's turn with required fields missing, the run fails
(`output_invalid` / `no_output`). The fields already set stay in `outputs` (**partial outputs**): a caller may use
them after any end. Callers still check them (Footing does).

**Resume.** When the Sand prompt fails or is interrupted (no cancel, no limit) or the session is gone, Agent Plane
moves the run to `resuming` and sends a resume prompt that names the outputs set and missing; at most 2 resumes, then
`failed` with the last code. `resuming` is an active status: `waitForRun` keeps waiting.

**Stale (callers).** Agent Plane ends a run at `deadlineAt` (`timed_out`). A caller that still sees it active at
`deadlineAt` + a margin stops waiting and leaves it as it is (`waitForRun(…, { deadlineMarginMs, cancelAtDeadline:
false })`; Footing: `judge_stale` after `agent.judge.staleMarginSeconds`, default 600).

### Error codes

| Code | HTTP | When | Retryable |
| --- | --- | --- | --- |
| `invalid_request` | 400 | Schema violation (with `errors`), unknown persona, `prompt`, a bad callback | no |
| `invalid_input` | 400 | `input` missing or not matching the persona's input schema (with `errors`) | no |
| `unknown_agent` | 400 | The agent is not offered | no |
| `unsupported_feature` | 400 | `skills`, `output`, `workspace`, `connections`, `mcpServers`, an identity mode the host does not list (`identity.on-behalf-of`: Agent Plane 0.10.0) | no |
| `model_not_allowed` | 400 | A model the persona does not allow | no |
| `unauthorized` | 401 | No or bad token | no |
| `forbidden` | 403 | The caller may not invoke this agent | no |
| `not_found` | 404 | Unknown agent persona, run or artifact | no |
| `method_not_allowed` | 405 | | no |
| `idempotency_conflict` | 409 | Same key, another request | no |
| `unavailable` | 503 | Agent Plane or Sand not reachable | yes |
| `internal` | 500 | Platform fault | yes |
| run: `no_output` | | Required outputs missing at the end | yes |
| run: `output_invalid` | | Stuck after the hints | yes |
| run: `provider_error` | | The model or Sand failed (after the resumes) | yes |
| run: `timeout` | | `deadlineAt` reached (status `timed_out`) | yes |
| run: `cancelled` | | Cancelled (status `cancelled`) | no |
| run: `grant_required` | | A run for a person: the person has no grant of the calling service in Sand (also when revoked during the run) | yes |
| run: `login_required` | | A run for a person: no model login, or no Git login for a host of the repositories, in Sand | yes |
| run: `policy_required` | | A run for a person: the persona has no repository list (`repositories` in the registry) | no |
| run: `forbidden` | | A run for a person: Sand does not admit the person or the calling service | no |

The first contract's `connection_denied` and `workspace_setup_failed` are gone (no connections; a clone failure is
`provider_error`). `login_required` came back as a run error of a run for a person (Agent Plane 0.10.0).

## Webhooks

A request with `callback.url` gets a POST on each change of the run's status: Standard Webhooks headers
`webhook-id`, `webhook-timestamp`, `webhook-signature` (`v1,` + base64 HMAC-SHA256 of `<id>.<timestamp>.<body>`, keyed
with the base64 after `whsec_`; several space-separated signatures during a key rotation), and a thin body
`{ id, status, updatedAt }` (`RunWebhook` in the openapi `webhooks.runStatus`). Agent Plane sends each delivery with an
app-only Entra bearer token from its managed identity, for the audience registered with the callback. The receiver
authenticates the caller (Footing: through Easy Auth, then the app id and app role again), checks the signature and a
5-minute window when it has a secret (`verifyWebhook`), drops a repeat `webhook-id`, and reads the run with
`GET /v1/runs/{id}`: the body is a hint. A 2xx ends the retries. Polling stays the base: a lost delivery costs time, not the result. Footing's
receiver: [agent tasks](agent-tasks.md#webhooks).

## Polling rules (clients)

- Respect `Retry-After`. Without it: 2 s, ×1.5, cap 30 s. `?wait=` (≤ 25 s) long polls.
- Give up at `deadlineAt` + a margin (or a local timeout); leave the run (`cancelAtDeadline: false`) or cancel it.
- Never resubmit an active run; resubmit a retryable failure with a **new** idempotency key, for what is still
  missing.

## Retention

A run is kept until `expiresAt` (7 days after it ends). Clients copy what they need.

## Hosts

| Host | Notes |
| --- | --- |
| Agent Plane `/v1/runs` | The host. Agent `footing`, run persona `reader` for the judge (`git: read`, `pullRequest: none`); later `author` (`git: push-branch`, `pullRequest: draft`). Footing calls it with the configured managed identity (the POC uses `footing-agentplane-id`, falling back to `footing-id`). Proposed registry entry: [docs/agents/footing](../agents/footing/README.md). |
| `agent-run-fake` | Tests: Agent Plane's behaviour in memory, on an injected clock. |
| `agent-run-local` | `footing judge`/`propose` on a developer's computer: the runs in process, the GitHub Copilot CLI as the agent ([local runs](local-runs.md)). |

The POC host ([agent-host](agent-host.md)) and the on-behalf-of mode are not in this contract any more.

## Conformance suite

`@footing/agent-run-contract/conformance` (`runConformance(client, options)`) drives any `AgentRunClient`: in-process
against `agent-run-fake` in Footing's tests, and over HTTP against any host through `agent-run-http`. It returns a
report (scenarios and a feature matrix) instead of throwing, so it runs under any test runner. It runs the agent
`conformance`, run persona `sum`: input `{ numbers: integer[1..20] }`, outputs `{ sum: integer, explanation: string
≤ 500 }` (`CONFORMANCE_INPUT_SCHEMA`, `CONFORMANCE_OUTPUT_SCHEMA`). Each run carries `metadata.scenario`
(`run`, `idempotency`, `cancel`, `probe`).

| # | Scenario | Required |
| --- | --- | --- |
| 1 | `GET /v1/agents` lists the run persona; `GET /v1/agents/{id}/personas/{persona}` gives the suite's schemas. | yes |
| 2 | A typed run (`{ numbers: [3, 4, 5, 7] }`) succeeds; `outputs`, `missing`, `invalid` in every state seen; `deadlineAt`, `expiresAt` (null while active, end + 7 days after), the echoes; `result.output` = `outputs`, valid. | yes |
| 3 | The sum is right (19): a real agent. | no |
| 4 | `unknown_agent`; an unknown persona → `invalid_request`; a missing and a wrong input → `invalid_input` with `errors`; an unknown run → `not_found`. | yes |
| 5 | The same key and request → the same run; another request → `idempotency_conflict`. | yes |
| 6 | Cancel (twice) → `cancelled` (`error.code: cancelled`, no `result`); `outputs`, `missing`, `invalid` still there. | yes |
| 7 | `?wait=` long poll answers a run. | no |

Features (`input.schema`, `output.schema`, `output.partial`, `identity.service`, `wait`, `callback`, `resume`) are
reported as advertised, not advertised or unknown.

### Registering the suite's agent

[`packages/agent-run-contract/conformance/registry`](../../packages/agent-run-contract/conformance/registry) holds the
registry files in Agent Plane's format: `agents/conformance.yaml` (persona `sum`, limits 600 s, 10 turns, 3 hints) and
`agents/conformance/sum/{preamble.md, input.schema.json, output.schema.json}`. A test in Footing checks that the
schema files are the constants. Copy them into the registry Agent Plane loads (`AGENTPLANE_REGISTRY`), with your own
ids for `invoke` (the suite's caller) and `environments`.

### Running it

```sh
AGENT_RUN_TOKEN=… bun run conformance --base-url <url>   # --agent conformance --persona sum by default
#   --token-env NAME     the variable with the bearer token (default AGENT_RUN_TOKEN; unset = no header)
#   --header "k: v"      extra headers (repeatable), e.g. Agent Plane's dev sign-in
#   --requested-by user:<id>  --wait <0-25>  --run-timeout <s>  --json
```

The token is read from the environment, never from the command line, and never printed. Exit 0 when every required
scenario passes, 1 when one fails, 2 for a usage error.

### In Agent Plane's CI

Two ways; both keep the contract change explicit on Agent Plane's side:

- **Pinned (recommended).** Check out Footing at a pinned commit and run the CLI against an Agent Plane started with
  the suite's registry. A contract change reaches Agent Plane only when Agent Plane moves the pin.

  ```yaml
    conformance:
      runs-on: ubuntu-latest
      steps:
        - uses: actions/checkout@v7
        - uses: actions/checkout@v7
          with:
            repository: nquandt/footing
            ref: <pinned footing commit>
            path: .footing
            token: ${{ secrets.FOOTING_READ_TOKEN }}   # read-only
        - uses: oven-sh/setup-bun@v2
        - run: bun install --frozen-lockfile
        - run: bun install --frozen-lockfile
          working-directory: .footing
        - run: cp -r .footing/packages/agent-run-contract/conformance/registry/agents/. <test registry>/agents/
        - name: Agent Plane on a fake Sand, dev sign-in
          run: AGENTPLANE_DEV_AUTH=1 AGENTPLANE_FAKE_SAND=1 AGENTPLANE_REGISTRY=<test registry> bun src/main.ts serve &
        - run: >
            bun run conformance --base-url http://127.0.0.1:<port>
            --header "<Agent Plane's dev sign-in header for a service in the agent's invoke list>"
          working-directory: .footing
  ```

  The fake Sand must play the agent for scenarios 2 and 6: for a run of `conformance`/`sum` (Sand label
  `agentplane.meta.scenario`), set `sum` and `explanation` through the run's output tools (`set_sum`,
  `set_explanation`), and keep a `cancel` run going until it is cancelled, as `conformanceScript` in
  `agent-run-fake` does. Without that, scenarios 1, 4 and 5 still run, and 2 and 6 fail with `no_output`. Against a
  non-prod deployment with a real Sand and model, the same command runs with an Entra token in `AGENT_RUN_TOKEN`
  and no fake; scenario 3 then checks the sum.
- **Vendored.** Copy `packages/agent-run-contract` at a pinned commit (it imports only zod; a dependency rule
  enforces it) and call `runConformance(client, { clock, sleep })` from Agent Plane's own tests with its own HTTP
  client or an in-process client.
