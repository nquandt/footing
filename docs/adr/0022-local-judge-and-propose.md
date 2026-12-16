# ADR-0022: Judge and propose on the developer's computer, with the GitHub Copilot CLI

- Status: Proposed
- Date: 2026-12-11 (amendment 1: 2026-12-11; amendment 2: 2026-12-16)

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

## Amendment 1 (2026-12-11): a docker runner, proposal paths, notes, judge concurrency

A team's local CLI (reference only: not merged) brought ideas this ADR adopts on its own architecture (the same
typed runs and agent definitions as the cloud, the worktree runner, branch output, everything embedded).

**Adopted:**

1. **`--runner docker`.** Copilot runs in a hardened local container: an image built once with `docker build` from
   a Dockerfile embedded in the CLI (the Node base image pinned by digest, `@github/copilot` pinned to the version
   Footing tests), tagged `footing-copilot:<copilot version>-<sha of the Dockerfile>`. One container per run
   (`--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--pull=never`, `--pids-limit`, a tmpfs
   `/tmp` with exec, `--log-driver=none`, PID 1 `timeout --signal=KILL`); one `docker exec -i` per turn, so a hint
   resumes the same session; the prompt goes on stdin, never in an argument; `docker rm -f` on failure, cancel and
   the end of the run. The workspace (the worktree at the commit and the pack) is mounted **read-only**.
   - **Credentials:** a Docker volume (`footing-copilot-auth`) that `footing login --runner docker` fills with
     Copilot's device-code login, mounted read-only and copied into the container's tmpfs; or
     `COPILOT_GITHUB_TOKEN` passed to `docker exec` by name (`--env NAME`, the value never in an argument), with
     Copilot's `--secret-env-vars`. Footing never reads a token; token shapes are redacted from error text.
   - **Errors** map to one line: 78 (no login: run `footing login --runner docker`), 125 (the container did not
     start), 126/127 (a broken image), 137 (the time limit or Docker's memory), authentication, an unknown model.
   - **Output tools inside the container:** the same MCP server as the worktree runner, bundled into one Node script
     (`RUN_TOOLS_JS`, generated by `bun run embed`, with the SHA-256 of its sources checked by a test) and mounted
     read-only; the run's state folder is the only writable mount. So the typed outputs, partial outputs and hints
     work as in the cloud. No final-message JSON fallback is needed.
   - **Propose:** the agent cannot write (the copy is read-only): it gives each file's complete new text in
     `files[].content` (an optional field of the `author` output), and Footing writes and commits it after the
     checks below. The worktree runner accepts `content` too (Copilot's create tool cannot make a folder).
2. **`proposalPaths`** in a topic's frontmatter: the only files a proposal may create or replace (repository
   paths, no `.`, `..` or `.git` part, at most 20, unique ignoring case). `propose` refuses a topic without it, a
   path that is not a regular file at HEAD (link, submodule, a file where a folder should be), and a path that
   differs only in case from one at HEAD. It commits only the intersection of the paths the agent changed, the
   files it listed and `proposalPaths`; for `codeowners`, only the CODEOWNERS file GitHub reads (the first that
   exists). `agents-md` and `codeowners` have it; `footing-core` is `0.3.0-draft.2`, with author skills for both.
3. **`remedy: draft-with-input` needs `--notes`.** `codeowners` now has it and its notes must name the default
   owner. The proposed CODEOWNERS is checked: the last `*` rule names an owner from the notes, and every owner comes
   from the notes or the CODEOWNERS at HEAD.
4. **Checks before the commit:** each file is at most 64 KiB, UTF-8, has no control characters (tab, LF and CR LF
   only), is not empty and ends with a new line; a regular file (no link, no deletion); and the staged diff applies
   to HEAD (`git apply --check --cached` against a temporary index of HEAD). A failed check: no commit, no branch.
5. **Judge:** at most 3 runs at once (a bound in the local host, so `judgeService` does not change); a progress
   line on stderr (redrawn in a terminal, plain lines otherwise); Ctrl-C cancels every run, removes the worktrees
   and the containers, and exits 130. The judged results are folded into the same report as `footing report`
   (deterministic and judged checks, level), and stored; a missing or invalid verdict stays `unknown`.
6. **`--patch <file>`:** the proposal's commit as `git format-patch` output, too (never overwrites a file).
7. **A warning:** the container or worktree is local, but Copilot's inference is hosted by GitHub: use these
   commands only on repositories the organization's Copilot policy allows (README, `--help`).

**Not adopted:**

- **A separate local result format and scorer.** Footing's own assessment and store already hold the deterministic
  and judged checks and the level; a second format would drift from the cloud's.
- **Full-file output instead of output tools for the judge.** The output tools work inside the container, so the
  judge keeps the typed, partially-checked outputs and hints.
- **Letting the agent commit, push or call `gh`.** Still denied in both runners; Footing commits.
- **A Footing-held token or credential helper.** Copilot runs from the developer's own login (host, volume or
  their own `COPILOT_GITHUB_TOKEN`).

**The default runner stays `worktree`** (`--runner docker` or `FOOTING_RUNNER=docker` to choose the container).
The docker runner is the safer one (no write access to the checkout, no host file system, no host tools), but it
needs a running Docker engine, a one-time image build (about a minute) and its own Copilot login (the volume or a
token): a developer signed in to Copilot on the host would see the default break. `footing doctor` checks both
runners, says which one is ready, and suggests docker when its engine runs. Revisit when Footing ships the image
prebuilt or the login can be shared safely.

The compiled CLI also embeds the store's SQL migrations (`migrations.generated.ts`, `bun run embed`), so it opens
`~/.footing/footing.db` without the source tree.

## Amendment 2 (2026-12-16): a Draft from any finding

**Context.** Only `agents-md` and `codeowners` have `proposalPaths`, so an engineer could draft a fix for two
practices and for no other finding. The list was a prerequisite; it is now a limit.

**Decision.**

1. **`proposalPaths` is an optional limit.** A topic that lists them keeps the rules of amendment 1. A topic
   without them lets the agent choose the files (`pathPolicy` in `@footing/rules`): any repo-relative path that is
   not absolute, has no empty, `.`, `..` or `.git` part, is a regular file at the base (or absent), has no file where
   a folder should be and no case-only clash with the base. The other checks do not change: UTF-8 text, 64 KiB a
   file, 20 files, 200 KiB, no secret-shaped text, Footing's own diff.
2. **Guarded files.** Without a list, a Draft never writes CI definitions (`.github/workflows/**`,
   `.github/actions/**`, `azure-pipelines*.yml`, `.azure-pipelines/**`, `.gitlab-ci.yml`), CODEOWNERS files or
   `.gitmodules`: they run code with the pipeline's credentials or decide who approves. A topic that lists one of them
   may write it.
3. **The finding goes to the agent.** The author run gets the rule (pack and topic), each check of the topic at the
   assessed commit with its reason and its evidence (JSON text, at most 2000 characters), and the commit. The agent
   makes the smallest useful change.
4. **No change is an answer.** The author may return `files: []` with `noChange` (`outside-repo`,
   `already-met` or `no-useful-change`) and an explanation. The Draft is then `no_change`: it shows the explanation,
   it has nothing to publish, and the suggestion is open again, so the engineer can draft again with notes.
5. **Practices with no file change still have no Draft.** `remedy: outside-repo` and `guided` topics are refused at
   the start, with a message that says why (a run could only say "no change").
6. The task version is `footing-proposer@1.1.0` (the author input and output changed, additively).
