# Platform-level practices: work tracking, CI/CD, branch rules, approvals and releases (2026-12-08)

Status: research and recommendation. Builds on [ADR-0020](../adr/0020-built-ins-packs-plugins-and-strategies.md)
and the [agent readiness analysis](2026-12-08-agent-readiness-analysis.md). No decision yet.

## The question

Footing sees the repo well. It sees the platform around the repo badly:

- `gates.pr-validation` greps workflow and pipeline files for `pull_request`, `pr:` or `merge_request`.
- `gates.no-manual-steps` greps for `ManualValidation@`, `when: manual` and `input(`.
- `requirements.*` look for issue templates, a specs folder and a PR template.

Teams implement the same practice in very different places. An Azure DevOps team on classic pipelines has
no pipeline file at all, so it fails `gates.pr-validation` today even when a build validation policy blocks
every PR. A GitHub team with environment reviewers on production passes `gates.no-manual-steps`, because
the approval is not in the YAML. A team that uses a ServiceNow change request for production has a manual
checkpoint that no file shows.

This report answers four things:

1. What each platform exposes through its API, and what only the repo or nobody knows.
2. How the same practice varies between teams, and which parts can be a deterministic fact.
3. A model for Footing: normalized facts, evidence bundles for judgment, team declarations, sampling and
   privacy, and how canonical scoring stays comparable.
4. What prior art does, and a phased plan with the first checks to build.

## How to read the claims

- A claim with a link was confirmed from search results on 2026-12-08. Page fetches failed in this session
  (docs.github.com, devblogs.microsoft.com and others did not resolve), so most confirmations come from
  search snippets of the official pages, not from reading them in full.
- **(from memory, verify)** marks a claim I could not confirm from a source. Endpoint and scope names with
  this mark must be checked against the current docs before they go into a connector.

## 1. What the platforms expose

### GitHub

