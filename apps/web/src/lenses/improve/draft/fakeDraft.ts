import type { RepoDetail } from "@footing/api-contract";

// PROTOTYPE: stands in for the server's draft job (docs/specs/improve-flow.md#propose-and-apply). A real
// draft comes from an agent run in a sandbox, with facts and templates from Footing (see "How drafts get
// made"); this one is built from the repo's facts so the screens show plausible content. Nothing here
// leaves the browser.

export type Remedy = "draft" | "draft-with-input" | "guided" | "outside-repo";

export interface DraftQuestion {
  id: string;
  label: string;
  /** Footing's guess from the repo, shown prefilled; the person corrects it. */
  guess: string;
  source: string;
}

export interface DraftFile {
  path: string;
  /** null when the file is new. */
  before: string | null;
  after: string;
  /** One line for the reviewer: what the file does for the repo (not which check it satisfies). */
  why: string;
}

/** What the draft does to one check, judged on the patched tree. */
export interface Outcome {
  checkId: string;
  /** pass: passes with this change; after-checklist: passes once the "still yours" steps are done;
   * unknown: Footing can't tell from the repo. */
  state: "pass" | "after-checklist" | "unknown";
  note?: string;
}

export interface Draft {
  files: DraftFile[];
  /** Mechanical changes made by running a tool, summarized rather than shown line by line. */
  bulk?: { files: number; changes: number; tool: string; sample: DraftFile };
  /** For a change that comes as a series of pull requests: the whole plan, this one first. */
  series?: string[];
  /** Steps outside the patch: shown as a checklist and copied into the PR description. */
  followUps: string[];
  /** Places in the draft the person should fill in or confirm. */
  todos: number;
  outcomes: Outcome[];
  /** How the draft was checked beyond the pack's checks, e.g. a lint run on the patched copy. */
  verified?: string;
  /** The pre-PR assessment loop: what the checks and the judge said about each revision, and whether the
   * agent fixed it. "open" items are shown to the person and hold back the level promise. */
  rounds?: Round[];
}

export interface Round {
  round: number;
  by: "checks" | "judge";
  said: string;
  result: "fixed" | "open";
}

/** Ways to turn on enforcement without breaking the next build (improve-flow.md#changes-that-need-cleanup-first). */
export type LintRoute = "baseline" | "fix-all" | "clean-only";

export interface LintFindings {
  total: number;
  autofix: number;
  manualFiles: number;
  rules: Array<{ rule: string; what: string; count: number; autofix: boolean }>;
  command: string;
}

function hash(s: string): number {
  let h = 7;
  for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
}

function primaryTech(r: RepoDetail): string {
  return r.tech[0] ?? "typescript";
}

/** A CI pipeline file for the repo's platform: GitHub Actions or Azure Pipelines. */
function pipeline(r: RepoDetail, name: string, steps: string[]): { path: string; body: string } {
  if (r.platform === "azure-devops")
    return {
      path: `pipelines/${name}.yml`,
      body: `# Runs on every pull request once added as a build validation policy.\ntrigger: none\npool:\n  vmImage: ubuntu-latest\nsteps:\n${steps.map((s) => `  - script: ${s}`).join("\n")}\n`,
    };
  return {
    path: `.github/workflows/${name}.yml`,
    body: `name: ${name}\non: [pull_request]\njobs:\n  ${name}:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n${steps.map((s) => `      - run: ${s}`).join("\n")}\n`,
  };
}

function protection(r: RepoDetail, job: string): string {
  return r.platform === "azure-devops"
    ? `Add the ${job} pipeline as a required build validation: Project settings → Repositories → ${r.name} → Policies → main.`
    : `Make the ${job} job a required status check: Settings → Rules → Rulesets → main.`;
}

