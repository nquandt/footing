# Spec: Local runs (`footing judge`, `footing propose`)

Status: **Draft** (2026-12-11) · Implements [ADR-0022](../adr/0022-local-judge-and-propose.md) (Proposed) · Code:
[`packages/adapters/agent-run-local`](../../packages/adapters/agent-run-local) (the host),
[`apps/cli/src/local`](../../apps/cli/src/local) (the commands)

The judge and the author agent on a developer's computer, for one git checkout, with no Footing server, no Agent
Plane and no Azure. Same agent definitions, prompts, schemas and rule packs as the cloud.

## Commands

| Command | Does |
| --- | --- |
| `footing judge <path> [--practice <topic>] [--rejudge] [--out <dir>]` | Assesses the checkout's last commit and grades its judged checks (`agent-judgment`) with one `reader` run per pack. Cache first (per commit and per graded content), `--rejudge` skips it. Prints each check's status, score, summary and suggestions; saves `judge.md`, `judgments.json`, `runs.json`. Exit 1 when a judge run failed. |
| `footing propose <path> --practice <topic> [--notes <text>] [--force] [--push] [--pr]` | Assesses without a run (cached judgments are used), then one `author` run applies the topic on a new branch `footing/<topic>-<6 hex>` from the last commit, committed by Footing. `--force`: even when every check of the topic passes. `--push`: `git push -u origin <branch>`. `--pr` (implies `--push`): `gh pr create --draft` (GitHub). Saves `proposal.md`, `proposal.json`, `run.json`. |
| `footing doctor [--live]` | git, gh (optional), the Copilot CLI and its version; `--live` sends one test prompt (one premium request). Exit 1 when something required is missing. |
| `footing login` | Runs the Copilot CLI's `login` (interactive). |
| `footing --version` | The CLI's version. |
| `footing __run-tools <state dir>` | Internal: the output tools of a run, as an MCP server on stdin/stdout. |

Common options: `--runner worktree` (the default and only one; `sand` is reserved), `--model <id>`,
`--copilot <path>`, `--agents <dir>`, `--shell`, `--keep`, `--config`, `--db`, `-v`.

## Paths

| | |
| --- | --- |
| Footing's folder | `$FOOTING_HOME`, else `~/.footing` |
| Store | `--db`, else the config's `store.path` when there is a config file, else `~/.footing/footing.db` |
| Results | `--out`, else `~/.footing/runs/<repo folder name>/<UTC time>-judge-<commit>` or `-propose-<topic>` |
| Run folders | `~/.footing/work/<run id>/{work,state}`, removed at the end unless `--keep` |
| Copilot transcript | `turn-<n>.jsonl` in the results folder, with `--keep` |

## Repository identity

From the checkout only: the work tree's top folder; `HEAD`; the branch; `origin`'s URL made https
(`git@host:o/r` and `ssh://` forms, Azure DevOps `v3/` paths, credentials dropped), else `file://<path>`. The
store's connection is `local-<sha256(path)[0..8]>`, as for `footing assess <path>`. Uncommitted changes are never
judged or proposed from; the commands say so when the tree is dirty.

## The local host

`localAgentRunClient` implements `AgentRunClient` (the [Agent Run API](agent-run-api.md) port) in process:

- **Registry.** Agents in the agents repository's layout: `<id>.yaml` with `runPersonas` (`input`, `output`,
  `instructions`, `limits.timeoutSeconds|hints`), and the files they name. Built in: `docs/agents` (embedded);
  `--agents <dir>` reads a checkout (its `agents/` folder). Schemas are checked as Agent Plane does
  (`checkInputSchema`, `checkOutputSchema`).
- **Submit.** Idempotency key (same body: same run; another body: `idempotency_conflict`), request parsing, the
  agent and persona (`unknown_agent`, `invalid_request`), the input against the input schema (`invalid_input`).
  The timeout is the smaller of the request's and the persona's.
