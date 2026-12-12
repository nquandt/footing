import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

// The image installs with `bun install --production` (Dockerfile): a package that the code of the server imports
// must be in `dependencies` (or `optionalDependencies`) of the importing workspace package, not in `devDependencies`.
// Footing 0.6.0 did not start because apps/server had @footing/agent-run-contract as a dev dependency.

const root = join(import.meta.dir, "..");
const builtins = new Set([
  "fs",
  "path",
  "crypto",
  "os",
  "url",
  "child_process",
  "stream",
  "util",
  "events",
  "http",
  "https",
  "zlib",
  "buffer",
  "net",
  "tls",
  "process",
]);

interface Workspace {
  dir: string;
  name: string;
  allowed: Set<string>;
}

function readWorkspace(dir: string): Workspace {
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  return {
    dir,
    name: manifest.name,
    allowed: new Set([
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.optionalDependencies ?? {}),
    ]),
  };
}

function workspaces(): Map<string, Workspace> {
  const found = new Map<string, Workspace>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules") continue;
      const path = join(dir, entry);
      if (!statSync(path).isDirectory()) continue;
      try {
        const workspace = readWorkspace(path);
        found.set(workspace.name, workspace);
      } catch {}
      walk(path);
    }
  };
  walk(join(root, "apps"));
  walk(join(root, "packages"));
  return found;
}

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  const walk = (folder: string) => {
    for (const entry of readdirSync(folder)) {
      const path = join(folder, entry);
      if (statSync(path).isDirectory()) {
        if (entry !== "node_modules" && entry !== "test") walk(path);
      } else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) {
        files.push(path);
      }
    }
  };
  walk(join(dir, "src"));
  return files;
}

/** The bare package names that a file imports (static imports, re-exports and dynamic imports; no comments). */
function importsOf(file: string): string[] {
  const code = readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  const names: string[] = [];
  for (const match of code.matchAll(
    /(?:^|[;\s])(?:import|export)\b[^"'`;]*?from\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|^\s*import\s*["']([^"']+)["']/gm,
  )) {
    const spec = match[1] ?? match[2] ?? match[3] ?? "";
    if (spec.startsWith(".") || spec.startsWith("node:") || spec.startsWith("bun:") || spec === "bun") continue;
    const name = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : (spec.split("/")[0] ?? spec);
    if (!builtins.has(name)) names.push(name);
  }
  return names;
}

describe("the production install of the image", () => {
  test("apps/server and the workspace packages it uses import only their dependencies", () => {
    const all = workspaces();
    const server = all.get("@footing/server");
    if (!server) throw new Error("no workspace @footing/server");
    const missing: string[] = [];
    const seen = new Set<string>();
    const queue: Workspace[] = [server];
    for (let workspace = queue.shift(); workspace; workspace = queue.shift()) {
      if (seen.has(workspace.name)) continue;
      seen.add(workspace.name);
      let files: string[] = [];
      try {
        files = sourceFiles(workspace.dir);
      } catch {}
      for (const file of files) {
        for (const name of importsOf(file)) {
          if (name === workspace.name) continue;
          if (!workspace.allowed.has(name)) missing.push(`${workspace.name}: ${name} (${file.slice(root.length + 1)})`);
        }
      }
      for (const name of workspace.allowed) {
        const next = all.get(name);
        if (next) queue.push(next);
      }
    }
    expect([...new Set(missing)]).toEqual([]);
  });
});