| Area | Endpoint | Permission (GitHub App, fine-grained) | Level | Notes |
| --- | --- | --- | --- | --- |
| Effective branch rules (rulesets) | `GET /repos/{o}/{r}/rules/branches/{branch}` | Metadata: read ([rules](https://docs.github.com/en/rest/repos/rules)) | repo, includes rules from org rulesets (from memory, verify) | Cheapest path. Returns the rules that apply to a branch name. Rulesets in `evaluate` or `disabled` mode are not returned ([rules](https://docs.github.com/en/rest/repos/rules)). |
| Rulesets list | `GET /repos/{o}/{r}/rulesets` | Metadata: read ([rules](https://docs.github.com/en/rest/repos/rules)) | repo | Names, targets, enforcement. |
| Classic branch protection | `GET /repos/{o}/{r}/branches/{branch}/protection` | Administration: read ([branch protection](https://docs.github.com/en/enterprise-server@3.20/rest/branches/branch-protection)) | repo | Required reviews, required status checks, admins enforced. The reader app already asks for Administration: read ([connectors spec](../specs/connectors.md)). |
| Branch summary | `GET /repos/{o}/{r}/branches/{branch}` | Contents or Metadata: read (from memory, verify) | repo | Has `protected: true/false` without admin rights (from memory, verify). A fallback when Administration is not granted. |
| Environments and protection rules | `GET /repos/{o}/{r}/environments` | Actions: read ([environments](https://docs.github.com/en/rest/deployments/environments)) | repo | Each environment lists protection rules: required reviewers, wait timer, branch policy (from memory, verify the field names). Required reviewers and wait timers on private repos need a paid plan ([environments](https://docs.github.com/en/rest/deployments/environments)). Custom deployment protection rules (GitHub Apps such as a ServiceNow gate) also show here (from memory, verify). |
| Workflow runs | `GET /repos/{o}/{r}/actions/runs?event=pull_request&created=…` | Actions: read ([workflow runs](https://docs.github.com/en/rest/actions/workflow-runs)) | repo | Up to 1,000 results per filtered search ([workflow runs](https://docs.github.com/en/rest/actions/workflow-runs)). Gives PR feedback time. |
| Check runs on a commit | `GET /repos/{o}/{r}/commits/{ref}/check-runs` | Checks: read (from memory, verify) | repo | Shows CI from any system that reports to GitHub: Actions, Azure Pipelines, Jenkins, CircleCI. Scorecard's CI-Tests uses check runs and statuses ([Scorecard checks](https://github.com/ossf/scorecard/blob/main/docs/checks.md)). |
| Merged PRs with reviews, checks and linked issues | GraphQL `repository.pullRequests(states: MERGED, last: N)` with `reviews`, `commits { statusCheckRollup }`, `closingIssuesReferences` | Pull requests: read, Checks: read (from memory, verify field names) | repo | One query per repo for a sample of N. |
| Issues, labels, issue types | `GET /repos/{o}/{r}/issues`, `GET /orgs/{org}/issue-types` | Issues: read; Issue Types (org) for the types list ([issue types](https://docs.github.com/en/rest/orgs/issue-types), [changelog](https://github.blog/changelog/2025-03-18-github-issues-projects-rest-api-support-for-issue-types)) | repo, org | Issue types are org-level. Issue fields (structured metadata) went GA in 2026 per a community post ([discussion](https://github.com/orgs/community/discussions/189141)); API not confirmed. |
| Projects (v2) | GraphQL `organization.projectV2` | `read:project` for a token ([projects API](https://docs.github.com/en/enterprise-server@3.13/issues/planning-and-tracking-with-projects/automating-your-project/using-the-api-to-manage-projects)); Organization projects: read for an App ([DX connector](https://docs.getdx.com/connectors/github-projects.md)) | org | GraphQL only. An App can't read user-owned projects (a secondary source, [dev.to](https://dev.to/mfauveau/why-your-github-app-cant-see-your-personal-projects-4d39); verify). |

Cost. An App installation has 12,500 REST calls an hour, 15,000 on Enterprise Cloud ([ADR-0019](../adr/0019-collect-content-from-a-clone.md)).
The platform facts above are about 4–6 calls per repo: rules, environments, one page of PR runs, one GraphQL
sample, and optionally classic protection. For 3,000 repos that is 12,000–18,000 calls. That does not fit in
one hour, but it does fit when the weekly refresh is spread over the week (ADR-0019 decision 3) and ETags
make unchanged answers free. Rules and environments change rarely; they are good ETag candidates.

Only in the repo: workflow files (`.github/workflows/*`), what a job does, which `environment:` a job
deploys to, reusable workflows referenced from other repos (`uses: org/repo/.github/workflows/x.yml@ref`).
Not knowable: what a human reviewer actually checks; whether a required reviewer rubber-stamps.

### Azure DevOps

ADO keeps most process configuration at the project level, outside the repo. That is the main reason it
needs platform facts more than GitHub does.

| Area | Endpoint | Permission | Level | Notes |
| --- | --- | --- | --- | --- |
| Branch policies (incl. build validation) | `GET {org}/{project}/_apis/policy/configurations` | Code (read) for a PAT; for a service principal, project reader (from memory, verify) | project; each config has a scope with repository and ref | One call lists every policy in the project ([Configurations - List](https://learn.microsoft.com/en-us/rest/api/azure/devops/policy/configurations/list)). Build validation configs carry `buildDefinitionId` ([johnnyreilly](https://johnnyreilly.com/azure-devops-api-build-validations)). Filter by type: Build, Minimum number of reviewers, Required reviewers, Comment requirements, Work item linking (type names from memory, verify; type GUIDs from memory, verify). A scope with no repository applies to every repo in the project (from memory, verify). |
| Policy evaluations on a PR | `GET {org}/{project}/_apis/policy/evaluations?artifactId=…` | Code (read) (from memory, verify) | PR | Which policies ran and passed on a given PR. |
| Pipeline definitions | `GET {org}/{project}/_apis/build/definitions` | Build (read) | project | Classic vs YAML: `process.type` 1 = designer, 2 = YAML (from memory, verify). Repository and triggers per definition. |
| Builds (runs) | `GET {org}/{project}/_apis/build/builds?reasonFilter=pullRequest&…` | Build (read) | project | PR feedback time ([Builds - List](https://learn.microsoft.com/en-us/rest/api/azure/devops/build/builds/list); the `reasonFilter` value from memory, verify). |
| Environment approvals and checks (YAML) | `GET {org}/{project}/_apis/pipelines/checks/configurations?resourceType=environment&resourceId={id}&$expand=settings` | Environment and pipeline read (from memory, verify) | project resource (environment, service connection, agent pool, repo) | [Approvals and Checks API](https://learn.microsoft.com/en-us/rest/api/azure/devops/approvalsandchecks); example call in [PSRule.Rules.AzureDevOps](https://www.powershellgallery.com/packages/PSRule.Rules.AzureDevOps/0.4.4/Content/Functions%5CDevOps.Pipelines.Environments.ps1). Check types include approval, business hours, Invoke REST API, Azure Function, required template, exclusive lock (from memory, verify). |
| Classic release approvals and gates | `GET https://vsrm.dev.azure.com/{org}/{project}/_apis/release/definitions/{id}` | Release (read) | project | Each environment has `preDeployApprovals` (with `isAutomated`) and gates ([Definitions - Get](https://learn.microsoft.com/en-us/rest/api/azure/devops/release/definitions/get)). Gates include Invoke REST API, query work items, Azure Monitor alerts and ServiceNow change management ([gates](https://learn.microsoft.com/en-us/azure/devops/pipelines/release/approvals), [ServiceNow](https://learn.microsoft.com/en-au/azure/devops/pipelines/release/approvals/servicenow?view=azure-devops)). |
| Work items | WIQL `POST {org}/{project}/_apis/wit/wiql`, then `POST …/_apis/wit/workitemsbatch` | Work Items (read) | project, area path, iteration | WIQL returns ids only; the batch call takes up to 200 ids and a field list ([batch](https://learn.microsoft.com/en-us/rest/api/azure/devops/wit/work-items/get-work-items-batch), [WIQL](https://learn.microsoft.com/en-us/azure/devops/boards/queries/wiql-syntax)). Acceptance criteria is a separate field in Agile and Scrum (`Microsoft.VSTS.Common.AcceptanceCriteria`, from memory, verify); in Basic and CMMI it differs. |
| Work item types and process | `GET {org}/{project}/_apis/wit/workitemtypes`, process APIs | Work Items (read), Process (read) (from memory, verify) | org (inherited process) | Required fields and templates. |
| PR ↔ work item links | `GET …/pullRequests/{id}/workitems` | Code (read) (from memory, verify) | PR | ADO has a "check for linked work items" branch policy, so the link can be enforced, not only observed. `AB#123` in commits links GitHub repos to Boards. |

Cost. ADO throttles by TSTU, a cost measure, with 200 TSTUs per identity in a sliding five-minute window;
cheap reads cost less than one, heavy queries more ([rate limits](https://learn.microsoft.com/en-us/azure/devops/integrate/concepts/rate-limits)).
The good news: policies, environments, checks, definitions and release definitions are listed **per
project**, not per repo. A project with 200 repos costs a handful of calls. WIQL and work-item batches are
the expensive part.

Only in the repo: YAML pipelines, `environment:` on deployment jobs, `ManualValidation@` tasks.
Partly in the repo: YAML that `extends:` a template from another repo (`template: x.yml@templates`). The
steps that matter may live in that other repo, so a single-repo clone can't see them. A "required template"
check on an environment makes this the norm in regulated companies.
Not in the repo: classic build and release pipelines, branch policies, environment checks, task groups.

### Jira (Cloud)

| Area | Endpoint | Scope | Notes |
| --- | --- | --- | --- |
| Search issues | `GET/POST /rest/api/3/search/jql` | `read:jira-work` (classic scope, from memory, verify; granular scopes exist too, names not verified) | The old `/rest/api/3/search` is removed and returns 410 ([Atlassian KB](https://confluence.atlassian.com/display/JIRAKB/Run+JQL+search+query+using+Jira+Cloud+REST+API)). Paging is by `nextPageToken` ([community](https://community.atlassian.com/forums/Jira-articles/Avoiding-Pitfalls-A-Guide-to-Smooth-Migration-to-Enhanced-JQL/ba-p/2985433)). Ask only for the fields you need. |
| Create metadata (required fields per issue type) | `GET /rest/api/3/issue/createmeta/{projectIdOrKey}/issuetypes/{issueTypeId}` | `read:jira-work` (from memory, verify) | Returns a `required` flag per field ([Atlassian](https://developer.atlassian.com/server/jira/platform/jira-rest-api-example-discovering-meta-data-for-creating-issues-6291669/)). It misses fields made required by a workflow validator ([community](https://community.atlassian.com/forums/Jira-questions/Discrepancy-in-Required-Fields/qaq-p/2911192)). |
| Projects, issue types, workflows, fields | `/rest/api/3/project`, `/issuetype`, `/workflow/search`, `/field` (from memory, verify) | `read:jira-work`, some need `manage:jira-configuration` (from memory, verify) | Workflow and screen config often needs admin rights. Treat as `unavailable` without them. |
| Development info (PRs, builds, deploys linked to an issue) | Shown by the GitHub/ADO for Jira apps. The read endpoint used by the UI (`/rest/dev-status/…`) is not a public API (from memory, verify) | — | Don't build on it. Get links from the repo side instead (issue keys in commits and PRs). |

Cost. Since 2 March 2026, Forge, Connect and OAuth 2.0 apps have a points-based hourly quota per site, on
top of burst limits; API-token traffic stays on the burst limits ([Atlassian blog](https://www.atlassian.com/blog/platform/evolving-api-rate-limits), [rate limiting](https://developer.atlassian.com/cloud/jira/platform/rate-limiting)).
Points depend on the work a call does, so large field lists and big pages cost more. I could not find the
per-tier budgets. Plan for a small, fixed sample per project per week.

The hard part with Jira is not the API. It is the mapping: **which Jira project belongs to which repo**.
Jira has no repo field. Teams share projects across repos, or use one project per team. The repo side
knows: commit messages, branch names and PR titles carry keys like `PAY-1234`. A regex over the history
in the clone (ADR-0019 already fetches it) finds the keys and their project prefixes for free.

### GitLab, Jenkins, Linear (brief)

- **GitLab.** Protected branches `GET /projects/:id/protected_branches` ([docs](https://docs.gitlab.com/api/protected_branches/)); approval rules
  `GET /projects/:id/approval_rules`, Premium ([docs](https://docs.gitlab.com/17.6/api/merge_request_approvals)). "Pipelines must succeed"
  is a project setting (`only_allow_merge_if_pipeline_succeeds` on `GET /projects/:id`, from memory, verify).
  Protected environments with deployment approvals: `GET /projects/:id/protected_environments` (from
  memory, verify). GitLab computes DORA metrics itself from deployments to environments with a production
  tier ([GitLab DORA](https://docs.gitlab.com/user/analytics/dora_metrics)). `.gitlab-ci.yml` is in the repo, but `include:` pulls
  templates from other projects. ServiceNow change gates exist ([GitLab + ServiceNow](https://docs.gitlab.com/solutions/components/integrated_servicenow/)).
- **Jenkins.** Every instance is different. `GET /job/{name}/api/json` for runs; `config.xml` needs
  extended read or configure (from memory, verify). The `Jenkinsfile` is in the repo, but shared libraries
  (`@Library`) hide most steps, and the `input` step is the manual gate. Jenkins reports PR status to
  GitHub or ADO, so the PR side (check runs, status checks) is the better way to see it. Treat Jenkins as a
  plugin, and prefer "observe from the host" over a Jenkins connector.
- **Linear.** GraphQL only. 2,500 requests and 3,000,000 complexity points an hour per user for an API key,
  max 10,000 points per query (current docs per search; an older page says less, [Linear](https://linear.app/developers/rate-limiting)).
  Issue keys (`ENG-123`) appear in branches and PRs the same way as Jira's. A plugin.

### What lives where

| Practice | GitHub | Azure DevOps | Jira / Linear | Repo only | Not knowable |
| --- | --- | --- | --- | --- | --- |
| A pipeline runs on PRs | Workflow files; check runs on PRs | Build validation policy; YAML `pr:` | — | YAML triggers | — |
| The pipeline must pass to merge | Ruleset or classic required checks | Build validation policy `isBlocking` (from memory, verify) | — | — | — |
| Review required | Ruleset or classic required reviews | Minimum reviewers policy | — | CODEOWNERS (who, not whether) | Review quality |
| Manual checkpoint before prod | Environment reviewers, wait timers, custom protection rules | Environment checks; classic pre-deploy approvals and gates | — | `ManualValidation@`, `input`, `when: manual` | CAB meetings, chat sign-off |
| Requirement format | Issue forms, issue types, project fields | Work item types, required fields, process | Issue types, required fields, screens | Templates, specs folder | Whether people follow it |
| Work item linked to the change | `closingIssuesReferences`; `#123` | PR work item links; linking policy; `AB#123` | Keys in commits and branches | Commit and PR text | — |
| Deploy frequency | Deployments API, releases, environments | Runs of deployment stages, releases | Jira releases (fix versions) | Release workflow present | Deploys done by hand |

## 2. The variation problem

For each practice: the common ways teams do it, what normalizes into a deterministic fact, and what needs
judgment.

### PR validation

| Mechanism | Where Footing sees it | Deterministic? |
| --- | --- | --- |
| GitHub Actions `on: pull_request` | Workflow file | Yes: "a workflow runs on PRs". Whether it builds and tests needs `ci.workflows` steps (ADR-0020's CI definitions as facts). |
| Required status checks (ruleset or classic) | Rules API | Yes: "a passing check is required to merge", with check names. |
| External CI reporting to GitHub (Azure Pipelines for GitHub, Jenkins, CircleCI) | Check runs on recent PRs; required check names | Yes for "something runs"; the name maps to a system through a signature list (`Jenkins`, `Azure Pipelines`, `continuous-integration/jenkins/pr-merge`). |
| ADO YAML with `pr:` trigger (GitHub-hosted repo) or build validation policy (ADO repo) | YAML file; policy configurations | Yes. Note: for ADO repos the YAML `pr:` trigger is ignored; build validation policy is what triggers PR builds (from memory, verify). So the file grep in `gates.pr-validation` is wrong for ADO repos: `trigger:` does not mean PR validation. |
| ADO classic build + build validation policy | Policy configurations + build definitions | Yes, entirely from the API. No file exists. |
| Jenkins multibranch with PR discovery | Jenkinsfile + statuses on PRs | Partly: the file says a pipeline exists; PR statuses say it runs. |
| GitLab `rules: if $CI_PIPELINE_SOURCE == "merge_request_event"` | `.gitlab-ci.yml`; project setting | Yes. |

Normalized fact: `ci.pr_validation = { runs: yes|no|unknown, required: yes|no|unknown, mechanisms[] }`.
Judgment needed only for "does the PR pipeline actually build and test", when the steps are in templates
Footing can't read. Even then, a cheaper answer exists: recent PRs show check names and durations.

### Manual checkpoint

| Mechanism | Where | Deterministic? |
| --- | --- | --- |
| `ManualValidation@` / `ManualIntervention@` task | YAML | Yes (already grepped). |
| Jenkins `input` step | Jenkinsfile | Mostly. The current regex `\binput\s*\(` also matches any function named `input`. Needs a stricter pattern. |
| GitLab `when: manual` | `.gitlab-ci.yml` | Ambiguous. Often used for optional jobs (a manual "deploy to sandbox") that are not gates. The job's `environment` and stage decide. |
| GitHub environment required reviewers / wait timer | Environments API | Yes. Plus which jobs deploy to that environment (workflow file). |
| GitHub custom deployment protection rule (an App, e.g. ServiceNow, Datadog) | Environments API | The rule's presence is deterministic; whether it is automated or waits for a human depends on the App. A signature list of known Apps plus a declaration. |
| ADO environment approval check | Checks API | Yes. |
| ADO environment automated checks (Invoke REST API, Azure Monitor, business hours) | Checks API | Yes, and they are automated gates: good, not bad. |
| ADO classic pre-deploy approval | Release definitions | Yes; `isAutomated` distinguishes (from the response sample, [Definitions - Get](https://learn.microsoft.com/en-us/rest/api/azure/devops/release/definitions/get)). |
| ADO classic gates incl. ServiceNow | Release definitions | Presence is deterministic. Whether the ServiceNow change is a standard (pre-approved) change or a CAB review is not in the pipeline; it is in ServiceNow. |
| ServiceNow CAB ticket raised by hand, approval in a meeting | Nowhere | Not knowable without a declaration or a ServiceNow plugin. |
| "Release manager clicks run" (no trigger on the prod stage) | YAML trigger config; runs API (who started the run) | Partly: a deploy stage with no automatic trigger is a manual start. Run history shows `reason: manual` (from memory, verify). |

Normalized fact: `delivery.checkpoints = [{ environment, envClass, kind: human-approval | wait | automated-check | external-change | manual-start, mechanism, source, confidence }]`.
A check then asks a narrow question: "is there a human approval before production that isn't automated?"
Judgment is only needed where a mechanism is opaque (an unknown App, a REST gate whose purpose is unclear,
steps in an unreadable template) and then over a small evidence bundle.

The direction of the check matters. Footing's Level 4 says automated checks *replace* manual checkpoints.
A production approval is not automatically bad: regulated teams must have one. The agent-readiness concern
is narrower: does an agent's change get from PR to a non-production environment without waiting for a
person, and is production gated by evidence (tests, health checks) rather than by a person reading a diff?
Splitting `envClass: production | non-production` keeps that distinction honest.

### Requirement format

| Mechanism | Where | Deterministic? |
| --- | --- | --- |
| GitHub issue templates / issue forms (`.github/ISSUE_TEMPLATE/*.yml` with required fields) | Repo | Yes: a form with a required "acceptance criteria" field is parseable YAML. |
| GitHub issue types and issue fields (org) | API | Yes for "types exist"; mapping to "story with AC" is a convention. |
| ADO work item types, Acceptance Criteria field, required fields, work item templates | API (process) | Yes for "the field exists and is required". Whether people fill it is a sample question. |
| Jira issue types, required fields, field configurations, workflow validators | API (often admin-only) | Partly; validators aren't in createmeta. |
| Acceptance criteria as a heading or Given/When/Then in the description | Work item text | Structural presence is a regex over text (`^#+\s*acceptance criteria`, `\bgiven\b.*\bwhen\b.*\bthen\b`). Quality needs judgment. |
| Specs in the repo (`docs/specs/**`, RFCs, ADRs) | Repo | Presence yes; that work items link to them, a sample question. |
| PR links to the work item | Commits, PR bodies, platform links, ADO linking policy | Yes: share of the last N merged PRs with a recognized key or link. |

Normalized facts: `work.config` (types, required fields, templates: what the tracker enforces) and
`work.items_sample` (structural features of the last N items: has AC field filled, AC section found,
length bucket, linked PR count). Judgment: "are these requirements specific enough for an agent to start
from?" over a sample, opt-in.

### Others in brief

- **Code review.** Required reviews (rules, ADO minimum reviewers, GitLab approvals) are deterministic.
  Whether reviews happen is a sample: share of merged PRs with an approval by someone other than the author.
  Bot reviewers (Copilot code review, CodeRabbit) are a signature list over reviewer logins, needed for
  Factory's `automated_pr_review`.
- **Deploy and release.** Deploy events ([deploy-events spec](../specs/deploy-events.md)) are already the
  normalized form. Platform sources (GitHub deployments, ADO stage runs to production environments, GitLab
  deployments, release tags) can feed the same event shape as pull sources. Hand deploys are invisible.
- **CI speed.** PR run duration p50 over the last N runs is deterministic on every CI that reports runs.

## 3. Proposed model

Four parts. The principle: **checks are always over facts. Judgment produces facts, it doesn't produce
scores.** That keeps canonical scoring in one engine whatever the evidence was.

### 3.1 Normalized platform facts

A fact describes the *practice*, with a `mechanisms[]` list that says *how* this repo does it. Checks read
the practice; the UI shows the mechanism. Mapping mechanisms to practices is data, in a signature list
like the tool families of ADR-0020 (`ManualValidation@` → `human-approval`, `Jenkins` check name →
`ci:jenkins`, ServiceNow App id → `external-change`).

| Fact | Shape (sketch) | Producers |
| --- | --- | --- |
| `branch.default.rules` | `{ requiresPr, minApprovals, codeOwnerReview, requiredChecks[], blocksForcePush, source: ruleset\|classic\|ado-policy\|gitlab, confidence }` | GitHub, ADO, GitLab connectors |
| `ci.pr_validation` | `{ runs, required, mechanisms[{kind, ref, required}] }` | `ci.workflows` analyzer + connectors + recent PR checks |
| `ci.pr_feedback` | `{ p50Minutes, p90Minutes, sampleSize, window }` | GitHub runs, ADO builds, GitLab pipelines |
| `delivery.environments` | `{ name, envClass, deployedBy[] (workflow/stage refs) }[]` | YAML analyzer + connectors |
| `delivery.checkpoints` | see section 2 | connectors + YAML analyzer + declarations + judgment |
| `pulls.merged_sample` | aggregates over last N merged PRs: `{ n, reviewedByOther, botReviewed, checksPassed, linkedWorkItem }` as counts | connectors (GraphQL / ADO PR API) |
| `work.links` | `{ system, project, share }[]` from issue keys in commits, branches, PR titles | analyzer over clone history; connectors for platform links |
| `work.config` | `{ system, project, types[], requiredFields[], acField?: bool, templates? }` | tracker plugins, ADO connector |
| `work.items_sample` | `{ n, window, acPresent, acSection, descLengthBuckets, linkedToPr }` as counts; item text by reference only | tracker plugins |
| `process.declared` | see 3.3 | strategy repo or in-repo file |

Every fact keeps the existing `confidence` (`exact | derived | heuristic | unavailable`). Two values are
worth adding: `declared` (a team said so) and `judged` (a calibrated judgment produced it). Checks can
then set what they accept, for example "`declared` counts for this health check, not for a level".

### 3.2 Evidence bundles for judgment

Where a fact can't be derived, a judgment run fills it. The judge gets a bundle, not a repo:

```yaml
# Built by the runner, stored by reference (files.content_ref style), hashed for the cache
bundle: delivery-checkpoints
inputs:
  pipelineFiles: [azure-pipelines.yml]          # from the clone
  unresolvedTemplates: ["deploy.yml@templates"]  # named, not fetched
  platform:
    environments: [{ name: prod, checks: [{ type: "Invoke REST API", url_host: "itsm.example.com" }] }]
  declared: { changeApproval: { kind: servicenow, environments: [production] } }
output:                                          # the judge must return this shape (JSON Schema)
  checkpoints: [{ environment, kind, mechanism, quote, confidence }]
```

The judge's answer is validated against the schema and stored as `delivery.checkpoints` with
`confidence: judged`, the model, the rubric version and the bundle hash. The cache key is the bundle hash,
so nothing is judged twice. Calibration examples per rubric (ADR-0006) cover the common mechanisms.

Use judgment for:

- pipeline steps whose meaning isn't in a signature list ("is this script a test run?");
- opaque gates (REST gates, unknown protection-rule Apps);
- requirement quality over a work-item sample (opt-in, see 3.5);
- checking a declaration against evidence ("the team says ServiceNow; does any config point to it?").

### 3.3 Declaring a team's own process

A team should be able to say "production goes through ServiceNow CAB" once, and have that shown, not
punished as unknown. The declaration belongs in the strategy repo (ADR-0020) next to goals and "won't
adopt", or in a small file in the repo:

```yaml
# footing.strategy.yaml, teams.payments
process:
  changeApproval:
    kind: servicenow-cab          # from a known list: servicenow-standard-change, servicenow-cab, jira-approval, …
    environments: [production]
    automated: false              # a CAB meeting; set true for pre-approved standard changes
    evidence: "https://itsm.example.com/kb/payments-change-process"
  workTracking:
    system: jira
    projects: [PAY]
```

Rules:

1. A declaration is a fact with `confidence: declared`. It never upgrades a deterministic negative ("no
   required check") to a pass. It fills an `unknown`.
2. Where Footing can, it **verifies**: a ServiceNow gate in an ADO release definition or a ServiceNow
   custom protection rule on a GitHub environment turns `declared` into `declared+observed`. The UI says
   which.
3. A declared manual checkpoint is still manual. For the Level 4 question it counts as a human approval
   before production. The team isn't penalized for *where* it is configured, but the canonical answer to
   "is production gated by a person" stays the same. If the team considers that right, "won't adopt" with
   a reason is the visible outcome (ADR-0015).
4. A declaration of the work tracker is mostly a hint for the tracker plugin (which project to sample). The
   `work.links` fact from history usually finds it anyway; a mismatch is worth showing.

### 3.4 Keeping canonical scoring comparable

- **Score the practice, not the tool.** A check says "a passing pipeline is required to merge", never "a
  GitHub ruleset exists". Three mechanisms pass the same check.
- **Unknown is a result, not a fail.** Today a classic-pipeline ADO repo fails `gates.pr-validation`.
  With the platform fact it passes or fails on evidence. Without it (no rights, no connector) it should be
  `unknown`, which already makes the level `unconfirmed` ([rule-packs spec](../specs/rule-packs.md)).
  Company rollups should show coverage ("checkpoint data known for 72% of repos") next to the pass rate.
- **Fixed rules for confidence.** Each check states which confidences it accepts. Suggested default for
  levelled checks: `exact`, `derived`, `judged` (with calibration passed); `declared` only for health.
- **Fixed sampling.** Sample size, window and selection are pack parameters, not team settings: "the last
  20 merged PRs in 90 days, most recent first". Fewer than a minimum (say 5) gives `unknown`, not a ratio
  of 1/1.
- **Judgment is categorical.** The judge fills an enum (`human-approval`, `automated-check`, …) with a
  quote, not a 0–1 score. Enums compare across teams; free scores drift with models.
- **Version boundaries.** Signature lists and rubrics are pack content. A change is a new pack version, and
  charts mark it (ADR-0006).

### 3.5 Sampling and privacy

Work items and PR text can carry customer names, incident details and security issues. Footing's default
visibility is open to every employee (ADR-0015), so anything stored is effectively public inside the
company.

- **Store structure, not text.** The default `work.items_sample` holds counts and booleans: field filled,
  AC heading matched, length bucket, link present. No titles, no descriptions, no assignees.
- **Text only for judgment, only by opt-in.** The company enables "judge requirement quality" per tracker
  project. The runner reads text, the judge runs, the text is dropped. Stored output is the per-criterion
  result and, if allowed, short quotes; quotes can be turned off.
- **Exclude by query.** Security, HR and incident projects are excluded in config (JQL `project not in`,
  area-path filters). Items with restricted security levels are skipped, also if the reader can see them.
- **Least privilege.** The reader identity gets read-only scopes and no admin scopes. Config Footing can't
  read is `unavailable`, not a reason to ask for admin.
- **No people.** No per-person metric is stored (ADR-0015). Samples keep ids and hashed authors only to
  de-duplicate, and only aggregates leave the runner.
- **Deterministic samples.** Same inputs, same sample: selection by date, not random, so a re-run gives the
  same bundle hash and hits the judgment cache.

## 4. Prior art

| Tool | How it handles platform signals | What to take | What to avoid |
| --- | --- | --- | --- |
| **OpenSSF Scorecard** | Branch-Protection reads protection settings; five settings need an admin token, and without one it scores only what a non-admin can see ([checks](https://github.com/ossf/scorecard/blob/main/docs/checks.md)). The Action suggests a fine-grained PAT with Administration: read for classic protection ([scorecard-action](https://github.com/ossf/scorecard-action/blob/main/docs/authentication/fine-grained-auth-token.md)). CI-Tests looks for CI system names in check runs and statuses on recent merged PRs; Code-Review looks at review results on recent changes (about the last 30 per secondary sources, verify). GitLab is supported since v4.12 ([OpenSSF](https://openssfv2.lfprojects.linuxfoundation.org/blog/2023/08/28/openssf-scorecard-launches-v4-12-with-support-for-gitlab/)); Azure DevOps is experimental, without Branch-Protection, per one vendor blog ([Safeguard](https://safeguard.sh/resources/blog/openssf-scorecard-v5-1-azure-devops-support)). | Observing *behaviour* on recent PRs (did checks run, was it reviewed) works across CI systems. Partial credit with a stated reason when rights are missing. Detecting CI by check names. | A 0–10 score that silently changes with token rights. Footing should say `unknown` for the part it can't see, not score lower. |
| **Backstage Tech Insights** | Fact retrievers collect facts per catalog entity on a schedule; fact checkers (default: json-rules-engine) evaluate checks; scorecards aggregate ([jsonfc](https://backstage.io/docs/reference/plugin-tech-insights-backend-module-jsonfc)). Spotify's Soundcheck has collectors per integration ([Soundcheck](https://backstage.spotify.com/docs/plugins/soundcheck/core-concepts/fact-collectors)). | The same split Footing has (ADR-0005): retrievers are plugins, checks are data. Validates the plugin-adds-facts-only rule. | Facts keyed by entity need a catalog; Footing's repo-first model avoids that. |
| **Cortex** | Scorecard rules are CQL queries over entity metadata and live integration data ([Cortex](https://docs.cortex.io/standardize/scorecards)). | Integration-backed rules for Jira, ServiceNow, PagerDuty exist as off-the-shelf rules; a sign of which integrations customers want. | A query language per rule is harder to review than Footing's typed checks (ADR-0006). |
| **OpsLevel** | Rubric with levels and categories; check types include repo file, repo search and custom event checks, which accept arbitrary JSON mapped to a service with jq ([checks](https://docs.opslevel.com/docs/checks-and-filters), [custom event](https://docs.opslevel.com/docs/custom-event-checks), [rubrics](https://docs.opslevel.com/docs/getting-started-with-rubrics)). Scorecards are scoped standards that don't affect the rubric level. Campaigns are time-boxed. | Custom event checks are a cheap escape hatch: a team pushes a JSON fact ("CAB process: yes") from its own tooling. Footing's equivalent is the deploy-events push endpoint, generalized to "fact events". Scorecards outside the level match ADR-0020's team packs. | — |
| **Port** | Scorecard rules compare entity properties to static values; levels per rule; no weights ([Port](https://docs.port.io/promote-scorecards/)). | Model the platform data as properties first, then rules are trivial. | Static comparisons can't express "share of last N PRs"; Footing needs aggregates in the fact. |
| **Four Keys** (Google) | Events from source control and CI into BigQuery; deployments from CI; incidents are GitHub issues with an `incident` label, joined to a deployment id ([Google Cloud](https://cloud.google.com/blog/products/devops-sre/using-the-four-keys-to-measure-your-devops-performance), [DORA](https://dora.dev/guides/dora-metrics-four-keys)). | Conventions beat integrations: one label and one id make change failure rate computable. Footing's deploy event is the same idea. | Per-team dashboards of DORA numbers invite ranking. Footing uses them as facts behind health checks only. |
| **Sleuth, LinearB, Faros** | Connect source control, CI/CD, issue trackers and incident tools; deployments from CI/CD or deploy tracking ([Sleuth](https://www.sleuth.io/post/dora-metrics/), [LinearB](https://linearb.io/blog/dora-engineering-metrics/), [Faros](https://www.faros.ai/blog/best-dora-metrics-tools-2026)). Vendors disagree on how to compute change failure rate. | Expect to support several deploy sources; let teams say which one is authoritative. | Metric definitions that differ by tool. Footing should define its few metrics in the spec and keep them fixed. |
| **Factory Agent Readiness** | A Droid agent judges each criterion and uses `gh` for platform data; criteria include `fast_ci_feedback`, `deployment_frequency`, `backlog_health`, `issue_labeling_system`, `automated_pr_review`, `branch_protection`; no access means "skipped" ([overview](https://docs.factory.ai/agent-readiness/overview), [analysis](2026-12-08-agent-readiness-analysis.md)). | The criteria list is a good map of what customers expect. `gh` shows that the GitHub API alone answers most of them. | Skipped criteria leaving the denominator hides missing data; model-decided applicability varies between runs. |

The common lesson: the tools that last define the practice in their own terms, collect facts through
pluggable sources, observe recent behaviour where config is unreadable, and are explicit about missing
data. None of them judges platform config with a model by default.

## 5. Recommendation

### Placement (ADR-0020)

| Piece | Kind | Why |
| --- | --- | --- |
| `ci.workflows` incl. `environment:`, `ManualValidation@`, triggers, unresolved templates | Built-in analyzer (already planned, Phase 2) | Repo-only, free with the clone. |
| `work.links` (issue keys in commits, branches, PR titles) | Built-in analyzer | Free with the clone history; tells which tracker and project a repo uses, with no tracker access. |
| GitHub: rules, classic protection fallback, environments, PR sample, PR run durations | Built-in connector facts | Every GitHub deployment needs them; a few calls per repo. |
| ADO: policy configurations, build definitions, environments + checks, classic release definitions, PR sample, PR builds | Built-in connector facts | ADO keeps this out of the repo; without it ADO repos are mis-scored. Cheap: per project. |
| Azure Boards (`work.config`, `work.items_sample`) | Optional capability of the ADO connector, off by default | Same auth and org; text handling needs the opt-in. |
| Jira, Linear, ServiceNow, Jenkins, GitLab | Plugins | Not in every deployment; each needs its own auth and mapping. |
| Platform checks | `footing-core` for PR validation and checkpoints (they replace today's grep); `footing-delivery` and `footing-task-discovery` for the rest | Level 4 already claims these practices. Breadth stays optional. |
| Opaque mechanisms, requirement quality, declaration checks | Agent judgment, producing facts | Only where reading is needed. |
| Team declarations | Strategy file (`teams.*.process`) | Same place as goals and "won't adopt". |

### Phases

1. **Now (pack fix, no new code).** Stop failing what Footing can't see. For ADO-hosted repos, the file
   form of `gates.pr-validation` can only prove a pass; with no file evidence the result should be
   `unknown`, not `fail`. Tighten the regex in `gates.no-manual-steps`: Jenkins `input` only as a step
   (`^\s*input\s*\(` or `input message:`), GitLab `when: manual` only on jobs with an `environment`.
   Drop `trigger:` as evidence of PR validation for ADO repos.
2. **Phase 2 (with CI definitions as facts).** `ci.workflows` with environments, manual steps and
   unresolved external templates; `work.links` from history.
3. **Phase 4 (platform facts, already in the backlog).** GitHub and ADO connector facts above;
   `ci.pr_validation`, `branch.default.rules`, `delivery.checkpoints`, `pulls.merged_sample`,
   `ci.pr_feedback`. Footing-core's gates checks move to these facts, with the file grep as one mechanism.
   Strategy-file declarations.
4. **Phase 4–5 (plugins and judgment).** Jira and Azure Boards structure (no text). Then opt-in
   requirement-quality judgment over samples. ServiceNow and Jenkins plugins when a company asks.

### The first checks

1. **`gates.pr-validation` on platform evidence: a passing pipeline is required to merge into the default
   branch.** Sources: GitHub ruleset or classic required checks; ADO build validation policy; GitLab
   "pipelines must succeed"; fallback "checks ran on recent PRs". Why first: it is the single most useful
   gate for agent work (an agent's PR gets feedback before a human looks), it is cheap and deterministic,
   and it fixes today's wrong fails for ADO classic pipelines and external CI.
2. **`gates.no-manual-approvals` on platform evidence: no human approval before non-production
   environments, and production is gated by automated checks.** Sources: GitHub environment protection
   rules, ADO environment checks, classic pre-deploy approvals and gates, YAML manual steps, declarations.
   Why: it closes the gap named in `gates.yaml` itself, and it is where team variation is largest, so the
   declaration and `unknown` rules get exercised early.
3. **`branch.default.protected` (health): PRs are required and at least one review by someone other than
   the author.** Sources: rules / classic protection / ADO minimum reviewers / GitLab approvals. Why: one
   API call, factored from the same data as check 1, and it is Factory's and Scorecard's most common
   platform check.
4. **`requirements.linked` on behaviour: most of the last N merged PRs link to a work item.** Sources:
   `work.links` from history, PR bodies, `closingIssuesReferences`, ADO PR work item links. Why: it measures
   the requirement practice across every tracker without reading the tracker. It needs no plugin and no
   text, and it turns the repo-health "standard requirement format" from "a template exists" into "people
   use it".
5. **`ci.fast-feedback` (footing-delivery): PR pipeline p50 under a threshold.** Sources: GitHub runs,
   ADO PR builds. Why: Factory's `fast_ci_feedback`, cheap with the same calls, and directly about agent
   loop time. Optional because the threshold is a judgment call per stack.

Requirement *quality* (judging work item text) is deliberately not in the first five. It is the most
sensitive and the most variable; it should follow once `work.links` shows which trackers matter and the
company has decided on the privacy opt-in.

## Open points

- The exact effective-rules behaviour for org rulesets through `GET /repos/{o}/{r}/rules/branches/{branch}`
  needs a test against a real org; so does the permission the ADO checks API needs for a service principal.
- Jira tier budgets under points-based limits weren't found; measure in a pilot.
- Whether to accept judgment (`judged`) in levelled checks at all, or only in health, until calibration
  data exists for platform rubrics.
- Whether declarations live only in the strategy repo or also in the repo (`.footing/process.yaml`). The
  strategy repo keeps one place to review; the repo keeps it next to the code.
