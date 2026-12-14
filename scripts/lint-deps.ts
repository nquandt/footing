#!/usr/bin/env bun
/**
 * The dependency rules step (`bun run lint:deps`), failing closed. dependency-cruiser cruises apps/ and packages/ with
 * .dependency-cruiser.cjs and writes its result as JSON; this script prints the usual report and fails when:
 *
 * - a rule is broken (an `error` violation), as dependency-cruiser does itself;
 * - dependency-cruiser reports an environment issue, such as a missing or unsupported compiler (TypeScript 7.0 made
 *   it cruise 0 modules, and the step passed);
 * - a source file of apps/ or packages/ is not among the cruised modules, or no module was cruised.
 *
 *   depcruise apps packages --config .dependency-cruiser.cjs --output-type json | bun scripts/lint-deps.ts
 */
import type { ICruiseResult } from "dependency-cruiser";

/** The source files that the cruise must cover, as dependency-cruiser names them (from the repo root, with `/`). */
export const SOURCE_GLOB = "{apps,packages}/**/*.{ts,tsx,js,jsx,mjs,cjs}";
/** The paths that .dependency-cruiser.cjs excludes (`options.exclude`). */
export const EXCLUDED = /(^|\/)node_modules\/|\/test\/fixtures\//;

/** Why the cruise does not check the rules, beyond its violations; empty when it does. */
export function cruiseProblems(result: ICruiseResult, sourceFiles: string[]): string[] {
  const problems: string[] = [];
  for (const issue of result.summary.environment?.issues ?? []) {
    problems.push(`dependency-cruiser ${issue.severity} ${issue.name}: ${issue.description.trim()}`);
  }
  if (result.summary.totalCruised === 0) problems.push("dependency-cruiser cruised 0 modules");
  const cruised = new Set(result.modules.map((m) => m.source));
  const missing = sourceFiles.filter((f) => !cruised.has(f)).sort();
  if (missing.length > 0) {
    const shown = missing.slice(0, 10).map((f) => `  ${f}`);
    if (missing.length > 10) shown.push(`  ... and ${missing.length - 10} more`);
    problems.push(`${missing.length} source file(s) not cruised:\n${shown.join("\n")}`);
  }
  return problems;
}

/** The files of SOURCE_GLOB under `root`, without EXCLUDED. */
export async function sourceFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  for await (const file of new Bun.Glob(SOURCE_GLOB).scan({ cwd: root })) {
    const path = file.replaceAll("\\", "/");
    if (!EXCLUDED.test(path)) files.push(path);
  }
  return files;
}

if (import.meta.main) {
  const { format } = await import("dependency-cruiser");
  const input = await Bun.stdin.text();
  let result: ICruiseResult;
  try {
    result = JSON.parse(input) as ICruiseResult;
  } catch {
    console.error("lint:deps: dependency-cruiser wrote no JSON result (see its output above)");
    process.exit(1);
  }
  const report = await format(result, { outputType: "err" });
  process.stdout.write(String(report.output));
  const problems = cruiseProblems(result, await sourceFiles(process.cwd()));
  for (const problem of problems) console.error(`lint:deps: ${problem}`);
  process.exit(problems.length > 0 || report.exitCode !== 0 ? 1 : 0);
}
