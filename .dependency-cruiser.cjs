// Layer rule from AGENTS.md and docs/architecture/overview.md#layers-and-dependency-rule:
//   domain ← ports ← analyzers / rules ← adapters / connectors ← apps
// Dependencies point down only; core packages never import a platform SDK.
const CORE = "^packages/(domain|ports|analyzers|rules|agent-tasks|api-contract|agent-run-contract)/";

module.exports = {
  forbidden: [
    {
      name: "domain-is-the-bottom",
      comment: "domain imports nothing but zod",
      severity: "error",
      from: { path: "^packages/domain/" },
      to: { path: "^packages/(?!domain/)", dependencyTypes: ["local", "npm", "aliased-workspace", "aliased"] },
    },
    {
      name: "domain-ports-only-zod",
      comment: "domain and ports import nothing but zod (and each other, downward)",
      severity: "error",
      from: { path: "^packages/(domain|ports)/" },
      to: {
        dependencyTypes: ["npm", "npm-dev", "npm-optional", "npm-peer", "npm-no-pkg", "npm-unknown"],
        pathNot: "/zod/",
      },
    },
    {
      name: "agent-run-contract-stands-alone",
      comment: "the Agent Run API contract imports no other package, so another repo (Agent Plane) can run its suite",
      severity: "error",
      from: { path: "^packages/agent-run-contract/" },
      to: { path: "^(packages/(?!agent-run-contract/)|apps/)" },
    },
    {
      name: "agent-run-contract-only-zod",
      severity: "error",
      from: { path: "^packages/agent-run-contract/" },
      to: {
        dependencyTypes: ["npm", "npm-dev", "npm-optional", "npm-peer", "npm-no-pkg", "npm-unknown"],
        pathNot: "/zod/",
      },
    },
    {
      name: "ports-only-domain",
      severity: "error",
      from: { path: "^packages/ports/" },
      to: { path: "^packages/(?!(domain|ports)/)" },
    },
    {
      name: "analyzers-rules-only-domain-ports",
      comment: "analyzers and rules depend on domain + ports only (not on each other, adapters or connectors)",
      severity: "error",
      from: { path: "^packages/(analyzers|rules)/" },
      to: { path: "^packages/(?!(domain|ports)/)", pathNot: "^packages/(analyzers|rules)/" },
    },
    {
      name: "no-cross-analyzers-rules",
      severity: "error",
      from: { path: "^packages/analyzers/" },
      to: { path: "^packages/rules/" },
    },
    {
      name: "no-cross-rules-analyzers",
      severity: "error",
      from: { path: "^packages/rules/" },
      to: { path: "^packages/analyzers/" },
    },
    {
      name: "adapters-connectors-below-apps",
      comment: "adapters and connectors depend on domain + ports, never on each other, rules, analyzers or apps",
      severity: "error",
      from: { path: "^packages/(adapters|connectors)/([^/]+)/" },
      to: {
        path: "^(apps/|packages/(analyzers|rules|config|api-contract|adapters|connectors)/)",
        pathNot: "^packages/$1/$2/",
      },
    },
    {
      name: "agent-tasks-only-domain-ports-contract",
      comment:
        "agent tasks (judge, propose) build run requests and parse results over domain, ports and the run contract only (agent-tasks.md)",
      severity: "error",
      from: { path: "^packages/agent-tasks/", pathNot: "/test/" },
      to: { path: "^(apps/|packages/(?!(domain|ports|agent-tasks|agent-run-contract)/))" },
    },
    {
      name: "managed-identity-only-ports",
      comment: "the shared managed-identity token helper sits under adapters and connectors: ports and domain only",
      severity: "error",
      from: { path: "^packages/managed-identity/" },
      to: { path: "^(apps/|packages/(?!(domain|ports|managed-identity)/))" },
    },
    {
      name: "packages-never-import-apps",
      severity: "error",
      from: { path: "^packages/" },
      to: { path: "^apps/" },
    },
    {
      name: "core-no-bun-apis",
      comment: "bun:* (e.g. bun:sqlite) stays in adapters and apps so core packages stay portable (ADR-0002)",
      severity: "error",
      from: { path: CORE, pathNot: "/test/" },
      to: { path: "^bun:" },
    },
    {
      name: "web-only-api-contract",
      comment: "the SPA talks to the server over HTTP; it may share the API contract types only",
      severity: "error",
      from: { path: "^apps/web/" },
      to: { path: "^(packages/(?!api-contract/|domain/)|apps/(?!web/))" },
    },
    {
      name: "no-cross-lens-imports",
      comment: "a lens imports ui/, api/ and its own files only (ADR-0014)",
      severity: "error",
      from: { path: "^apps/web/src/lenses/([^/]+)/" },
      to: { path: "^apps/web/src/(lenses/(?!$1/)|shell/|router)" },
    },
    {
      name: "no-unresolvable",
      comment: "an import that doesn't resolve is usually a workspace package missing from package.json",
      severity: "error",
      from: {},
      to: { couldNotResolve: true, pathNot: "^bun(:|$)" },
    },
    {
      name: "no-circular",
      severity: "error",
      from: {},
      to: { circular: true },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    exclude: { path: "(^|/)node_modules/|/test/fixtures/" },
    // swc parses the TypeScript sources (type-only imports included), not the TypeScript API: dependency-cruiser
    // 18.9 supports no TypeScript 7.0 (it needs 7.1), and without a parser it cruised 0 modules and passed.
    // scripts/lint-deps.ts fails the step when a module is missing or dependency-cruiser reports an issue.
    parser: "swc",
    combinedDependencies: false,
    preserveSymlinks: false,
    tsConfig: { fileName: "tsconfig.json" },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "bun", "default"],
      extensions: [".ts", ".tsx", ".js"],
    },
  },
};
