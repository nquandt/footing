# Footing

A self-hosted **repo health platform** for an engineering organization: see every repo and who owns it,
assess how healthy and agent-ready it is against a versioned rule set, and help teams improve, one reviewed
pull request at a time.

> Status: **early** (the version and its changes are in the [changelog](CHANGELOG.md)). Discover and assess repos
> from GitHub, Azure DevOps or a local checkout, on a laptop or deployed to Azure Container Apps; the judged checks run
> as Agent Plane runs. See the results in a terminal table or the web app. In a deployment, an engineer drafts a
> practice's change (a Draft: an Agent Plane run for the engineer) and opens it as a draft pull request; on a computer,
> `footing judge` and `footing propose` do the same for one checkout. In a deployment, people get access through the sign-in app's app
> roles or the config's allow lists ([who can use Footing](docs/deploy.md#who-can-use-footing)). Next steps are in the [roadmap](docs/roadmap.md).

## Three jobs

1. **See:** inventory of all repos across GitHub and Azure DevOps orgs, with owners, contacts, tech and
   activity.
2. **Assess:** score each repo against a maturity model (agent readiness levels + health signals), rolled
   up to company and team views.
3. **Improve:** suggested changes with explanations and risk, drafted by an agent from a shared skill,
   reviewed and edited by the engineer, applied as a PR.

## Shape

- Bun + TypeScript monorepo: server (Hono; it also runs discover and assess on a schedule), React web SPA, CLI.
- SQLite as the store (single writer, Litestream to Azure Blob).
- Connectors behind an SPI: GitHub, Azure DevOps and a local checkout, any number of orgs. Deploy systems through
  one standard event are planned, not built.
- Rules, levels, thresholds and teaching content are **data** in versioned rule packs.
- Agent work (the judge and drafts) as runs on Agent Plane through an async Agent Run API, on Sand and GitHub
  Copilot inference. Footing makes no direct model call.
- Azure Container Apps in an existing subscription and resource group, deployed with Bicep.

## Run it locally

