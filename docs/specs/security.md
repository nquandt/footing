# Spec: Security

Status: **Draft**

## Assets and trust boundaries

| Asset | Where | Protection |
| --- | --- | --- |
| GitHub App private keys (reader, contributor) | Key Vault | Server MI only; runner and agent sandboxes never get them |
| ADO access | managed identity / SP; Entra OBO for user mode | Reader for collection; contributor principal and OBO used only by the server apply path |
| GitHub user tokens (contributor app, user mode) | Footing DB, envelope-encrypted (key in Key Vault) | Refresh tokens only; revocable by the user; deleted when unused for 90 days |
| Agent host PATs (GitHub, ADO; read-only) | Key Vault → agent host → sandbox bootstrap only | Org allowlist; removed from the sandbox before the agent starts; rotated every 90 days |
| Engineers' Copilot tokens (on-behalf-of Propose) | Agent host DB, envelope-encrypted (key `agent-host-login-key` in Key Vault) | Linked by the engineer through a device flow; never in the sandbox env beyond the model provider setting for a run that engineer owns; never used for Git; deleted when unlinked or unused for 90 days ([ADR-0018](../adr/0018-run-definition-and-owner-judge-direct-call.md)) |
| Agent Plane access (Judge, service runs) | Server and assess process: configured managed identity (`agentPlaneIdentityId`, POC `footing-agentplane-id`; falls back to `footing-id`), app-only token for Agent Plane's audience; no key | Daily run cap (`agent.judge.dailyRunCap`); inference is the agent's Copilot login on the platform, never held by Footing |
| SQLite DB + Litestream replica | server local disk, Blob | Storage account: no public blob access, MI auth |
| Deploy source tokens | DB, hashed (argon2id) | Shown once |
| Repo contents | runner and sandbox temp dirs, blob store (only judged files, patches) | Deleted at job / run end; blobs retained per policy |

Untrusted inputs: **repo contents** (any file can contain instructions aimed at an agent), webhook and
deploy event payloads, connector API responses, LLM output.

## Threats and controls

