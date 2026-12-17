import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { BudgetExhausted, fixedClock } from "@footing/ports";
import { memoryFileSource } from "@footing/ports/testing";
import {
  CAPTURE_MAX_BYTES,
  codeownersAnalyzer,
  defaultAnalyzers,
  detectLanguages,
  filesAnalyzer,
  frameworksFromManifest,
  matchGlob,
  orderAnalyzers,
  parseCodeowners,
  runAnalyzers,
  techDetectAnalyzer,
  validateFactValue,
} from "../src/index.ts";

const clock = fixedClock("2026-12-08T10:00:00.000Z");
const reader = { get: () => undefined, has: () => false };

describe("glob", () => {
  test("** matches root and nested; * stays in a segment", () => {
    expect(matchGlob("**/AGENTS.md", "AGENTS.md")).toBe(true);
    expect(matchGlob("**/AGENTS.md", "apps/web/AGENTS.md")).toBe(true);
    expect(matchGlob("AGENTS.md", "apps/AGENTS.md")).toBe(false);
    expect(matchGlob("src/*.ts", "src/a.ts")).toBe(true);
    expect(matchGlob("src/*.ts", "src/x/a.ts")).toBe(false);
    expect(matchGlob(".github/**", ".github/workflows/ci.yml")).toBe(true);
    expect(matchGlob("a?.md", "ab.md")).toBe(true);
  });
});