Needs [Bun](https://bun.sh) 1.3+ and `git` 2.30+ on `PATH`: `assess` collects GitHub and Azure DevOps repos
from a shallow clone ([ADR-0019](docs/adr/0019-collect-content-from-a-clone.md)).

```sh
bun install
bun run check                                   # typecheck, lint, tests

# No tokens needed: assess a checkout on disk
bun run footing assess ../some-repo
```

To point it at GitHub and Azure DevOps, copy `footing.config.example.yaml` to `footing.config.yaml`
and keep the connections you need, e.g.:

```yaml
connections:
  - id: gh-me
    kind: github
    config: { user: your-github-login }          # or { org: contoso }; host/apiUrl for GHES
    credentialRef: env:GITHUB_TOKEN
  - id: ado-contoso
    kind: azure-devops
    config: { organization: contoso, projects: [Payments], auth: { type: bearer } }   # or { type: pat }
    credentialRef: env:AZURE_DEVOPS_TOKEN                                             # or env:AZURE_DEVOPS_PAT
```

```sh
export GITHUB_TOKEN=...          # fine-grained PAT: Metadata + Contents read on the repos
export AZURE_DEVOPS_TOKEN=$(az account get-access-token \
  --resource 499b84ac-1321-427f-aa17-267ca6975798 --query accessToken -o tsv)   # Entra token (~1 h)
# or: export AZURE_DEVOPS_PAT=...   (Code: Read, Project and Team: Read) with auth: { type: pat }

bun run footing discover         # list repos from the connections into .data/footing.db
bun run footing assess           # collect facts and run the footing-core checks
                                 #   --force: collect again; --rejudge: judge again, not from the cache
bun run footing report           # print the table (--json for JSON)

bun run server                   # http://127.0.0.1:8080: the web app, /healthz, /v1/version, /api/v1/*
```

The web app has these lenses: **Home** (your repos and your team's goal), **Organization** (levels, trend, checks,
namespaces; each team has a page), **Repos** (every repo, facets, CSV), **Improve** (opportunities by practice, with the topic text,
and Drafts), **Migration** (Azure DevOps repos), **Guide** (how Footing measures repos), **CLI** (install the CLI) and,
for admins, **Admin** (connections, collect jobs, API and git usage, rule packs). Each repo has a page with its
checks, evidence, facts, level history and collect jobs. Run `assess` again after changes to build history.

To look around without your own data, build a demo database (fictional repos, six weekly runs) and serve it:

```bash
bun run demo                     # = bun scripts/demo-data.ts, then the server on .data/demo.db
```

The demo has five teams and mock users. Use "view as" in the header to switch between an admin (all teams),
a Payments engineer, a Web lead and a new engineer with no team.

Options: `--config <file>`, `--db <file>`, `--connection <id>`, `--repo <key>`, `-v`. Settings can also
come from env vars, e.g. `FOOTING_SERVER__PORT=9090`.

## Run judge and propose locally

Grade one repository on your computer with Footing's judge, and let Footing's author agent draft the fix on a
branch. It works on any git checkout (GitHub, Azure DevOps, another remote, or none) and needs no Footing server,
no config, no Azure: the agent definitions and the `footing-core` rule pack are built into the CLI, and the agent
is the [GitHub Copilot CLI](https://docs.github.com/copilot/how-tos/use-copilot-agents/use-copilot-cli), signed in as
you ([ADR-0022](docs/adr/0022-local-judge-and-propose.md), [spec](docs/specs/local-runs.md)).

> **Copilot's inference is hosted.** The agent works on your computer (a git worktree, or a local container with
> `--runner docker`), but every prompt, and the repository content the agent reads, goes to GitHub Copilot's hosted
> models under your Copilot plan. Use these commands only on repositories your organization's Copilot policy allows.

**Install.** You need `git` 2.30+, a GitHub Copilot plan, and the Copilot CLI:

```sh
npm install -g @github/copilot      # or: winget install GitHub.Copilot · brew install copilot-cli · gh copilot
```

Then the Footing CLI, one file that needs no Bun and no clone to run:

- **From your Footing** (the usual way): open your organization's Footing, sign in, and go to **CLI** (`/cli`).
  Pick your system and run the one-line command it shows (PowerShell on Windows, `curl` on Linux and macOS): it
  downloads the program with a short-lived link, checks its SHA-256 and puts `footing` on your `PATH`. The page also
  has the direct download and the hash. Any signed-in person with a Footing role can install it
  ([how it works](docs/deploy.md#the-cli-release)). Later, `footing update --url <your Footing>` tells you when there
  is a newer version.
- **From a GitHub release:** each release tag has the same programs (windows-x64, linux-x64, darwin-arm64,
  darwin-x64) and `SHA256SUMS`.
- **From a clone** (Bun 1.3+):

  ```sh
  git clone https://github.com/nquandt/footing && cd footing
  bun install
  bun build --compile apps/cli/src/main.ts --outfile ~/.local/bin/footing
  #   Windows: --outfile $HOME/bin/footing.exe (a folder on your PATH)
  footing --version
  ```

  Or run from the clone without building: `bun apps/cli/src/main.ts ...`.

**Check and sign in.**

```sh
footing doctor                      # git, gh, the Copilot CLI and Docker (--live: one test prompt)
footing login                       # the Copilot CLI's sign-in, if it has none (a gh login also works)
```

**In a container (`--runner docker`).** With Docker running, the agent can work in a hardened local container
instead of on your computer: the repository is mounted read-only, and the container has no capabilities, a read-only
root file system and no access to your other files or tools; Footing writes and commits the agent's
change itself. The image (`footing-copilot`, the Copilot CLI at a pinned version) is built on first use. The
container has its own Copilot login:

```sh
footing login --runner docker       # a device code; the login stays in the Docker volume footing-copilot-auth
#   or: export COPILOT_GITHUB_TOKEN=... (a fine-grained token with Copilot Requests; passed by name, never shown)
footing judge . --runner docker     # or set FOOTING_RUNNER=docker
```

`worktree` stays the default because it needs nothing but git and the Copilot CLI you already signed in to.

**Judge.** Grades the last commit (uncommitted changes are not judged) and caches the verdict per commit:

```sh
footing judge ~/src/my-service                  # all judged checks; --practice agents-md for one practice
footing judge . --rejudge                       # judge again, not from the cache
```

Up to 3 judge runs go at once, with a progress line on stderr; Ctrl-C stops them all and removes their worktrees
and containers. It prints the full report (deterministic and judged checks, the level, as `footing report` shows
it), then each judged check with its score, summary and suggestions, and saves `judge.md`, `judgments.json` and
`runs.json` in `~/.footing/runs/<repo>/<time>-judge-<commit>/` (or `--out <dir>`).

**Propose.** Applies one practice (a topic of the rule pack) as one commit on a new branch:

```sh
footing propose ~/src/my-service --practice agents-md
#   branch: footing/agents-md-3f9a2c
git diff main..footing/agents-md-3f9a2c          # review it
footing propose . --practice codeowners --notes "Default owner: @my-org/my-team"   # needs your input
footing propose . --practice agents-md --patch agents-md.patch   # also as a patch file
footing propose . --practice agents-md --push --pr   # push the branch and open a draft PR (gh, GitHub only)
```

Your checkout is not touched: the agent works in a separate worktree, and Footing (not the agent) makes the commit.
Only practices whose topic lists `proposalPaths` can be proposed (in `footing-core`: `agents-md`, `codeowners`),
and only those files are committed, after checks (text files up to 64 KiB, UTF-8, a final new line; for CODEOWNERS,
only owners from `--notes` or the existing file). No change, a failed check, or a run that did not finish leaves no
branch. The proposal is saved as `proposal.md` next to the run.
Run `footing judge` first to give the author the judge's suggestions.

Options: `--force` (propose even when every check of the practice passes), `--runner worktree|docker`, `--model <id>` (a Copilot model), `--copilot <path>` (or `$FOOTING_COPILOT`), `--shell` (let the agent run
any shell command; default: read and write files only), `--keep` (keep the run folder and the Copilot transcript),
`--agents <dir>` (agent definitions from a checkout of the agents repository). Footing's folder is `~/.footing`
(`$FOOTING_HOME`).

## Compatibility

`GET /v1/version` (no sign-in) gives the deployed version, the API version of Footing (`/api/v1`) and what this
version needs from the other products: `{ "version": "0.10.1", "api": 1, "requires": { "agentplane": { "version":
">=0.10.0", "api": 1 } } }` (`apps/server/src/version.ts`). `requires` is empty when the config has no agent host
(`agent.client.kind: none`).

| Product | Lowest version | API version | What Footing uses |
| --- | --- | --- | --- |
| Agent Plane | 0.8.0; 0.10.0 for a Draft as the engineer (`agent.propose.owner: on-behalf-of`, the default) | 1 | Typed runs: `POST /v1/runs`, `GET /v1/runs/{id}`, cancel, `GET /v1/agents`, and run webhooks to `/hooks/agent-runs`. The agent `footing` of the agents registry with the personas `reader` (the judge), `author` (a Draft) and `publish` (the draft pull request); for a run for a person, `author` and `publish` need their `repositories` list ([docs/agents/footing](docs/agents/footing/footing.yaml)). Only when `agent.client.kind` is `http`. |
| Sand | none: Footing calls no Sand API | - | Through Agent Plane only. A Draft as the engineer needs a Sand with runs for a person (R-7, 0.33.0), Footing as a service with the mode `app` in Sand, and each engineer's grant of Footing in Sand. |
| Switchboard | none: Footing calls no Switchboard API | - | |
| Orchestra | none: Footing calls no Orchestra API | - | |

`footing judge` and `footing propose` on a computer need no other product: they use the GitHub Copilot CLI.

## Docs

| | |
| --- | --- |
| [Deploy](docs/deploy.md) | Deploy to Azure Container Apps: profile, config, identities, who can use Footing |
| [Architecture overview](docs/architecture/overview.md) | Containers, layers, data flow, extension points |
| [ADRs](docs/adr/README.md) | Decisions and why |
| [Specs](docs/README.md#specs) | Contracts: domain, connectors, facts, rule packs, agent runtime, API, UI, storage, security, infra |
| [Roadmap](docs/roadmap.md) | Phases and exit criteria |
| [Open questions](docs/open-questions.md) | What we still need to decide, with proposed answers |
| [Glossary](docs/glossary.md) | Terms |
| [Changelog](CHANGELOG.md) | Releases |
