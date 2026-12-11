// Builds a demo database for the web app: made-up repos in a GitHub org and an Azure DevOps organization,
// collected and assessed weekly for six weeks, so every lens has data (levels, trends, opportunities,
// collect jobs). The checks run through the real rule engine over the made-up facts.
//
//   bun scripts/demo-data.ts [--db .data/demo.db] [--today 2026-12-08]
//   FOOTING_STORE__PATH=.data/demo.db bun run server
//
// Every name here is fictional (contoso). The database is rebuilt from scratch on each run.

import { existsSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { filesAnalyzer } from "@footing/analyzers";
import { type Assessment, type Fact, newId, type SuggestionAction, transition } from "@footing/domain";
import { memoryFileSource } from "@footing/ports/testing";
import {
  ENGINE_VERSION,
  evaluatePack,
  loadRulePackDir,
  packContentProbes,
  packPathPatterns,
  probeKey,
  recordSuggestions,
} from "@footing/rules";
import { openSqliteStore } from "@footing/store-sqlite";

const arg = (name: string, dflt: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? (process.argv[i + 1] ?? dflt) : dflt;
};
const dbPath = arg("db", ".data/demo.db");
const today = new Date(`${arg("today", new Date().toISOString().slice(0, 10))}T09:00:00.000Z`);

// Small deterministic RNG, so the demo is the same on every machine.
let seed = 42;
const rand = () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;
const daysBefore = (d: Date, n: number) => new Date(d.getTime() - n * 86_400_000);

const STACKS = [
  { languages: ["TypeScript"], frameworks: ["react", "vite"] },
  { languages: ["TypeScript"], frameworks: ["hono"] },
  { languages: ["C#"], frameworks: ["aspnetcore"] },
  { languages: ["Python"], frameworks: ["fastapi"] },
  { languages: ["Python"], frameworks: [] },
  { languages: ["Go"], frameworks: [] },
  { languages: ["HCL"], frameworks: ["terraform"] },
  { languages: ["Java"], frameworks: ["spring"] },
  { languages: ["TypeScript"], frameworks: ["svelte"] },
] as const;

interface DemoRepo {
  connectionId: string;
  namespace: string;
  name: string;
  /** Week index (0..5) from which the repo has an AGENTS.md; null = never. */
  agentsFrom: number | null;
  owners: string[] | null; // null = no CODEOWNERS
  codeownersErrors: string[];
  quietDays: number;
  archived: boolean;
  stack: (typeof STACKS)[number];
  /** Week index from which each practice is in place; null = never. */
  from: {
    lintConfig: number | null;
    lintEnforced: number | null;
    architecture: number | null;
    patterns: number | null;
    localDeps: number | null;
    integrationTests: number | null;
    prPipeline: number | null;
    manualStep: number | null; // a manual approval step in the pipeline, removed again at `manualUntil`
    manualUntil: number | null;
    templates: number | null;
  };
}

/** A week index from which something is true: often from the start, sometimes later, sometimes never. */
function weekFrom(pNow: number, pLater: number): number | null {
  const r = rand();
  return r < pNow ? 0 : r < pNow + pLater ? 1 + Math.floor(rand() * 5) : null;
}

const on = (from: number | null, w: number) => from !== null && w >= from;

/** The files a demo repo holds in week `w`, so the real `files` analyzer can read them. */
function filesFor(d: DemoRepo, w: number, ado: boolean): Record<string, string> {
  const f: Record<string, string> = { "README.md": `# ${d.name}\n` };
  const lang = d.stack.languages[0];
  if (d.agentsFrom !== null && w >= d.agentsFrom) {
    f["AGENTS.md"] = `# ${d.name}\n\nBuild and test with the commands below.\n${
      on(d.from.patterns, w) ? "\n## Patterns and conventions\n\nFollow the existing handlers in src/.\n" : ""
    }`;
  }
  const enforced = on(d.from.lintEnforced, w);
  const lintCmd =
    {
      TypeScript: "biome ci .",
      "C#": "dotnet format --verify-no-changes",
      Python: "ruff check .",
      Go: "golangci-lint run",
      HCL: "tflint",
      Java: "mvn checkstyle:check",
    }[lang] ?? "lint";
  if (on(d.from.lintConfig, w)) {
    const cfg =
      {
        TypeScript: "biome.json",
        "C#": ".editorconfig",
        Python: "ruff.toml",
        Go: ".golangci.yml",
        HCL: ".tflint.hcl",
        Java: "checkstyle.xml",
      }[lang] ?? ".editorconfig";
    f[cfg] = "# rules\n";
    if (lang === "C#")
      f["Directory.Build.props"] =
        `<Project><PropertyGroup><TreatWarningsAsErrors>${enforced}</TreatWarningsAsErrors></PropertyGroup></Project>\n`;
  }
  if (on(d.from.architecture, w)) f["docs/adr/0001-record-decisions.md"] = "# Record decisions\n";
  if (on(d.from.localDeps, w)) f["compose.yaml"] = "services:\n  db:\n    image: postgres:16\n";
  if (on(d.from.integrationTests, w)) f["tests/integration/smoke.test"] = "smoke\n";
  if (on(d.from.templates, w)) {
    if (ado) f[".azuredevops/pull_request_template.md"] = "## Work item\n\nAB#\n";
    else {
      f[".github/ISSUE_TEMPLATE/feature.md"] = "## Context\n## Acceptance criteria\n";
      f[".github/pull_request_template.md"] = "Closes #\n";
    }
  }
  if (on(d.from.prPipeline, w)) {
    const manual = on(d.from.manualStep, w) && !on(d.from.manualUntil, w);
    const steps = [`      - run: ${lang === "C#" ? "dotnet build && dotnet test" : "make test"}`];
    if (enforced && lang !== "C#") steps.push(`      - run: ${lintCmd}`);
    if (ado) {
      f["azure-pipelines.yml"] =
        `trigger:\n  - main\npr:\n  - main\nsteps:\n${steps.join("\n").replace(/run:/g, "script:")}\n${
          manual ? "  - task: ManualValidation@0\n" : ""
        }`;
    } else {
      f[".github/workflows/ci.yml"] = `on: [pull_request]\njobs:\n  check:\n    steps:\n${steps.join("\n")}\n`;
    }
  }
  return f;
}

const GH_NAMES = {
  contoso: [
    "checkout-web",
    "checkout-api",
    "identity",
    "catalog",
    "search",
    "notifications",
    "billing",
    "orders",
    "inventory-svc",
    "design-system",
    "docs-site",
    "mobile-bff",
    "pricing",
    "returns",
    "shipping",
    "feature-flags",
  ],
  "contoso-labs": [
    "agent-playground",
    "rag-experiments",
    "eval-harness",
    "prompt-library",
    "spike-graphql",
    "old-hackathon",
  ],
};
const ADO_NAMES = {
  Payments: ["payments-core", "payments-gateway", "ledger", "fraud-rules", "settlement-batch", "payments-infra"],
  Platform: ["build-templates", "shared-pipelines", "cluster-config", "legacy-portal", "reporting-etl"],
};
// Who owns what: mostly the team that fits the namespace, sometimes another team, sometimes nobody.
const HOME_TEAM: Record<string, string[]> = {
  contoso: ["@contoso/web", "@contoso/web", "@contoso/identity", "@contoso/data"],
  "contoso-labs": ["@contoso/data"],
  Payments: ["@contoso/payments"],
  Platform: ["@contoso/platform"],
};

function makeRepos(): DemoRepo[] {
  const out: DemoRepo[] = [];
  const add = (connectionId: string, groups: Record<string, string[]>) => {
    for (const [namespace, names] of Object.entries(groups))
      for (const name of names) {
        const r = rand();
        const quiet = name.includes("legacy") || name.includes("hackathon") || name.includes("spike");
        out.push({
          connectionId,
          namespace,
          name,
          agentsFrom: r < 0.25 ? 0 : r < 0.6 ? 1 + Math.floor(rand() * 5) : null,
          owners: rand() < 0.2 ? null : rand() < 0.15 ? [] : [pick(HOME_TEAM[namespace] ?? ["@contoso/web"])],
          codeownersErrors: rand() < 0.08 ? ["line 4: unknown owner @contoso/old-team"] : [],
          quietDays: quiet ? 400 + Math.floor(rand() * 500) : Math.floor(rand() * 90),
          archived: name === "old-hackathon",
          stack: name.includes("infra") || name.includes("cluster") ? (STACKS[6] as DemoRepo["stack"]) : pick(STACKS),
          from: (() => {
            const lintConfig = weekFrom(0.6, 0.25);
            const prPipeline = weekFrom(0.7, 0.15);
            const manualStep = connectionId === "ado-contoso" && rand() < 0.5 ? 0 : null;
            return {
              lintConfig,
              lintEnforced: lintConfig === null ? null : weekFrom(0.35, 0.3),
              architecture: weekFrom(0.2, 0.2),
              patterns: weekFrom(0.15, 0.2),
              localDeps: weekFrom(0.3, 0.1),
              integrationTests: weekFrom(0.25, 0.1),
              prPipeline,
              manualStep,
              manualUntil: manualStep === null ? null : weekFrom(0, 0.4),
              templates: weekFrom(0.3, 0.15),
            };
          })(),
        });
      }
  };
  add("gh-contoso", GH_NAMES);
  add("ado-contoso", ADO_NAMES);
  return out;
}

async function main() {
  for (const suffix of ["", "-wal", "-shm"]) if (existsSync(dbPath + suffix)) rmSync(dbPath + suffix);
  const store = openSqliteStore(dbPath);
  const pack = await loadRulePackDir(fileURLToPath(new URL("../rulepacks/footing-core", import.meta.url)));
  const repos = makeRepos();
  const analyzer = filesAnalyzer({
    patterns: packPathPatterns(pack),
    probes: packContentProbes(pack).map((p) => ({ ...p, key: probeKey(p) })),
  });
  const weeks = 6;
  const runDates = Array.from({ length: weeks }, (_, w) => daysBefore(today, (weeks - 1 - w) * 7));

  await store.tx(async (u) => {
    await u.connections.upsert({
      id: "gh-contoso",
      kind: "github",
      displayName: "GitHub · contoso",
      host: "github.com",
      scope: "contoso",
      config: { org: "contoso" },
      credentialRef: "env:GITHUB_TOKEN",
      role: "reader",
      enabled: true,
    });
    await u.connections.upsert({
      id: "ado-contoso",
      kind: "azure-devops",
      displayName: "Azure DevOps · contoso",
      host: "dev.azure.com",
      scope: "contoso",
      config: { organization: "contoso", projects: ["Payments", "Platform"] },
      credentialRef: "env:AZURE_DEVOPS_TOKEN",
      role: "reader",
      enabled: true,
    });
    await u.rulepacks.register({
      packId: pack.manifest.metadata.id,
      version: pack.manifest.metadata.version,
      digest: pack.digest,
      publishedAt: (runDates[0] as Date).toISOString(),
      publishedBy: "demo",
      active: true,
    });
  });

  for (const d of repos) {
    const ado = d.connectionId === "ado-contoso";
    const lastCommit = daysBefore(today, d.quietDays);
    const repo = await store.tx(async (u) => {
      const ns = await u.namespaces.upsert({
        connectionId: d.connectionId,
        kind: ado ? "project" : "org",
        path: d.namespace,
        externalId: `ns-${d.namespace}`,
      });
      return u.repos.upsert(
        {
          key: ado
            ? `azure-devops:dev.azure.com/contoso/${d.namespace}/${d.name}`
            : `github:github.com/${d.namespace}/${d.name}`,
          externalId: `ext-${d.name}`,
          connectionId: d.connectionId,
          namespaceId: ns.id,
          name: d.name,
          path: ado ? `contoso/${d.namespace}/${d.name}` : `${d.namespace}/${d.name}`,
          url: ado
            ? `https://dev.azure.com/contoso/${d.namespace}/_git/${d.name}`
            : `https://github.com/${d.namespace}/${d.name}`,
          defaultBranch: "main",
          archived: d.archived,
          disabled: false,
          fork: false,
          visibility: ado ? "private" : d.namespace === "contoso-labs" ? "internal" : "private",
          createdAt: daysBefore(today, 900).toISOString(),
          pushedAt: lastCommit.toISOString(),
          sizeKb: 200 + Math.floor(rand() * 40_000),
        },
        (runDates[0] as Date).toISOString(),
      );
    });

    let lastSnapshot: { id: string; facts: Fact[] } | null = null;
    let prevFiles = "";
    for (const [w, at] of runDates.entries()) {
      const files = filesFor(d, w, ado);
      const filesChanged = JSON.stringify(files) !== prevFiles;
      prevFiles = JSON.stringify(files);
      const observedAt = at.toISOString();
      const src = (s: string) => ({ source: s, observedAt });
      const fileFacts = await analyzer.run({
        files: memoryFileSource(files),
        facts: { get: () => undefined, has: () => false },
      });
      const facts: Fact[] = [
        ...fileFacts
          .filter((f) => f.key !== "files.tree_digest")
          .map((f) => ({ ...f, value: f.value, ...src("analyzer:files@0.2.0") })),
        {
          key: "repo.archived",
          value: d.archived,
          confidence: ado ? "derived" : "exact",
          ...src("connector:demo@0.0.0"),
        },
        { key: "git.default_branch", value: "main", confidence: "exact", ...src("connector:demo@0.0.0") },
        {
          key: "git.default_branch.last_commit_at",
          value: lastCommit.toISOString(),
          confidence: "exact",
          ...src("collector:git@0.1.0"),
        },

        {
          key: "tech.languages",
          value: d.stack.languages.map((name) => ({ name, bytes: 10_000 + Math.floor(rand() * 500_000) })),
          confidence: "heuristic",
          ...src("analyzer:tech-detect@0.1.0"),
        },
        {
          key: "tech.frameworks",
          value: [...d.stack.frameworks],
          confidence: "heuristic",
          ...src("analyzer:tech-detect@0.1.0"),
        },
        {
          key: "codeowners.path",
          value: d.owners === null ? null : ado ? "CODEOWNERS" : ".github/CODEOWNERS",
          confidence: "exact",
          ...src("analyzer:codeowners@0.1.0"),
        },
        {
          key: "codeowners.default_owners",
          value: d.owners ?? [],
          confidence: "exact",
          ...src("analyzer:codeowners@0.1.0"),
        },
        {
          key: "codeowners.errors",
          value: d.codeownersErrors,
          confidence: "exact",
          ...src("analyzer:codeowners@0.1.0"),
        },
      ];
      const changed = w === 0 || filesChanged || rand() < 0.3;
      // Like assess: an unchanged repo is re-evaluated on its last snapshot (the clock moves on).
      const snapshotId = changed || !lastSnapshot ? newId("snap") : lastSnapshot.id;
      const evalFacts = changed || !lastSnapshot ? facts : lastSnapshot.facts;
      const sha = Array.from({ length: 40 }, () => "0123456789abcdef"[Math.floor(rand() * 16)]).join("");
      const ev = evaluatePack(pack, evalFacts, { now: at });
      const assessment: Assessment = {
        id: newId("asmt"),
        repoId: repo.id,
        snapshotId,
        packId: pack.manifest.metadata.id,
        packVersion: pack.manifest.metadata.version,
        engineVersion: ENGINE_VERSION,
        evaluation: "canonical",
        policyDigest: null,
        level: ev.level,
        levelState: ev.levelState,
        summary: ev.summary,
        createdAt: observedAt,
      };
      const bytes = changed ? 50_000 + Math.floor(rand() * 2_000_000) : 0;
      await store.tx(async (u) => {
        await u.collectJobs.create({
          id: newId("job"),
          repoId: repo.id,
          connectionId: d.connectionId,
          startedAt: observedAt,
          finishedAt: new Date(at.getTime() + 1500).toISOString(),
          status: changed ? "collected" : "skipped",
          reason: w === 0 ? "new" : changed ? "head_changed" : "unchanged",
          mode: changed ? "clone" : "none",
          apiCalls: 0,
          apiNotModified: 0,
          gitRequests: changed ? 2 : 1,
          bytesFetched: bytes,
          durationMs: changed ? 400 + Math.floor(rand() * 2500) : 90,
          pushedAt: lastCommit.toISOString(),
          headSha: sha,
          notBefore: null,
          error: null,
        });
        const results = ev.results.map((r) => ({
          assessmentId: assessment.id,
          checkId: r.checkId,
          status: r.status,
          reason: r.reason,
          evidence: r.evidence,
        }));
        const suggest = () =>
          recordSuggestions(u, { repoId: repo.id, assessmentId: assessment.id, packs: [pack], results, now: at });
        if (!changed) {
          await u.assessments.create(assessment, results);
          await suggest();
          return;
        }
        await u.snapshots.create(
          {
            id: snapshotId,
            repoId: repo.id,
            commitSha: sha,
            collectedAt: observedAt,
            factCatalogVersion: "0.1.0",
            collectorVersions: { demo: "0.0.0" },
            status: "complete",
          },
          facts,
        );
        await u.assessments.create(assessment, results);
        await suggest();
      });
      if (changed) lastSnapshot = { id: snapshotId, facts };
    }
  }
  // A few opportunities set aside by their teams, so the Improve lens shows that section.
  await store.tx(async (u) => {
    const open = await u.suggestions.list({ states: ["open"] });
    const asides: SuggestionAction[] = [
      { type: "wont_adopt", reason: "Generated client: the team documents it in the service repo instead." },
      {
        type: "snooze",
        until: new Date(today.getTime() + 14 * 86_400_000).toISOString(),
        reason: "After the Q1 release",
      },
      { type: "assign", userId: "dev-user" },
    ];
    for (const [i, s] of open.entries()) {
      const action = i % 9 === 4 ? asides[0] : i % 9 === 7 ? asides[1] : i % 13 === 2 ? asides[2] : undefined;
      if (!action) continue;
      const r = transition(s, action, today);
      if (r.ok) await u.suggestions.put(r.suggestion);
    }
  });
  await store.tx(async (u) => {
    const statuses = ["ready", "pr_open", "failed", "invalid", "drafting"] as const;
    const demoIds = [
      "demo-proposal-ready",
      "demo-proposal-pr-open",
      "demo-proposal-failed",
      "demo-proposal-invalid",
      "demo-proposal-drafting",
    ];
    const draftable = Object.values(pack.topics).filter(
      (topic) => topic.proposalPaths?.length && ["draft", "draft-with-input"].includes(topic.remedy),
    );
    const topicIds = new Set(draftable.map((topic) => topic.id));
    const candidates = (await u.suggestions.list({ states: ["open"] })).filter((suggestion) =>
      topicIds.has(suggestion.topicId),
    );
    if (draftable.length === 0) return;
    const repos = await u.repos.list();
    for (const [index, status] of statuses.entries()) {
      const suggestion = candidates[index];
      const repo = suggestion ? repos.find((item) => item.id === suggestion.repoId) : repos[index];
      const topicId = suggestion?.topicId ?? draftable[index % draftable.length]?.id;
      if (!repo || !topicId) continue;
      const id = demoIds[index] as string;
      const at = new Date(today.getTime() - index * 3_600_000).toISOString();
      const path =
        topicId === "codeowners"
          ? ".github/CODEOWNERS"
          : topicId === "architecture-docs"
            ? "docs/architecture.md"
            : "AGENTS.md";
      const after = "# Repository guidance\n\nDocument the practice and the expected owner.\n";
      const file = {
        path,
        reason: "Adds a small, reviewable example for this practice.",
        before: null,
        after,
        diff: `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,3 @@\n+# Repository guidance\n+\n+Document the practice and the expected owner.\n`,
        added: 3,
        removed: 0,
      };
      await u.proposals.put({
        id,
        repoId: repo.id,
        topicId,
        suggestionId: suggestion?.id ?? null,
        rulePackId: `${pack.manifest.metadata.id}@${pack.manifest.metadata.version}`,
        requestedBy: "admin",
        requestedByName: "Alex · admin",
        owner: { mode: "on-behalf-of", subject: "admin" },
        status,
        notes: null,
        baseBranch: "main",
        baseRef: "0123456789abcdef0123456789abcdef01234567",
        definition: "footing-proposer@0.1.0",
        title: `Demo: ${topicId}`,
        explanation:
          "## Summary\n\nA **reviewable** example for the selected practice.\n\nPlease confirm the repository-specific details.",
        stillToDo: status === "ready" ? ["Confirm the owner and repository-specific guidance."] : [],
        files: status === "ready" ? [file] : [],
        leftOut: [],
        problems: status === "invalid" ? ["The proposed file did not pass the repository validation checks."] : [],
        error:
          status === "failed"
            ? {
                code: "unsupported_feature",
                message:
                  "The agent host can't run a draft as you yet (Agent Plane runs on behalf of a person: platform R-7). Use Download patch or run it locally.",
              }
            : null,
        pr:
          status === "pr_open"
            ? {
                url: `https://github.com/contoso/${repo.name}/pull/7`,
                number: 7,
                branch: "agent/footing/demo-pr-open",
                commit: "abcdef0123456789abcdef0123456789abcdef01",
                state: "open",
                checkedAt: at,
              }
            : null,
        createdAt: at,
        updatedAt: at,
        expiresAt: new Date(today.getTime() + 14 * 86_400_000).toISOString(),
      });
    }
  });

  store.close();
  console.log(
    `demo database: ${dbPath} (${repos.length} repos, ${weeks} weekly runs ending ${today.toISOString().slice(0, 10)})`,
  );
  const configPath = join(dirname(dbPath), "demo.config.yaml");
  writeFileSync(configPath, demoConfig(basename(dbPath)));
  console.log(`demo config (teams and mock users): ${configPath}`);
  console.log(`run the web app on it: FOOTING_CONFIG=${configPath} bun run server`);
}

/** Teams and mock users for the demo: switch users in the web app's header to see each view. */
function demoConfig(dbFile: string): string {
  return `# Written by scripts/demo-data.ts. Teams and mock users for the demo database.
store: { kind: sqlite, path: ${dbFile} }
identity:
  user: { userId: admin, displayName: "Alex · admin" }
  users:
    - { userId: ada, displayName: "Ada · Payments engineer", teams: [payments] }
    - { userId: lee, displayName: "Lee · Web lead", teams: [web] }
    - { userId: sam, displayName: "Sam · new, no team yet" }
teams:
  - id: payments
    name: Payments
    owners: ["@contoso/payments"]
    repos: ["azure-devops:dev.azure.com/contoso/Payments/*", "github:github.com/contoso/checkout-*"]
    targetLevel: 2
    contacts: ["payments-leads@contoso.example"]
  - id: web
    name: Web
    drafts: true
    targetLevel: 2
    contacts: ["web-team@contoso.example"]
  - id: platform
    name: Platform
    owners: ["@contoso/platform"]
    repos: ["azure-devops:dev.azure.com/contoso/Platform/*"]
    targetLevel: 1
  - id: identity
    name: Identity
    owners: ["@contoso/identity"]
    targetLevel: 1
  - id: data
    name: Data
    owners: ["@contoso/data"]
    targetLevel: 1
`;
}

await main();
