# ADR-0022: Judge and propose on the developer's computer, with the GitHub Copilot CLI

- Status: Proposed
- Date: 2026-12-11

## Context

Footing judges repositories (the `reader` persona of agent `footing`) through the Agent Run API
([ADR-0007](0007-agent-work-through-async-agent-run-api.md)), served by Agent Plane in the cloud. A developer who
wants the same verdict, or the change that fixes it, for **one repository on their own computer** has nothing to
use: it takes a Footing server, a catalog entry, Agent Plane, Azure, and a repository the cloud setup knows.

The aim: install one CLI, point it at any local git checkout (GitHub, Azure DevOps, another remote, or no remote),
and run `footing judge` and `footing propose`. The results must be the cloud's: the same agent definitions,
prompts, typed input and output schemas, rule packs and checks. No server, no Azure, no org config. Later the CLI
ships as standalone binaries from the Footing web UI, the way Sand's CLI does.

What was tried for the model:

- **Copilot SDK** (`@github/copilot-sdk`): runs in Bun with custom tools, but it is tied to its bundled runtime
  (protocol 3; the standalone CLI 1.0.125 speaks protocol 4) and does not work in a `bun build --compile` binary
  without its `node_modules` platform package.
- **GitHub Copilot CLI** (`copilot`, non-interactive): `-p`, `--session-id` (new or resumed session),
  `--output-format json` (JSONL events, a `result` with the exit code), `--usage-output-file`,
  `--additional-mcp-config`, `--allow-tool`/`--deny-tool`, `--model`. It signs in on its own (`copilot login`),
  with `COPILOT_GITHUB_TOKEN`, or through the GitHub CLI's login. No cloud component of ours is needed.

## Decision

1. **A local Agent Run host.** `@footing/agent-run-local` implements the `AgentRunClient` port in the CLI process:
   submit, get, cancel, the persona's input schema checked on submit, the output schema checked field by field,
   partial outputs, `missing`/`invalid`, up to `hints` hint turns in the same session, the same statuses and error
   codes. The judge (`judgeService`), its cache and its usage records do not change: they get another client.
2. **The same run framing as Agent Plane.** Instructions are Agent Plane's header, the persona's reviewed preamble,
   a "This run is local" part (where the host put the repository and the pack; use them instead of cloning) and
   the output-tools rule. The prompt is the typed input as JSON. Outputs go through `set_<field>` and `get_outputs`
   tools, which the host serves as a small MCP server (`footing __run-tools <state dir>`, the CLI itself).
3. **The harness is the GitHub Copilot CLI**, run as the developer: no token passes through Footing, and
   `GH_TOKEN`/`GITHUB_TOKEN` are removed from its environment. It does not load the repository's own instructions
   or its built-in MCP servers. A reader may read only; the author may write; any shell command only with
   `--shell`; `git push`, `git commit` and `gh` are always denied. The developer's own Copilot plan pays.
4. **Runners stage the workspace.** The default and only runner now is **`worktree`**: a git worktree of the
   developer's repository plus a copy of the rule pack, next to each other in `~/.footing/work/<run>/`. A reader
   gets a detached worktree at the commit, removed at the end. It is the default because it needs nothing beyond
   git and Copilot, works the same on Windows, macOS and Linux, never clones, and never touches the developer's
   checkout. **`sand`** (Sand's local docker backend) is a later step: it isolates the agent in a container, but the
   output tools must then reach the run from inside the sandbox (an MCP bridge or Sand's own run tools), and it
   needs Docker. `--runner sand` is reserved and refused until then.
5. **Propose writes a branch, the agent never commits.** A new persona, `author` (input: pack, topic, repo,
   commit, the topic's check results and suggestions; output: title, explanation, files, stillToDo), edits a
   worktree on a new branch `footing/<practice>-<6 hex>`. Footing commits what changed, with the title and the
   explanation, and a `Generated-by` trailer; the developer's checkout is not touched. No change or an unfinished
   run leaves no branch. `--push` pushes the branch to `origin`; `--pr` opens a draft pull request with `gh`
   (GitHub only for now).
6. **Repo identity from the checkout only.** The path, and `origin`'s URL made https (credentials dropped), or a
   `file://` URL. No catalog, no connection config: the local connection (`local-<hash of path>`) of
   `footing assess <path>`. The store is `~/.footing/footing.db` unless a config file or `--db` says otherwise;
   results go to `~/.footing/runs/<repo>/`.
7. **Everything ships inside the CLI.** The agent definitions (`docs/agents`, the agents repository's layout) and
   the bundled rule packs (`rulepacks/*`) are embedded as a generated module (`bun run embed`; a test fails when it
   is stale). `--agents <dir>` reads a checkout of the agents repository instead; `rulepacks.paths` of a config
   reads packs from disk. Nothing is read by a path relative to the source at run time, the CLI does not depend
   on the server package, and `footing --version` prints the version. So `bun build --compile` gives one file per
   platform (windows-x64, linux-x64, darwin-arm64, darwin-x64).

## Consequences

- A developer needs git and the GitHub Copilot CLI (with a Copilot plan); `gh` only for `--pr`. `footing doctor`
  checks them, and `footing login` runs the Copilot CLI's login. The Copilot CLI is a prerequisite outside the
  binary: Footing does not bundle it.
- Local verdicts use the developer's model and plan: they are for the developer, not the fleet's canonical score
  ([ADR-0015](0015-visibility-and-canonical-scoring.md)). Nothing is sent to a Footing server.
- The `author` persona must be registered in the agents repository before the cloud can run it; until then it
  exists only in Footing's copy (`docs/agents/footing`), which the CLI embeds.
- The Copilot CLI's flags are an external contract. `copilotArgs` and `readEvents` are tested on fixed inputs, and
  `footing doctor --live` sends one test prompt when the CLI changes.
- The worktree runner gives the agent the developer's file system with Copilot's own path checks, not a sandbox.
  Teams that need isolation wait for the `sand` runner.