describe("files analyzer", () => {
  test("files.present per pattern and a stable tree digest", async () => {
    const files = memoryFileSource({ "AGENTS.md": "# hi", "apps/web/AGENTS.md": "x", "README.md": "r" });
    const a = filesAnalyzer({ patterns: ["AGENTS.md", "**/AGENTS.md", "CLAUDE.md"] });
    const facts = await a.run({ files, facts: reader });
    const present = facts.find((f) => f.key === "files.present")?.value;
    expect(present).toEqual({
      "**/AGENTS.md": ["AGENTS.md", "apps/web/AGENTS.md"],
      "AGENTS.md": ["AGENTS.md"],
      "CLAUDE.md": [],
    });
    expect(facts.find((f) => f.key === "files.sizes")?.value).toEqual({ "AGENTS.md": 4, "apps/web/AGENTS.md": 1 });
    const digest1 = facts.find((f) => f.key === "files.tree_digest")?.value;
    const digest2 = (await a.run({ files, facts: reader })).find((f) => f.key === "files.tree_digest")?.value;
    expect(digest1).toBe(digest2);
    expect(String(digest1)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});

describe("files analyzer: captured text for the judge", () => {
  test("files.content_ref: hash of the whole file, text cut at 64 KiB and flagged; only when asked", async () => {
    const big = `# Agents\n${"x".repeat(70 * 1024)}`;
    const files = memoryFileSource({ "AGENTS.md": "# Agents\nbun test\n", "docs/AGENTS.md": big, "README.md": "r" });
    const a = filesAnalyzer({ patterns: ["AGENTS.md"], captures: ["AGENTS.md", "**/AGENTS.md"] });
    const facts = await a.run({ files, facts: reader });
    const v = facts.find((f) => f.key === "files.content_ref")?.value as Record<
      string,
      { hash: string; size: number; text: string; truncated: boolean }
    >;
    expect(Object.keys(v).sort()).toEqual(["AGENTS.md", "docs/AGENTS.md"]);
    expect(v["AGENTS.md"]).toEqual({
      hash: `sha256:${createHash("sha256").update("# Agents\nbun test\n").digest("hex")}`,
      size: 18,
      text: "# Agents\nbun test\n",
      truncated: false,
    });
    expect(v["docs/AGENTS.md"]?.truncated).toBe(true);
    expect(v["docs/AGENTS.md"]?.text.length).toBe(CAPTURE_MAX_BYTES);
    expect(v["docs/AGENTS.md"]?.hash).toBe(`sha256:${createHash("sha256").update(big).digest("hex")}`);
    expect(validateFactValue("files.content_ref", v, "exact")).toBeNull();

    const none = await filesAnalyzer({ patterns: ["AGENTS.md"] }).run({ files, facts: reader });
    expect(none.some((f) => f.key === "files.content_ref")).toBe(false);
  });
});

describe("files analyzer: line probes", () => {
  test("records files read and matching lines; ignore case; skips large files", async () => {
    const files = memoryFileSource({
      ".github/workflows/ci.yml": "on: [pull_request]\njobs:\n  t:\n    steps:\n      - run: npm run LINT\n",
      ".github/workflows/deploy.yml": "steps:\n  - task: ManualValidation@0\n",
      "big.yml": `lint\n${"x".repeat(600 * 1024)}`,
    });
    const a = filesAnalyzer({
      patterns: [],
      probes: [
        { key: "lint", paths: [".github/workflows/*.yml", "*.yml"], regex: "\\blint\\b", flags: "i" },
        { key: "manual", paths: [".github/workflows/*.yml"], regex: "ManualValidation@", flags: "" },
        { key: "none", paths: ["nothing/*"], regex: "x", flags: "" },
      ],
    });
    const v = (await a.run({ files, facts: reader })).find((f) => f.key === "files.content_probes")?.value as Record<
      string,
      { files: string[]; matches: Array<{ path: string; line: number; text: string }> }
    >;
    expect(v.lint?.matches).toEqual([{ path: ".github/workflows/ci.yml", line: 5, text: "- run: npm run LINT" }]);
    expect(v.lint?.files).not.toContain("big.yml");
    expect(v.manual?.matches.map((m) => m.line)).toEqual([2]);
    expect(v.none).toEqual({ files: [], matches: [] });
    expect(validateFactValue("files.content_probes", v, "exact")).toBeNull();
  });
});

describe("codeowners", () => {
  test("parses entries, default owners (last * wins) and syntax errors", () => {
    const parsed = parseCodeowners(
      [
        "# owners",
        "*       @contoso/old-team",
        "/docs/  @contoso/docs docs@example.com",
        "*  @contoso/platform  # default",
        "src/legacy/",
        "*.ts  not-an-owner",
      ].join("\n"),
    );
    expect(parsed.defaultOwners).toEqual(["@contoso/platform"]);
    expect(parsed.entries).toHaveLength(5);
    expect(parsed.entries[1]).toEqual({ pattern: "/docs/", owners: ["@contoso/docs", "docs@example.com"] });
    expect(parsed.errors).toEqual([{ line: 6, message: 'invalid owner "not-an-owner"' }]);
  });

  test("uses GitHub's precedence: .github/ before root before docs/", async () => {
    const files = memoryFileSource({ CODEOWNERS: "* @contoso/root", ".github/CODEOWNERS": "* @contoso/gh" });
    const facts = await codeownersAnalyzer.run({ files, facts: reader });
    expect(facts.find((f) => f.key === "codeowners.path")?.value).toBe(".github/CODEOWNERS");
    expect(facts.find((f) => f.key === "codeowners.default_owners")?.value).toEqual(["@contoso/gh"]);
  });

  test("no file: path null, no owners", async () => {
    const facts = await codeownersAnalyzer.run({ files: memoryFileSource({ "README.md": "" }), facts: reader });
    expect(facts.find((f) => f.key === "codeowners.path")?.value).toBeNull();
    expect(facts.find((f) => f.key === "codeowners.default_owners")?.value).toEqual([]);
  });
});

describe("tech-detect", () => {
  test("languages by bytes, frameworks from manifests, build tools and package managers", async () => {
    const files = memoryFileSource({
      "package.json": JSON.stringify({ dependencies: { react: "^19", hono: "^4" } }),
      "bun.lock": "{}",
      "src/index.ts": "export const a = 1;\n".repeat(10),
      "src/util.js": "x",
      "api/Api.csproj": '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>',
      "node_modules/x/index.js": "ignored".repeat(1000),
      Dockerfile: "FROM oven/bun",
    });
    const facts = Object.fromEntries(
      (await techDetectAnalyzer.run({ files, facts: reader })).map((f) => [f.key, f.value]),
    );
    expect((facts["tech.languages"] as Array<{ name: string }>).map((l) => l.name)).toEqual([
      "TypeScript",
      "JavaScript",
    ]);
    expect(facts["tech.frameworks"]).toEqual(["aspnetcore", "hono", "react"]);
    expect(facts["tech.build_tools"]).toEqual(["bun", "docker", "dotnet", "npm"]);
    expect(facts["tech.package_managers"]).toEqual(["bun", "nuget"]);
  });

  test("python and spring manifests", () => {
    expect(frameworksFromManifest("requirements.txt", "flask==3.0\nrequests")).toEqual(["flask"]);
    expect(frameworksFromManifest("pyproject.toml", 'dependencies = ["fastapi>=0.1"]')).toEqual(["fastapi"]);
    expect(frameworksFromManifest("pom.xml", "<artifactId>spring-boot-starter-web</artifactId>")).toEqual(["spring"]);
    expect(frameworksFromManifest("package.json", "{not json")).toEqual([]);
  });

  test("detectLanguages skips vendored paths", () => {
    expect(detectLanguages([{ path: "vendor/a.go", type: "blob", size: 10 }])).toEqual([]);
  });
});

describe("runAnalyzers", () => {
  test("stamps source and observedAt, validates against the catalog", async () => {
    const out = await runAnalyzers({
      files: memoryFileSource({ "AGENTS.md": "x" }),
      analyzers: defaultAnalyzers({ patterns: ["AGENTS.md"] }),
      baseFacts: [],
      clock,
    });
    expect(out.problems).toEqual([]);
    const present = out.facts.find((f) => f.key === "files.present");
    expect(present?.source).toBe("analyzer:files@0.4.0");
    expect(present?.observedAt).toBe("2026-12-08T10:00:00.000Z");
    expect(out.collectorVersions).toEqual({
      "analyzer:files": "0.4.0",
      "analyzer:tech-detect": "0.1.0",
      "analyzer:codeowners": "0.1.0",
    });
  });

  test("without content.read every analyzer fact is unavailable", async () => {
    const out = await runAnalyzers({
      files: null,
      analyzers: defaultAnalyzers({ patterns: [] }),
      baseFacts: [],
      clock,
    });
    expect(out.facts.length).toBeGreaterThan(0);
    expect(out.facts.every((f) => f.confidence === "unavailable" && f.value === null)).toBe(true);
  });

  test("an analyzer that throws or produces invalid facts is reported, not silently dropped", async () => {
    const out = await runAnalyzers({
      files: memoryFileSource({}),
      analyzers: [
        {
          id: "boom",
          version: "1.0.0",
          produces: ["tech.frameworks"],
          run: async () => Promise.reject(new Error("kaput")),
        },
        {
          id: "bad",
          version: "1.0.0",
          produces: ["repo.archived"],
          run: async () => [{ key: "repo.archived", value: "yes" }],
        },
      ],
      baseFacts: [],
      clock,
    });
    expect(out.problems.some((p) => p.includes("kaput"))).toBe(true);
    expect(out.problems.some((p) => p.startsWith("analyzer:bad@1.0.0: repo.archived"))).toBe(true);
    expect(out.facts.find((f) => f.key === "tech.frameworks")?.confidence).toBe("unavailable");
    expect(out.facts.find((f) => f.key === "repo.archived")).toBeUndefined();
  });

  test("a spent request budget is thrown, so the job is deferred instead of stored with gaps", async () => {
    const notBefore = new Date("2026-12-08T10:01:00.000Z");
    const run = runAnalyzers({
      files: memoryFileSource({}),
      analyzers: [
        {
          id: "reads",
          version: "1.0.0",
          produces: ["tech.frameworks"],
          run: async () => Promise.reject(new BudgetExhausted(notBefore, "600 requests per minute")),
        },
      ],
      baseFacts: [],
      clock,
    });
    await expect(run).rejects.toBeInstanceOf(BudgetExhausted);
  });

  test("orders analyzers by needs", () => {
    const a = { id: "a", version: "1", produces: ["x"], needs: ["y"], run: async () => [] };
    const b = { id: "b", version: "1", produces: ["y"], run: async () => [] };
    expect(orderAnalyzers([a, b]).map((x) => x.id)).toEqual(["b", "a"]);
  });

  test("catalog validation", () => {
    expect(validateFactValue("repo.archived", true)).toBeNull();
    expect(validateFactValue("nope.key", 1)).toContain("unknown fact key");
    expect(validateFactValue("git.default_branch.last_commit_at", null, "unavailable")).toBeNull();
    expect(validateFactValue("git.default_branch.last_commit_at", "2026-01-01T00:00:00Z")).toBeNull();
    expect(validateFactValue("git.default_branch.last_commit_at", "last tuesday")).not.toBeNull();
  });
});
