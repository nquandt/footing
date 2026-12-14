import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { ICruiseResult } from "dependency-cruiser";
import { cruiseProblems, EXCLUDED } from "./lint-deps.ts";

// The dependency rules step fails closed (scripts/lint-deps.ts): with TypeScript 7.0 dependency-cruiser cruised
// 0 modules, printed a warning, and passed.

const root = new URL("..", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");

function result(modules: string[], issues: Array<{ name: string; description: string }> = []): ICruiseResult {
  return {
    modules: modules.map((source) => ({ source, dependencies: [], valid: true })),
    summary: {
      violations: [],
      error: 0,
      warn: 0,
      info: 0,
      ignore: 0,
      totalCruised: modules.length,
      totalDependenciesCruised: 0,
      optionsUsed: {},
      environment: issues.length > 0 ? { issues: issues.map((i) => ({ severity: "warn", ...i })) } : {},
    },
  } as unknown as ICruiseResult;
}

const FILES = ["apps/cli/src/main.ts", "packages/domain/src/index.ts"];

test("a cruise of every source file, without an environment issue, has no problem", () => {
  expect(cruiseProblems(result([...FILES, "fs", "package.json"]), FILES)).toEqual([]);
});

test("0 modules cruised, as with TypeScript 7.0, is a problem: the step does not pass", () => {
  const problems = cruiseProblems(result([]), FILES);
  expect(problems[0]).toBe("dependency-cruiser cruised 0 modules");
  expect(problems[1]).toBe("2 source file(s) not cruised:\n  apps/cli/src/main.ts\n  packages/domain/src/index.ts");
});

test("an unsupported compiler (an environment issue) is a problem, even when every file was cruised", () => {
  const problems = cruiseProblems(
    result(FILES, [{ name: "missing-tsc-transpiler", description: "typescript@7.0 is not supported\n" }]),
    FILES,
  );
  expect(problems).toEqual(["dependency-cruiser warn missing-tsc-transpiler: typescript@7.0 is not supported"]);
});

test("a source file left out of the cruise is a problem; more than ten are counted", () => {
  expect(cruiseProblems(result([FILES[0] as string]), FILES)).toEqual([
    "1 source file(s) not cruised:\n  packages/domain/src/index.ts",
  ]);
  const many = Array.from({ length: 12 }, (_, i) => `packages/x/src/f${String(i).padStart(2, "0")}.ts`);
  const lines = (cruiseProblems(result([]), many)[1] ?? "").split("\n");
  expect(lines[0]).toBe("12 source file(s) not cruised:");
  expect(lines.length).toBe(12);
  expect(lines.at(-1)).toBe("  ... and 2 more");
});

test("the excluded paths match .dependency-cruiser.cjs; lint:deps runs the cruise through this script with swc", () => {
  expect(read(".dependency-cruiser.cjs")).toContain(`exclude: { path: "${EXCLUDED.source.replaceAll("\\/", "/")}" }`);
  expect(read(".dependency-cruiser.cjs")).toContain(`parser: "swc"`);
  const pkg = JSON.parse(read("package.json"));
  expect(pkg.scripts["lint:deps"]).toBe(
    "depcruise apps packages --config .dependency-cruiser.cjs --output-type json | bun scripts/lint-deps.ts",
  );
  expect(pkg.devDependencies["@swc/core"]).toBeDefined();
  expect(EXCLUDED.test("packages/x/node_modules/y/index.ts")).toBe(true);
  expect(EXCLUDED.test("packages/x/test/fixtures/a.ts")).toBe(true);
  expect(EXCLUDED.test("packages/x/src/a.ts")).toBe(false);
});