- **Run.** The runner stages the workspace; turn 0 sends the instructions and the input; while outputs are missing
  or invalid, up to `limits.hints` hint turns in the same session. After each turn the outputs are read and checked
  again. End: `succeeded` (all set and valid), `failed` `no_output`/`output_invalid` (with the partial outputs),
  `failed` `provider_error` (the harness failed), `timed_out`, `cancelled`. The workspace is cleaned up before the
  run turns terminal. `wait(ms)` resolves on the next change (the judge's poll does not sleep).
- **Instructions.** Agent Plane's header (agent, persona, run), the persona's preamble, "This run is local" (the
  runner's notes: where the repository and the pack are; use them, do not clone; URLs may be `file://`; stay in
  the working folder), and the output-tools rule.
- **Output tools.** `set_<field>` per top-level output field (checks the value against its part of the schema,
  answers what is still missing) and `get_outputs`, kept in `<state>/outputs.json`. Served over MCP (stdio,
  JSON-RPC 2.0: `initialize`, `ping`, `tools/list`, `tools/call`) by the CLI itself.

## Runner `worktree`

| Persona | Workspace | Permissions |
| --- | --- | --- |
| `reader` | `git worktree add --detach <run>/work/repo <ref>`; the pack in `<run>/work/rulepack/rulepacks/<id>/`; the worktree is removed at the end | read |
| `author` | the worktree `propose` made on its new branch (`~/.footing/work/propose-*/repo`) and the pack next to it | read, write |

`--shell` lets the agent run any shell command. Without it, the Copilot CLI allows its read-only commands only.

## Harness: GitHub Copilot CLI

Found as `--copilot`, `$FOOTING_COPILOT`, `copilot` on `PATH` (on Windows the native `copilot.exe` behind npm's
`.cmd` shim), the GitHub CLI's download, or `gh copilot --`. One process per turn:

```
copilot -p <prompt> --session-id <uuid> --output-format json --usage-output-file <state>/usage-<n>.json
  --additional-mcp-config @<state>/mcp-config.json --no-custom-instructions --disable-builtin-mcps
  --no-auto-update --no-ask-user --allow-tool footing-run [--allow-tool write] [--allow-tool shell]
  --deny-tool "shell(git push)" --deny-tool "shell(git commit)" --deny-tool "shell(gh)" [--model <id>]
```

The working folder is the run's `work` folder. `GH_TOKEN` and `GITHUB_TOKEN` are removed from its environment;
the CLI uses its own login, `COPILOT_GITHUB_TOKEN`, or the GitHub CLI's. The last `assistant.message` is the
run's text; the usage file gives tokens and premium requests; the run's model is `github-copilot/<model>`.

## Persona `author`

[`docs/agents/footing/author`](../agents/footing/author): input `rulePackId`, `topic`, `repoUrl`, `ref`, optional
`rulePackRepo`, `rulePackRef`, `branch`, `checks` (the topic's check results), `suggestions` (the judge's),
`notes`; output `title`, `explanation`, `files` (`path`, `reason`), optional `stillToDo`. It edits only the
topic's files, never invents commands or owners (it writes `TODO(owner)` instead), and never commits, pushes or
opens a pull request.

`propose` then: stages everything, unstages what the agent did not list in `files` (reported as left out), and
commits with the title, the explanation, the still-to-do list and a `Generated-by: footing-proposer (...)` trailer,
with the developer's git identity and hooks. The worktree is removed; the branch stays. No change, nothing listed,
or a run that did not succeed: no commit and no branch.

## Standalone binary

The CLI builds with `bun build --compile apps/cli/src/main.ts` (windows-x64, linux-x64, darwin-arm64, darwin-x64).
The agent definitions and bundled rule packs are in `assets.generated.ts` (`bun run embed`; a test fails when it is
stale). Without a checkout, `loadPacks` uses the embedded packs. The CLI does not import the server. The Copilot CLI
is not bundled.

## Tests

`packages/adapters/agent-run-local/test` (registry, output tools, MCP, Copilot arguments and events, run states with
a scripted harness) and `apps/cli/test/local.test.ts` (`judge` and `propose` on a temporary git repository with a
scripted harness). No network, no Copilot, no timers.
