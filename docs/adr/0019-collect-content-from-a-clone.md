# ADR-0019: Collect content from a shallow clone; the API for discovery and platform facts

- Status: Proposed
- Date: 2026-12-08
- Deciders: Nick (owner)

## Context

- The [architecture overview](../architecture/overview.md) calls collection "cheap, API-only". The GitHub connector
  reads a recursive tree, then one REST call per path that an analyzer wants
  ([connectors](../specs/connectors.md), "Content"). A clone is only the fallback for a truncated tree.
- The first live run (2026-12-08, Phase 0.5) used about 600 GitHub calls for 81 repos: about 7.5 for each repo.
  GitHub allows 5,000 REST calls an hour for a personal token, and up to 12,500 for an App installation (15,000 on
  Enterprise Cloud). A full first run of a 3,000-repo organization is then about 22,500 calls: 4.5 hours with a
  token, nearly 2 hours with an App. Each new check that reads another file adds a call for every repo.
- Git over HTTPS does not count against the REST or GraphQL limits. GitHub and Azure DevOps still throttle heavy git
  traffic, so it needs pacing, but much less.
- A checkout gives every file and the history at once. Footing already analyzes checkouts: the `local` connector
  and `footing assess <path>`. Propose (Phase 3) works on a clone too.
- Some facts are not in git: the list of repos, archived, visibility, fork, topics, pull requests, teams, whether a
  CODEOWNERS owner exists, branch protection, ADO project data. These stay on the API.
- The connector SPI already has the `clone` capability: `cloneSpec(repo, { ttlSeconds })` gives a URL and headers
  for a short-lived, read-only, single-repo clone.

## Decision

1. **Content and history come from a clone.** `collect` clones, runs the analyzers on the checkout, and deletes it.
   - Content: `git clone --depth 1 --single-branch --filter=blob:limit=512k`, so one request gives the whole tree at
     the default branch's head and every file up to 512 KiB. A larger file has its path and size in the tree but no
     content. Analyzers that need its content say so, and the fact is `n/a`.
   - History, only when a check in the active pack needs it:
     `git fetch --shallow-since=<window> --filter=blob:none` (commits, no file contents). The window is the longest
     that the active pack asks for (12 months today).
   - Auth from `cloneSpec`: a GitHub App installation token (`x-access-token`) or a token for a personal account;
     an Entra bearer token or a PAT for ADO, sent as `http.extraheader`. The credential is never written to disk or
     to the remote URL.
2. **The API is for discovery and platform facts.** Discovery and repo metadata use the cheapest list call (GraphQL
   on GitHub when it lands; REST until then). Platform facts (owners that exist, teams, pull requests) use the API,
   inside the budget of decision 4.
3. **Change detection is cheap.** A repo is collected again only when it is new, its `pushedAt` or its default
   branch head (`git ls-remote`, no API quota) changed since the last snapshot, facts are missing, or its weekly
   refresh is due. Weekly refreshes are spread over the week by repo, not done in one run.
4. **Every call has a budget.** `ctx.http` keeps a budget for each connection: it reads `X-RateLimit-Remaining` and
   `X-RateLimit-Reset` (and ADO's throttling headers), keeps 20% headroom for the server and for pull requests,
   caps concurrency (at most 20 at a time per connection; GitHub's secondary limit is 100) and requests per minute
   (at most 600; GitHub's is about 900). When the budget is spent, the job goes back to the queue with a not-before
   time; nothing sleeps. Git requests have their own limit of concurrent clones per connection (default 4).
5. **Conditional requests.** `ctx.http` keeps ETags for GET requests and sends `If-None-Match`. GitHub does not count
   a `304 Not Modified` against the limit.
6. **Clones are untrusted data.**
   - Nothing in a clone runs: no hooks (a clone has none), no LFS download (`GIT_LFS_SKIP_SMUDGE=1`), no submodules,
     `core.symlinks=false`. Analyzers read files through the path guard, which refuses a path that leaves the
     checkout.
   - A clone lives in the job's temporary directory and is deleted when the job ends, also when it fails.
   - A repo larger than a limit from discovery (default 2 GiB) is collected from the API only, with the facts
     that need content marked `n/a`, and is listed for an admin.
7. **Counts are visible.** Each collect records its API calls, git requests, bytes fetched and time. The CLI prints
   the totals; the store keeps them per job. They are the measure for the limits above.

## Consequences

- API use falls to discovery (about one call per 100 repos with GraphQL), platform facts and pull requests. A full
  run of a 3,000-repo organization fits in one hour with a GitHub App. New checks that read files cost no API calls.
- The runner needs disk and git: a few hundred MB of temporary disk per concurrent clone, and git in the runner
  image. Container Apps Jobs have temporary storage; the job's size limit follows the repo size limit.
- Repo content is on disk for the length of a job. The [security spec](../specs/security.md) adds the clone rules of
  decision 6 and the deletion.
- The same analyzers run in the runner, in the CLI and (Phase 3) next to Propose: one code path.
- GraphQL batching of file reads is no longer needed; GraphQL stays for discovery.
- Measure before and after on the same repos (calls, git requests, time) and record the numbers in this ADR.

## Measurements

2026-12-08, the owner's run on 85 repos (a personal GitHub account and the ADO test project), Windows laptop,
`footing assess --force` after `footing discover`:

| Run | API calls | Git requests | Fetched | Time | Notes |
| --- | --- | --- | --- | --- | --- |
| API path (`collect.mode: api`, no ETags) | 615 (~7.3/repo) | 0 | — | 29.7 s | 1 repo deferred: 615 calls in 30 s passed the 600/min cap |
| Clone path, first run | 88 (~1/repo) | 169 (~2/repo) | 151.5 MB (~1.8 MB/repo) | 74.5 s | |
| Clone path, nothing changed (`assess`) | 0 | 85 (`ls-remote`) | 0 | 12.2 s | 85 skipped |

For a 3,000-repo organization, scaled linearly: a first run is about 3,100 API calls (inside one hour of a
personal token's limit, with 20% headroom), about 6,000 git requests, 5 GB and 45 minutes at 4 clones at a time; a
run with no changes is 0 API calls and about 7 minutes. Company repos are larger than the test repos, so plan for
more data and time per repo.

Since that measurement, the clone path makes no API call per repo: the platform facts (archived, disabled, fork,
size, visibility, default branch) come from the discovery record, and the head SHA and last commit time from the
clone. A first run is then the discovery pages plus git requests only (about one call per 100 repos, instead of one per repo; not yet measured).
A repo with no commits gets `git.default_branch.last_commit_at` as unavailable. The API path (a repo over
`collect.maxRepoBytes`, or `collect.mode: api`) still asks the connector, and the budget still applies there.

## Alternatives considered

- **API only, with batching (GraphQL blobs) and ETags:** about 2 calls per repo instead of 7.5, but every new check
  that reads a file costs a call per repo, and history still needs the commits API.
- **A cache of bare mirrors, `git fetch` for changes:** the cheapest transfer, but it needs persistent storage for
  the runner and housekeeping. Revisit if the weekly refresh is too slow.
- **A full clone:** history and every file, but too large for monorepos and binaries.