function commands(tech: string): { build: string; test: string; lint: string; fix: string } {
  if (/dotnet|c#|csharp/i.test(tech))
    return {
      build: "dotnet build",
      test: "dotnet test",
      lint: "dotnet format --verify-no-changes",
      fix: "dotnet format",
    };
  if (/python/i.test(tech))
    return { build: "pip install -e .", test: "pytest", lint: "ruff check .", fix: "ruff check --fix ." };
  if (/go/i.test(tech))
    return {
      build: "go build ./...",
      test: "go test ./...",
      lint: "golangci-lint run",
      fix: "golangci-lint run --fix",
    };
  if (/java|kotlin/i.test(tech))
    return {
      build: "./gradlew build",
      test: "./gradlew test",
      lint: "./gradlew check",
      fix: "./gradlew spotlessApply",
    };
  return { build: "npm ci && npm run build", test: "npm test", lint: "npm run lint", fix: "npm run lint -- --fix" };
}

/** What turning on the linter would find today. Real Footing runs the linter on a copy of the default branch. */
export function lintFindings(r: RepoDetail): LintFindings {
  const tech = primaryTech(r);
  const h = hash(r.name);
  const total = 300 + (h % 2200);
  const shares = [0.42, 0.27, 0.19, 0.12];
  const names: Array<[string, string, boolean]> = /dotnet|c#|csharp/i.test(tech)
    ? [
        ["IDE0005", "unnecessary using directives", true],
        ["IDE0161", "file-scoped namespaces", true],
        ["CA1822", "members that could be static", false],
        ["CA2007", "missing ConfigureAwait", false],
      ]
    : /python/i.test(tech)
      ? [
          ["F401", "unused imports", true],
          ["I001", "unsorted imports", true],
          ["E501", "lines too long", false],
          ["B006", "mutable default arguments", false],
        ]
      : [
          ["no-unused-vars", "unused variables", false],
          ["prefer-const", "let that could be const", true],
          ["eqeqeq", "== instead of ===", true],
          ["no-explicit-any", "explicit any", false],
        ];
  const rules = names.map(([rule, what, autofix], i) => ({
    rule,
    what,
    autofix,
    count: Math.round(total * (shares[i] ?? 0)),
  }));
  const autofix = rules.filter((x) => x.autofix).reduce((n, x) => n + x.count, 0);
  return {
    total: rules.reduce((n, x) => n + x.count, 0),
    autofix,
    manualFiles: Math.max(3, Math.round((total - autofix) / 9)),
    rules,
    command: commands(tech).lint,
  };
}

/** Questions asked before drafting, for topics whose remedy is draft-with-input. */
export function questionsFor(topic: string, r: RepoDetail): DraftQuestion[] {
  if (topic === "architecture-docs")
    return [
      {
        id: "purpose",
        label: "What does this service do, in a sentence?",
        guess: `${r.name} handles ${r.name.replace(/[-_]/g, " ")} for the ${r.namespace} group.`,
        source: "Guessed from the repo name and README title.",
      },
      {
        id: "parts",
        label: "What are its main parts?",
        guess: "api/ (HTTP handlers), domain/ (business rules), data/ (database access)",
        source: "Read from the top-level folders.",
      },
      {
        id: "rule",
        label: "One rule a newcomer (or an agent) must not break",
        guess: "",
        source: "Footing can't tell this from the code. Leave it empty to get a TODO.",
      },
    ];
  if (topic === "requirements-format")
    return [
      {
        id: "tracker",
        label: "Where does this team track work?",
        guess: r.platform === "azure-devops" ? "Azure Boards" : "GitHub Issues",
        source: "From work item links in recent commits.",
      },
      {
        id: "sections",
        label: "Sections every requirement should have",
        guess: "Problem, Acceptance criteria, Out of scope",
        source: "Your company's default.",
      },
    ];
  return [];
}

/** The draft for a topic. answers come from questionsFor; notes is the "draft again" text; route is for lint. */
export function draftFor(
  topic: string,
  r: RepoDetail,
  answers: Record<string, string>,
  notes: string,
  route: LintRoute = "baseline",
): Draft {
  const tech = primaryTech(r);
  const cmd = commands(tech);
  const noteLine = notes.trim() ? `\n<!-- Redrafted with your notes: ${notes.trim()} -->\n` : "";
  switch (topic) {
    case "agents-md":
      return {
        files: [
          {
            path: "AGENTS.md",
            before: null,
            why: "Tells agents and new people how to build, test and change this repo. Commands come from the repo's own build files; the rest was written by reading the code.",
            after: `# ${r.name}
${noteLine}
Guidance for coding agents (and new people) working in this repo.

## Build and test

- Build: \`${cmd.build}\`
- Test: \`${cmd.test}\`
- Lint: \`${cmd.lint}\`

## Layout

- \`src/\`: application code
- \`tests/\`: tests; add one next to any change you make

## Conventions

- Keep changes small and focused; one concern per pull request.
- Don't commit secrets or generated files.
`,
          },
        ],
        followUps: [],
        todos: 0,
        outcomes: [{ checkId: "agents-md.present", state: "pass" }],
        verified: "Every command in the file was found in the repo's build files.",
        rounds: [
          {
            round: 1,
            by: "judge",
            said: `Commands accurate: "dotnet test --filter Unit" isn't how this repo runs tests (no Unit category exists).`,
            result: "fixed",
          },
          {
            round: 1,
            by: "judge",
            said: "Actionable: Layout lists folders but not which one holds the public API.",
            result: "fixed",
          },
          { round: 2, by: "judge", said: "All rubric criteria met.", result: "fixed" },
        ],
      };
    case "codeowners": {
      const team = r.teams[0] ?? "your-team";
      return {
        files: [
          {
            path: r.platform === "github" ? ".github/CODEOWNERS" : "CODEOWNERS",
            before: null,
            why: "Asks the owning team to review every change. The team comes from Footing's team settings, not a guess.",
            after: `# Default owners for everything in ${r.name}.\n* @${r.namespace}/${team}\n`,
          },
        ],
        followUps: [],
        todos: 0,
        outcomes: [
          { checkId: "codeowners.present", state: "pass" },
          { checkId: "codeowners.valid", state: "pass" },
        ],
        verified: `@${r.namespace}/${team} exists on the platform and can review.`,
      };
    }
    case "architecture-docs": {
      const purpose = answers.purpose ?? "";
      const parts = (answers.parts ?? "").split(/,\s*/).filter(Boolean);
      const rule = answers.rule ?? "";
      const agents = r.checks.some((c) => c.checkId === "agents-md.present" && c.status === "pass");
      return {
        files: [
          {
            path: "ARCHITECTURE.md",
            before: null,
            why: "Describes the parts of the service and the rules for changing them, so changes fit the existing design.",
            after: `# Architecture
${noteLine}
${purpose || "TODO: what this service does, in a sentence."}

## Parts

${parts.length ? parts.map((p) => `- ${p}`).join("\n") : "- TODO: the main parts and what each owns"}

## Patterns

- ${rule || "TODO: a rule a newcomer must not break"}
- TODO: how errors are handled and reported

## Decisions

Record significant decisions in \`docs/adr/\`.
`,
          },
          ...(agents
            ? [
                {
                  path: "AGENTS.md",
                  before: `# ${r.name}\n\n## Build and test\n\n- Test: \`${cmd.test}\`\n`,
                  after: `# ${r.name}\n\n## Build and test\n\n- Test: \`${cmd.test}\`\n\n## Patterns\n\nRead ARCHITECTURE.md before changing how parts talk to each other.\n`,
                  why: "Points agents at the new document before they change how parts connect.",
                },
              ]
            : []),
        ],
        followUps: [],
        todos: 1 + (purpose ? 0 : 1) + (parts.length ? 0 : 1) + (rule ? 0 : 1),
        outcomes: [
          { checkId: "architecture.documented", state: "pass" },
          { checkId: "architecture.patterns", state: "pass" },
        ],
        verified: "Every folder named under Parts exists in the repo.",
        rounds: [
          {
            round: 1,
            by: "checks",
            said: "Parts names data/, but the repo has db/.",
            result: "fixed",
          },
          ...(rule
            ? []
            : [
                {
                  round: 2,
                  by: "judge" as const,
                  said: "Patterns: no rule a reader could act on yet. Needs your input; the agent can't infer intent from the code.",
                  result: "open" as const,
                },
              ]),
        ],
      };
    }
    case "requirements-format": {
      const sections = (answers.sections ?? "Problem, Acceptance criteria").split(/,\s*/).filter(Boolean);
      const tracker = answers.tracker ?? "";
      const body = sections.map((s) => `## ${s}\n\n<!-- ${s.toLowerCase()} -->\n`).join("\n");
      return {
        files: [
          {
            path: ".github/ISSUE_TEMPLATE/requirement.md",
            before: null,
            why: "Gives every requirement the same sections, so whoever picks it up (person or agent) knows what done means.",
            after: `---\nname: Requirement\nabout: A change someone needs\n---\n${noteLine}\n${body}`,
          },
          {
            path: ".github/pull_request_template.md",
            before: null,
            why: "Asks each pull request to link the work it delivers.",
            after: `## What and why\n\n## Requirement\n\nLink to the ${tracker || "work item"}: \n\n## How it was tested\n`,
          },
        ],
        followUps: /boards|jira/i.test(tracker)
          ? [`Add the same sections to the work item template in ${tracker}; Footing can't change it from the repo.`]
          : [],
        todos: 0,
        outcomes: [
          { checkId: "requirements.template", state: "pass" },
          {
            checkId: "requirements.linked",
            state: "unknown",
            note: "measured on merged pull requests, so it shows after the next few",
          },
        ],
      };
    }
    case "compile-time-enforcement": {
      const f = lintFindings(r);
      const lint = pipeline(r, "lint", [cmd.lint]);
      const editorconfig: DraftFile = {
        path: ".editorconfig",
        before: null,
        why: "Formatting basics every editor follows.",
        after:
          "root = true\n\n[*]\nindent_style = space\nindent_size = 2\nend_of_line = lf\ninsert_final_newline = true\n",
      };
      const lintFile: DraftFile = {
        path: lint.path,
        before: null,
        why: "Runs the linter on every pull request, as a step alongside the repo's existing build.",
        after: lint.body,
      };
      if (route === "fix-all") {
        const manual = f.rules.filter((x) => !x.autofix);
        return {
          files: [],
          bulk: {
            files: Math.round(f.autofix / 7),
            changes: f.autofix,
            tool: cmd.fix,
            sample: /python/i.test(tech)
              ? {
                  path: "app/orders/service.py",
                  before: "import os\nimport sys\nfrom typing import List\nimport json\n",
                  after: "import json\nfrom typing import List\n",
                  why: "One file as an example.",
                }
              : {
                  path: "src/Orders/OrderService.cs",
                  before: "using System;\nusing System.Linq;\nusing System.Text;\n\nnamespace Orders\n{\n",
                  after: "using System;\n\nnamespace Orders;\n",
                  why: "One file as an example.",
                },
          },
          series: [
            `Automatic fixes: ${f.autofix.toLocaleString()} changes made by \`${cmd.fix}\`, no change in behaviour (this pull request)`,
            ...manual.map(
              (x) =>
                `Fix ${x.rule} (${x.what}): ${x.count.toLocaleString()} findings, drafted by an agent and split by folder`,
            ),
            "Turn on enforcement: the linter fails the build. Offered once the findings above are at zero.",
          ],
          followUps: [],
          todos: 0,
          outcomes: [
            { checkId: "style.configured", state: "pass" },
            {
              checkId: "style.enforced",
              state: "after-checklist",
              note: "passes when the last pull request in the series merges",
            },
          ],
          verified: `Footing built the patched copy and ran the tests: no failures. ${(f.total - f.autofix).toLocaleString()} findings remain for the next pull requests.`,
        };
      }
      if (route === "clean-only") {
        const clean = f.rules.filter((x) => x.count === 0).map((x) => x.rule);
        return {
          files: [editorconfig, lintFile],
          followUps: [protection(r, "lint")],
          todos: 0,
          outcomes: [
            { checkId: "style.configured", state: "pass" },
            { checkId: "style.enforced", state: "pass", note: "only for rules with no findings today" },
          ],
          verified: `Footing ran \`${cmd.lint}\` on the patched copy: 0 errors. ${clean.length ? `${clean.length} rules are errors; ` : "All 4 rules with findings stay warnings; "}the build stays green.`,
        };
      }
      return {
        files: [
          editorconfig,
          {
            path: ".lint-baseline.json",
            before: null,
            why: `Records today's ${f.total.toLocaleString()} findings so the build fails only on new ones. The file shrinks as they get fixed.`,
            after: `{\n  "recorded": "2026-12-08",\n  "total": ${f.total},\n  "rules": {\n${f.rules.map((x) => `    "${x.rule}": ${x.count}`).join(",\n")}\n  }\n}\n`,
          },
          lintFile,
        ],
        followUps: [protection(r, "lint")],
        todos: 0,
        outcomes: [
          { checkId: "style.configured", state: "pass" },
          { checkId: "style.enforced", state: "pass", note: "new findings fail the build" },
        ],
        verified: `Footing ran \`${cmd.lint}\` on the patched copy: 0 new findings, so the next build stays green.`,
      };
    }
    case "environment-abstraction":
      return {
        files: [
          {
            path: "compose.yaml",
            before: null,
            why: "Starts the service's database locally, so tests don't need a shared environment.",
            after:
              "services:\n  db:\n    image: postgres:16\n    environment:\n      POSTGRES_PASSWORD: local\n    ports: ['5432:5432']\n",
          },
        ],
        followUps: [
          "Check the database version matches what runs in production.",
          "Point the integration tests at the local database through configuration, not a hard-coded host.",
          "Write the first integration test in tests/integration/.",
        ],
        todos: 1,
        outcomes: [
          { checkId: "environment.local-dependencies", state: "pass" },
          { checkId: "tests.integration", state: "after-checklist", note: "no test is written yet" },
        ],
      };
    case "automated-gates": {
      const ci = pipeline(r, "ci", [cmd.build, cmd.test]);
      return {
        files: [
          {
            path: ci.path,
            before: null,
            why: "Builds and tests every pull request, using the commands the repo already has.",
            after: ci.body,
          },
        ],
        followUps: [protection(r, "ci")],
        todos: 0,
        outcomes: [
          {
            checkId: "gates.pr-validation",
            state: "after-checklist",
            note: "the file is there, but pull requests aren't blocked until the setting is on",
          },
        ],
      };
    }
    default:
      return { files: [], followUps: [], todos: 0, outcomes: [] };
  }
}

/** Steps for outside-repo topics: there is nothing to draft. */
export function stepsFor(topic: string, r: RepoDetail): string[] {
  if (topic === "archive-or-confirm")
    return [
      `Ask the owners whether ${r.name} is still used.`,
      "If not, archive it on the platform: it stays readable and Footing stops counting it.",
      "If it is, mark it as still in use and Footing won't ask again for 6 months.",
    ];
  return ["Follow the guide for this topic."];
}

/** A small line diff (LCS) for showing a change; fine for the few hundred lines a draft holds. */
export function lineDiff(before: string | null, after: string): Array<{ kind: " " | "+" | "-"; text: string }> {
  const a = before === null ? [] : before.split("\n");
  const b = after.split("\n");
  const n = a.length;
  const m = b.length;
  // dp[i * w + j]: length of the longest common run of a[i..] and b[j..].
  const w = m + 1;
  const dp = new Uint32Array((n + 1) * w);
  const at = (i: number, j: number) => dp[i * w + j] ?? 0;
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      dp[i * w + j] = a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
  const out: Array<{ kind: " " | "+" | "-"; text: string }> = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      out.push({ kind: " ", text: a[i] ?? "" });
      i++;
      j++;
    } else if (j >= m || (i < n && at(i + 1, j) >= at(i, j + 1))) out.push({ kind: "-", text: a[i++] ?? "" });
    else out.push({ kind: "+", text: b[j++] ?? "" });
  }
  return out;
}
