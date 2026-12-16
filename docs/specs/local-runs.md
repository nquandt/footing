# Spec: Local runs (`footing judge`, `footing propose`)

Status: **Draft** (2026-12-11) · Implements [ADR-0022](../adr/0022-local-judge-and-propose.md) (Proposed, amendment 1) · Code:
[`packages/adapters/agent-run-local`](../../packages/adapters/agent-run-local) (the host),
[`apps/cli/src/local`](../../apps/cli/src/local) (the commands)

The judge and the author agent on a developer's computer, for one git checkout, with no Footing server, no Agent
Plane and no Azure. Same agent definitions, prompts, schemas and rule packs as the cloud.

> The agent works locally (a worktree or a container), but **Copilot's inference is hosted by GitHub**: use these
> commands only on repositories your organization's Copilot policy allows.

## Commands

| Command | Does |
| --- | --- |
| `footing judge <path> [--practice <topic>] [--rejudge] [--out <dir>]` | Assesses the checkout's last commit and grades its judged checks (`agent-judgment`) with one `reader` run per pack, at most 3 runs at once. Cache first (per commit and per graded content), `--rejudge` skips it. Progress on stderr. Prints the report (every deterministic and judged check, the level, as `footing report`), then each judged check's status, score, summary and suggestions; stores the assessment and saves `judge.md`, `judgments.json`, `runs.json`. A missing or invalid verdict stays `unknown`. Exit 1 when a judge run failed, 130 on Ctrl-C. |
| `footing propose <path> --practice <topic> [--notes <text>] [--patch <file>] [--force] [--push] [--pr]` | For any topic that is not `outside-repo` or `guided`; `proposalPaths`, when the topic has them, limit the files. Assesses without a run (cached judgments are used), then one `author` run applies the topic on a new branch `footing/<topic>-<6 hex>` from the last commit, committed by Footing after [the checks](#what-propose-commits). `--notes`: what only the team knows; required by `remedy: draft-with-input` (codeowners: the default owner). `--patch`: the commit as a `git format-patch` file too (a new file only). `--force`: even when every check of the topic passes. `--push`: `git push -u origin <branch>`. `--pr` (implies `--push`): `gh pr create --draft` (GitHub). Saves `proposal.md`, `proposal.json`, `run.json`. |
| `footing doctor [--live] [--runner <name>]` | git, gh (optional), the Copilot CLI and its version; the docker runner (the engine within 30 s, the image, a login in the volume or `COPILOT_GITHUB_TOKEN`); `--live` sends one test prompt (one premium request). Says whether the chosen runner (default `worktree`) is ready; exit 1 when it is not. |
| `footing login [--runner docker [--host <url>]]` | Runs the Copilot CLI's `login` (interactive). With `--runner docker`: builds the image if needed and runs `copilot login --device-code` in a container that writes only to the volume `footing-copilot-auth`. |
| `footing --version` | The CLI's version. |
| `footing __run-tools <state dir>` | Internal: the output tools of a run, as an MCP server on stdin/stdout. |

Common options: `--runner worktree|docker` (default `$FOOTING_RUNNER`, else `worktree`; `sand` is reserved), `--model <id>`,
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
- **Concurrency.** At most `maxConcurrent` runs at once (3 for the CLI); the others stay `queued` in submit order.
  `cancelAll()` aborts every run (queued ones never start) and waits until each has closed its harness session and
  removed its workspace. `onChange` reports every change of state (the progress line).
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
| `author` | the worktree `propose` made on its new branch (`~/.footing/work/propose-*/repo`) and the pack next to it | read, write (`worktree`); read (`docker`) |

`--shell` lets the agent run any shell command. Without it, the Copilot CLI allows its read-only commands only.
The author's notes name the topic's allowed files; with `docker` they say the copy is read-only and the agent
gives each file's text in `files[].content`.

## Runner `docker`

The same workspace, with Copilot in a local container instead of on the computer. The image is built once from a
Dockerfile embedded in the CLI (`dockerfile()`: `node:24-bookworm-slim` pinned by digest, `@github/copilot` at
`COPILOT_VERSION`, user `node`), with `docker buildx build --load` (else `docker build`), the Dockerfile on stdin
and no context. Its tag is `footing-copilot:<COPILOT_VERSION>-<sha256(Dockerfile)[0..12]>`. An engine that does
not answer in 30 s is an error, not a hang.

Per run, one container:

```
docker run --detach --rm --name footing-run-<id> --pull=never --log-driver=none --read-only --cap-drop=ALL
  --security-opt=no-new-privileges --pids-limit=512 --tmpfs /tmp:rw,nosuid,nodev,exec,size=1g,mode=1777
  --mount type=bind,source=<run>/work,target=/workspace,readonly
  --mount type=bind,source=<run>/state,target=/run/footing/state
  --mount type=bind,source=<run>/tools,target=/opt/footing,readonly
  [--mount type=volume,source=footing-copilot-auth,target=/var/lib/footing-copilot-auth,readonly]
  --entrypoint /usr/bin/timeout <image> --signal=KILL <limit>s sleep <limit>
```

Per turn, `docker exec --interactive --workdir /workspace [--env COPILOT_GITHUB_TOKEN] <container> timeout
--signal=KILL <limit>s /bin/sh -ec <start> copilot --no-color <the harness's arguments without -p>
--secret-env-vars=COPILOT_GITHUB_TOKEN`, with the prompt on stdin. The start script copies the volume's login into
the tmpfs `COPILOT_HOME` unless the token is set, and exits 78 when there is neither. The output tools run in the
container (`node /opt/footing/run-tools.mjs /run/footing/state`: `RUN_TOOLS_JS`, the MCP server bundled for Node
by `bun run embed`). Cancel removes the container at once; the end of the run (`close`) removes it with
`docker rm -f` before the workspace goes. Errors are one line (78 login, 125 start, 126/127 image, 137 limit or
memory, authentication, unknown model), with tokens redacted.

## What propose commits

1. **Before the run:** a topic with `remedy: outside-repo` has no proposal (exit 2, no run); `remedy:
   draft-with-input` needs `--notes`, and `codeowners` notes must name an owner (`@user`, `@org/team` or an e-mail).
   The allowed files (`pathPolicy`) are the topic's `proposalPaths` when it has them (for `codeowners`, only the
   first that exists at HEAD, else the first), else any path the agent chooses except CI definitions, CODEOWNERS and
   `.gitmodules` ([ADR-0022 amendment 2](../adr/0022-local-judge-and-propose.md#amendment-2-2026-12-16-a-draft-from-any-finding)).
   Each must be a regular file at HEAD or absent, with no file where a folder should be, and must not differ only in
   case from a path at HEAD.
2. **After the run** (it must have `succeeded`): each listed file with `content` and an allowed path is written.
   Everything is staged; what is not both listed in `files` and allowed is unstaged and reported as left out.
3. **Checks of each staged file:** a regular file (not a link, not deleted); at most 64 KiB; UTF-8; no control
   characters (tab, LF and CR LF only); not empty or only white space; a final new line. For `codeowners`: the last
   `*` rule names an owner from `--notes`, and every owner comes from `--notes` or the CODEOWNERS at HEAD.
4. **The diff applies to HEAD:** `git apply --check --cached` with a temporary index read from HEAD.
5. The commit (title, explanation, still to do, a `Generated-by: footing-proposer (...)` trailer), with the
   developer's git identity and hooks. Any failed check: no commit and no branch.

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

`files[].content` (optional, at most 64 KiB) is a file's complete new text, for a read-only copy. `propose` then
does [what propose commits](#what-propose-commits). The worktree is removed; the branch stays. No change, nothing
listed and allowed, a failed check, or a run that did not succeed: no commit and no branch.

## Standalone binary

The CLI builds with `bun build --compile apps/cli/src/main.ts` (windows-x64, linux-x64, darwin-arm64, darwin-x64).
`bun run embed` generates the agent definitions and bundled rule packs (`assets.generated.ts`), the docker runner's
output tools (`run-tools.generated.ts`) and the store's SQL migrations (`migrations.generated.ts`); a test fails
when one is stale. The Dockerfile is a string in the code. Without a checkout, `loadPacks` uses the embedded packs. The CLI does not import the server. The Copilot CLI
is not bundled.

## Tests

`packages/adapters/agent-run-local/test` (registry, output tools, MCP, Copilot arguments and events, run states with
a scripted harness; concurrency and cancel with a gated harness; the docker harness, image and errors with a fake
docker CLI; the bundled output tools run as a standalone script), `apps/cli/test/local.test.ts` (`judge`, `propose`,
`doctor` and `login` on a temporary git repository with a scripted harness and a fake docker) and
`apps/cli/test/proposal.test.ts` (path, text and CODEOWNERS checks, the progress line). No network, no Copilot, no
Docker, no timers.