| Threat | Control |
| --- | --- |
| **Prompt injection from repo files** steers the agent to exfiltrate secrets or write malicious changes | Judge runs as the agent `footing` (persona `reader`) with read-only access to the repo it grades; the repo text is marked as data, the output is checked against the schema and the scores recomputed by Footing. Agents (Propose) run only in agent sandboxes, with read-only repo access and no write credentials; the PAT is gone before the agent starts; tools are path-guarded to the workspace with no shell or network; context files in the target repo are not auto-loaded; Footing validates patches independently (allowed paths, size, applies to base); patches are always human-reviewed before a PR; diffs computed by `git`, not trusted from the model. After a move to Sand / Agent Plane the agent has a shell and a person's Sand sandbox can push to non-default branches until Sand S7; the read-only clone credential and Footing's patch validation are then the safeguards, and Footing relies on the host for neither |
| Injection makes a judgment inflate a score | Scores are advisory and never gate anything; quotes are shown as evidence; calibration catches systematic drift; the judge reads the graded files in its own read-only clone, told to treat them as data |
| Exfiltration over the network from a sandbox | Judge runs in a Sand sandbox under the `reader` persona's policy. POC: no network tools for the agent; sandbox egress restricted to SCM hosts, inference endpoints and agent host when the environment moves to a VNet with NAT + firewall (Phase 3 hardening). After a move: egress on Azure is `open` or `deny` (no allow lists); prefer `deny` if the platform's model gateway works with it (unconfirmed) |
| Over-privileged platform access | Reader/contributor split; contributor app installed only on opted-in repos; user mode limited to the engineer's own permissions ([ADR-0013](../adr/0013-change-request-identity-user-and-service.md)); single-repo, read-only, short-lived clone tokens for the runner |
| Stolen user tokens | GitHub user tokens: encrypted at rest; never logged or sent to agent runs; scoped to the contributor app; used only by the apply path for the token's owner. Engineers' Copilot tokens (agent host): envelope-encrypted, never logged, never returned by the host API, used only as the model login for that engineer's own on-behalf-of runs, deleted after 90 days unused |
| Agent host misuse | Internal ingress only; API key (POC) / Entra (Agent Plane); connection allowlist; write access refused; per-run HMAC tokens for sandboxes |
| Runner impersonation on internal API | `/internal/*` is excluded from Container Apps auth (`excludedPaths`) and requires a per-job HMAC token bound to job id + attempt, 1 h TTL; the server rejects `/internal/*` requests that carry no job token |
| Auth bypass via forged `X-MS-CLIENT-PRINCIPAL` | Container Apps auth strips and re-injects this header on authenticated paths; the server ignores it on excluded paths (`/internal/*`, `/api/events/*`, `/api/webhooks/*`); dev identity adapter refuses to run in production |
| Any tenant principal using the API (Easy Auth lets in everyone of the tenant with a token for the sign-in app) | Signing in gives no role: roles come from the sign-in app's app roles (`Footing.Viewer`, `Footing.Contributor`, `Footing.Admin`) or the config's allow lists (object ids, group ids); `/api/*` answers `403` to a principal with no role. An app-only token (`idtyp: app`, or `azp`/`appid` without `scp`) never gets a role on `/api/*`. `/api/v1/admin/*` needs admin. Admin by object id or app role; admin by UPN is deprecated and never reads `email`. Optional in Entra: "Assignment required" ([deploy](../deploy.md#who-can-use-footing)) |
| Error details leaking to clients | A `500` answers `Internal error` and a request id (body `requestId`, header `x-request-id`); the error and its stack go to the log under that id |
| Oversized webhook bodies | `/hooks/agent-runs` refuses a `Content-Length` over 64 KiB before reading, and stops reading (cancels the stream) once the body passes 64 KiB: `413` |
| Forged run webhooks (`/hooks/agent-runs`) | Behind Easy Auth like every path but `/healthz` and `/v1/version` (nothing else excluded): Agent Plane's managed identity sends an app-only Entra token for Footing's audience; Easy Auth validates it (and `allowedApplications` when set); the server checks the principal again (app id in `agent.judge.callback.allowedCallers`, app role `Footing.Webhook`, no delegated `scp`) and reads the header only with `identity.kind: easyauth`; the Standard Webhooks signature when a secret is set; the body is a hint, the run is read from Agent Plane |
| Forged webhooks or deploy events | GitHub HMAC (`X-Hub-Signature-256`), ADO shared secret header, deploy HMAC/bearer; replay window 5 min; idempotency keys |
| Hostile content in a clone (collect) | Clones are data ([ADR-0019](../adr/0019-collect-content-from-a-clone.md)): nothing in them runs (no hooks, `GIT_LFS_SKIP_SMUDGE=1`, no submodules, `core.symlinks=false`); analyzers read through the path guard; blob limit 512 KiB and a repo size limit; the clone is in the job's temporary directory and is deleted when the job ends, also on failure; the clone credential is short-lived, read-only, single-repo and never written to disk or to the remote URL: git gets it as `http.<url>.extraHeader` through `GIT_CONFIG_*` environment variables (not the process arguments), with no credential helper and no prompts; only `https` is allowed (`protocol.file.allow=never`) |
| Supply chain | Lockfile committed, `bun install --frozen-lockfile`, GitHub Actions pinned to commit SHAs, CI and deploys on GitHub-hosted runners only, image built from a pinned Bun base. Planned, not set up yet: Dependabot/Renovate and an image scan in CI |
| Personal data misuse | No per-person metrics in UI or API; contributor data limited to ownership and contacts; retention limits ([storage](storage.md#retention)) |

## Logging

No secrets, tokens or file contents in logs. Job logs include repo key, job id, durations, token usage.
Audit events for every user write and every PR opened.

## Review gates

- Security review of this spec before Phase 3 (first write path).
- Pen-test style review of the improve flow with a crafted malicious repo (prompt injection corpus) as a
  Phase 3 exit criterion.
