import type { Analyzer, FactInput, TreeEntry } from "@footing/ports";

// `tech-detect` analyzer: tech.languages (bytes per extension from the tree), tech.frameworks,
// tech.build_tools, tech.package_managers. First cut; heuristics grow with real repos.

const LANGUAGES: Record<string, string> = {
  ts: "TypeScript",
  tsx: "TypeScript",
  mts: "TypeScript",
  cts: "TypeScript",
  js: "JavaScript",
  jsx: "JavaScript",
  mjs: "JavaScript",
  cjs: "JavaScript",
  cs: "C#",
  fs: "F#",
  vb: "Visual Basic",
  java: "Java",
  kt: "Kotlin",
  scala: "Scala",
  py: "Python",
  go: "Go",
  rs: "Rust",
  rb: "Ruby",
  php: "PHP",
  swift: "Swift",
  c: "C",
  h: "C",
  cpp: "C++",
  cc: "C++",
  hpp: "C++",
  sh: "Shell",
  ps1: "PowerShell",
  tf: "HCL",
  bicep: "Bicep",
  sql: "SQL",
  html: "HTML",
  css: "CSS",
  scss: "SCSS",
  vue: "Vue",
  svelte: "Svelte",
  dart: "Dart",
};

/** Marker file (basename or path glob-ish) → build tool. */
const BUILD_MARKERS: Array<[RegExp, string]> = [
  [/(^|\/)package\.json$/, "npm"],
  [/(^|\/)bun\.lockb?$/, "bun"],
  [/(^|\/)bunfig\.toml$/, "bun"],
  [/\.(sln|slnx|csproj|fsproj|vbproj)$/, "dotnet"],
  [/(^|\/)pom\.xml$/, "maven"],
  [/(^|\/)build\.gradle(\.kts)?$/, "gradle"],
  [/\.tf$/, "terraform"],
  [/\.bicep$/, "bicep"],
  [/(^|\/)Dockerfile$/, "docker"],
  [/(^|\/)Makefile$/, "make"],
  [/(^|\/)go\.mod$/, "go"],
  [/(^|\/)Cargo\.toml$/, "cargo"],
  [/(^|\/)pyproject\.toml$/, "python"],
  [/(^|\/)setup\.py$/, "python"],
];

const PACKAGE_MANAGERS: Array<[RegExp, string]> = [
  [/(^|\/)package-lock\.json$/, "npm"],
  [/(^|\/)yarn\.lock$/, "yarn"],
  [/(^|\/)pnpm-lock\.yaml$/, "pnpm"],
  [/(^|\/)bun\.lockb?$/, "bun"],
  [/(^|\/)packages\.lock\.json$/, "nuget"],
  [/\.(csproj|fsproj)$/, "nuget"],
  [/(^|\/)pom\.xml$/, "maven"],
  [/(^|\/)build\.gradle(\.kts)?$/, "gradle"],
  [/(^|\/)requirements[^/]*\.txt$/, "pip"],
  [/(^|\/)poetry\.lock$/, "poetry"],
  [/(^|\/)uv\.lock$/, "uv"],
  [/(^|\/)go\.sum$/, "go-modules"],
  [/(^|\/)Cargo\.lock$/, "cargo"],
];

const NODE_FRAMEWORKS: Record<string, string> = {
  react: "react",
  next: "nextjs",
  vue: "vue",
  "@angular/core": "angular",
  svelte: "svelte",
  express: "express",
  hono: "hono",
  fastify: "fastify",
  "@nestjs/core": "nestjs",
  koa: "koa",
};

const PY_FRAMEWORKS: Record<string, string> = { django: "django", flask: "flask", fastapi: "fastapi" };

const MANIFESTS =
  /(^|\/)(package\.json|[^/]+\.(csproj|fsproj)|pom\.xml|build\.gradle(\.kts)?|requirements[^/]*\.txt|pyproject\.toml|go\.mod)$/;
const MAX_MANIFESTS = 50;

