<!-- Received from the Sand / Agent Plane platform team on 2026-12-08. Kept as received; don't edit.
     Relative links point into the platform team's repository. The report it refers to is
     2026-12-08-platform-report.md in this folder. -->

# Guidance for Footing's POC (from the platform team)

2026-12-08. To read with [footing-platform-report.md](footing-platform-report.md) (the facts) and
[ADR 0013](https://github.com/nquandt/platform/blob/main/docs/adr/0013-agent-runs-typed-invoke-api.md) (what the platform plans, proposed).

## 1. Where the platform is

- Sand (0.19.7) and Agent Plane (0.7.2) are a POC of one owner, in Central US. There is no onboarding date, SLA or
  non-prod environment for other teams.
- Agent Plane is a chat API today. A run API (typed input and output, artifacts) is our plan, ADR 0013, with
  your contract as its first draft. It has no date.
- **Build and keep your own host for the POC.** Keep your contract generic. We will try to make our run contract
  match it, so a later move is a change of base URL and auth, not of your code.

## 2. The model we propose: a run has a definition and an owner

- **Definition:** what Footing owns. The skill and instructions, the input and output schemas, the tools, the
  workspace rule ("one repo at a commit, read-only"), the artifacts.
- **Owner:** whose work it is. It selects the identity, the Git access, who pays for the model and who sees the run.
  - **A person** (`on-behalf-of`): an engineer asked for it. Their Copilot seat pays; they are the author.
  - **An agent** (`service`): shared work for a team that no one person asked for, such as a batch across many repos.
- The same definition can run with either owner. On our platform, a person's run goes to Sand (as a service that
  acts for the person). An agent's run goes to Agent Plane. Only the second is an "Agent Plane agent".

**Your POC is a person's run.** An engineer asks, the engineer is author and committer, and the engineer's Copilot
pays. So for now, Judge and Propose are not Agent Plane agents, and Footing keeps their definitions.

## 3. Guidance on your decisions

| Your item | Our view |
| --- | --- |
| Judge: call the model directly (1a) | Agree. No sandbox, no tools. Shape the port like a run (input → JSON against a schema) so that it can move behind a run host later. |
| Commit the report (2a) | Agree. |
| Drop `identity` / `on-behalf-of` from the contract | **Keep it.** Your POC needs `on-behalf-of` (the engineer's Copilot, the engineer as author). `service` is for later shared work. They map to two hosts on our side (Sand and Agent Plane). |
| Engineer's identity only for the PR (ADR-0013) | Agree for the push and the PR. For `on-behalf-of`, the model login is the engineer's too. |
| Git access policy on each agent definition | Agree. Keep `repo-reader` and `repo-author` read-only for Git in both modes. |
| Long poll `?wait=` (≤ 25 s) next to `Retry-After` | Agree; we plan the same. |
| `metadata.correlationId` end to end | Agree; we plan to return caller metadata on the run. |
| `result.usage` optional | Agree. Sand does not give usage to a caller yet. |
| Skills ≤ 32 KiB, in the prompt | Agree. That is Sand's limit on instructions. |
| Security spec after a move | Correct, with one change: Azure sandboxes have egress `open` or `deny`, not an allow list. A person's Sand sandbox is not read-only yet (see 4). |
| Roadmap Phase 3: send the contract and the conformance suite as input | Agree. |

## 4. How to run Propose as the engineer in your POC host

1. **Clone with read-only access that is not the engineer's.** Use your read-only PAT or App for the clone. The
   engineer's rights are not needed to read, and the agent then cannot push with them. (On Sand, a person's sandbox
   uses the person's Git login and can push to any branch except the default one, until our item S7.)
2. **Run the model with the engineer's Copilot login.** Check with your GitHub admin that a server may use an
   engineer's Copilot entitlement for work that the engineer starts. We have not checked the licensing terms for
   your use.
3. **The agent returns a diff; it never commits.** Your server checks the patch.
4. **Your server commits** with the engineer as author and committer, and a trailer that names the agent, for
   example `Generated-by: footing-proposer`. It pushes a new branch with the engineer's token and opens the PR.
5. **Record both** the owner (the engineer) and the definition (skill and version) on the run.

## 5. When you move to the platform

| Your mode | Our host | What it needs from us | Status |
| --- | --- | --- | --- |
| `on-behalf-of` | Sand, as a service caller (`Sand.Service`, `x-sand-on-behalf-of`) | Each engineer is a Sand user with a Copilot login and grants Footing (`sand services grant`, 90 days). Sand items S1 (clone at a commit), S2 (input files), S6 (diff export), S7 (read-only sandbox). The service path leaves preview. | Session path exists (preview); S1 to S8 proposed |
| `service` | Agent Plane runs | Footing's service in the invoke list (A3); `footing-proposer` registered with a read-only Git policy; the run API (A1 to A4); Sand S1 to S6 | Proposed |
| Judge | A run host, if open item R-2 says so | — | Open |

## 6. What we ask from you

- The full `docs/specs/agent-run-api.md` and the conformance suite. They are the first draft of ADR 0013's contract.
- Volume estimates: runs per day, repositories, repository sizes, and how many engineers.
- A pilot of Propose (`on-behalf-of`) once S1, S6 and S7 exist.
- Feedback on ADR 0013, especially decisions 1 to 6 and open items R-1 (inline skills) and R-7 (person-owned runs in
  Agent Plane).