function isVendored(path: string): boolean {
  return /(^|\/)(node_modules|vendor|dist|build|bin|obj|\.git)\//.test(path);
}

export function detectLanguages(tree: TreeEntry[]): Array<{ name: string; bytes: number }> {
  const bytes = new Map<string, number>();
  for (const e of tree) {
    if (e.type !== "blob" || isVendored(e.path)) continue;
    const ext = e.path.includes(".") ? e.path.slice(e.path.lastIndexOf(".") + 1).toLowerCase() : "";
    const lang = LANGUAGES[ext];
    if (lang) bytes.set(lang, (bytes.get(lang) ?? 0) + (e.size ?? 0));
  }
  return [...bytes]
    .map(([name, b]) => ({ name, bytes: b }))
    .sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
}

function matchAll(tree: TreeEntry[], rules: Array<[RegExp, string]>): string[] {
  const out = new Set<string>();
  for (const e of tree) {
    if (e.type !== "blob" || isVendored(e.path)) continue;
    for (const [re, name] of rules) if (re.test(e.path)) out.add(name);
  }
  return [...out].sort();
}

export function frameworksFromManifest(path: string, text: string): string[] {
  const out: string[] = [];
  if (path.endsWith("package.json")) {
    try {
      const pkg = JSON.parse(text) as Record<string, Record<string, string> | undefined>;
      const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies };
      for (const [dep, fw] of Object.entries(NODE_FRAMEWORKS)) if (dep in deps) out.push(fw);
    } catch {
      // Unparseable manifest: no frameworks from it.
    }
  } else if (/\.(csproj|fsproj)$/.test(path)) {
    if (/Sdk="Microsoft\.NET\.Sdk\.Web"/i.test(text) || /Microsoft\.AspNetCore/i.test(text)) out.push("aspnetcore");
    if (/Microsoft\.Azure\.Functions|Sdk\.Functions/i.test(text)) out.push("azure-functions");
  } else if (/pom\.xml$|build\.gradle(\.kts)?$/.test(path)) {
    if (/spring-boot|org\.springframework/i.test(text)) out.push("spring");
  } else if (/requirements[^/]*\.txt$|pyproject\.toml$/.test(path)) {
    for (const [dep, fw] of Object.entries(PY_FRAMEWORKS))
      if (new RegExp(`(^|[\\s"'\\[])${dep}\\b`, "im").test(text)) out.push(fw);
  } else if (path.endsWith("go.mod")) {
    if (/github\.com\/gin-gonic\/gin/.test(text)) out.push("gin");
  }
  return out;
}

export const techDetectAnalyzer: Analyzer = {
  id: "tech-detect",
  version: "0.1.0",
  produces: ["tech.languages", "tech.frameworks", "tech.build_tools", "tech.package_managers"],
  wantsPaths: (tree) => manifestPaths(tree),
  async run({ files }) {
    const tree = await files.tree();
    const frameworks = new Set<string>();
    const decoder = new TextDecoder();
    for (const path of manifestPaths(tree)) {
      const bytes = await files.read(path);
      if (bytes) for (const fw of frameworksFromManifest(path, decoder.decode(bytes))) frameworks.add(fw);
    }
    const facts: FactInput[] = [
      { key: "tech.languages", value: detectLanguages(tree), confidence: "heuristic" },
      { key: "tech.frameworks", value: [...frameworks].sort(), confidence: "heuristic" },
      { key: "tech.build_tools", value: matchAll(tree, BUILD_MARKERS), confidence: "heuristic" },
      { key: "tech.package_managers", value: matchAll(tree, PACKAGE_MANAGERS), confidence: "heuristic" },
    ];
    return facts;
  },
};

function manifestPaths(tree: TreeEntry[]): string[] {
  return tree
    .filter((e) => e.type === "blob" && !isVendored(e.path) && MANIFESTS.test(e.path))
    .map((e) => e.path)
    .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))
    .slice(0, MAX_MANIFESTS);
}
