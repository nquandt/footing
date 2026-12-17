import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import type { Fact, Judgment } from "@footing/domain";
import {
  evaluatePack,
  judgmentRequests,
  loadRulePackDir,
  packCapturePatterns,
  packCollectInputs,
  packContentProbes,
  packPathPatterns,
  packRequiredFacts,
  parseRulePack,
  probeKey,
  type RecordedJudgment,
  type RulePack,
  RulePackError,
  render,
  satisfies,
} from "../src/index.ts";

const CORE_DIR = fileURLToPath(new URL("../../../rulepacks/footing-core", import.meta.url));
const now = new Date("2026-12-08T10:00:00.000Z");

function fact(key: string, value: unknown, confidence?: Fact["confidence"]): Fact {
  const f: Fact = { key, value, source: "test", observedAt: now.toISOString() };
  if (confidence) f.confidence = confidence;
  return f;
}

const core = await loadRulePackDir(CORE_DIR);

/** What the `files` analyzer would report for a repo holding `present` files and `lines` matches. */
function fileFacts(present: Record<string, string[]>, lines: Record<string, string> = {}): Fact[] {
  const p = Object.fromEntries(packPathPatterns(core).map((g) => [g, present[g] ?? []]));
  const probes = Object.fromEntries(
    packContentProbes(core).map((pr) => {
      const k = probeKey(pr);
      const hit = Object.entries(lines).find(([needle]) => pr.regex.includes(needle));
      return [k, hit ? { files: ["f"], matches: [{ path: "f", line: 1, text: hit[1] }] } : { files: [], matches: [] }];
    }),
  );
  const sizes = Object.fromEntries(Object.values(p).flatMap((paths) => paths.map((x) => [x, 1000])));
  return [fact("files.present", p), fact("files.sizes", sizes), fact("files.content_probes", probes)];
}

// A repo that meets every level: keys of `lines` pick probes by a fragment of their regex.
const HEALTHY_FILES: Record<string, string[]> = {
  "AGENTS.md": ["AGENTS.md"],
  "**/AGENTS.md": ["AGENTS.md"],
  ".editorconfig": [".editorconfig"],
  "ARCHITECTURE.md": ["ARCHITECTURE.md"],
  "**/compose.yaml": ["compose.yaml"],
  "**/tests/integration/**": ["tests/integration/orders.test.ts"],
  ".github/ISSUE_TEMPLATE/*": [".github/ISSUE_TEMPLATE/feature.md"],
};
const HEALTHY_LINES = {
  TreatWarningsAsErrors: "<TreatWarningsAsErrors>true</TreatWarningsAsErrors>",
  "patterns?": "## Patterns and conventions",
  pull_request: "on: [pull_request]",
  "work item": "Work item: AB#123",
};

const AGENTS_MD = { hash: `sha256:${"a".repeat(64)}`, size: 20, text: "# Agents\n\nbun test", truncated: false };

/** A judgment of the healthy AGENTS.md, as the judge records it. */
function judged(score: number, files: Record<string, string> = { "AGENTS.md": "a".repeat(64) }): RecordedJudgment {
  const judgment: Judgment = {
    score,
    criteria: [
      { id: "commands-accurate", score: 3, normalized: 0.75, weight: 0.35, rationale: "ok", quotes: ["bun test"] },
    ],
    summary: "Accurate and short.",
    suggestions: [],
    rubric: "agents-md@1.0.0",
    skill: "agents-md-grader@0.1.0",
    model: { provider: "fake", name: "judge" },
    files,
    judgedAt: now.toISOString(),
  };
  return { status: "judged", judgment, cached: false };
}
const JUDGED = { judgments: { "agents-md.accurate": judged(0.9) } };

function healthyFacts(overrides: Fact[] = []): Fact[] {
  const base = [
    ...fileFacts(HEALTHY_FILES, HEALTHY_LINES),
    fact("files.content_ref", { "AGENTS.md": AGENTS_MD }),
    fact("tech.build_tools", ["bun"]),
    fact("codeowners.default_owners", ["@contoso/platform"]),
    fact("codeowners.errors", []),
    fact("repo.archived", false),
    fact("git.default_branch.last_commit_at", "2026-11-01T00:00:00Z"),
  ];
  const keys = new Set(overrides.map((f) => f.key));
  return [...base.filter((f) => !keys.has(f.key)), ...overrides];
}

const statuses = (r: ReturnType<typeof evaluatePack>) =>
  Object.fromEntries(r.results.map((x) => [x.checkId, x.status]));

describe("footing-core pack", () => {
  test("loads, lints and has a digest", async () => {
    const pack = await loadRulePackDir(CORE_DIR);
    expect(pack.manifest.metadata.id).toBe("footing-core");
    expect(pack.checks.map((c) => c.id).sort()).toEqual([
      "activity.recent-change",
      "agents-md.accurate",
      "agents-md.present",
      "architecture.documented",
      "architecture.patterns",
      "codeowners.present",
      "codeowners.valid",
      "environment.local-dependencies",
      "gates.no-manual-steps",
      "gates.pr-validation",
      "requirements.linked",
      "requirements.template",
      "style.configured",
      "style.enforced",
      "tests.integration",
    ]);
    expect(Object.keys(pack.topics).sort()).toEqual([
      "agents-md",
      "architecture-docs",
      "archive-or-confirm",
      "automated-gates",
      "codeowners",
      "compile-time-enforcement",
      "environment-abstraction",
      "requirements-format",
    ]);
    expect(pack.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(packPathPatterns(pack)).toContain("AGENTS.md");
    expect(packContentProbes(pack).length).toBeGreaterThan(5);
    expect(packCollectInputs(pack)).toContain("path:AGENTS.md");
    expect(packCapturePatterns(pack)).toEqual(["AGENTS.md"]);
    expect(Object.keys(pack.rubrics)).toEqual(["rubrics/agents-md.yaml"]);
    expect(pack.rubrics["rubrics/agents-md.yaml"]?.rubric.criteria.map((c) => c.weight).reduce((a, b) => a + b)).toBe(
      1,
    );
    expect(pack.skills["agents-md-grader"]?.version).toBe("0.1.0");
    expect(pack.manifest.calibration.minAgreement).toBe(0.85);
    expect(packRequiredFacts(pack)).toEqual([
      "codeowners.default_owners",
      "codeowners.errors",
      "files.content_probes",
      "files.content_ref",
      "files.present",
      "git.default_branch.last_commit_at",
      "repo.archived",
    ]);
  });

  test("healthy repo: everything passes, level 4 confirmed", async () => {
    const pack = await loadRulePackDir(CORE_DIR);
    const r = evaluatePack(pack, healthyFacts(), { now, ...JUDGED });
    expect(Object.entries(statuses(r)).filter(([, v]) => v !== "pass")).toEqual([]);
    expect(r.level).toBe(4);
    expect(r.levelState).toBe("confirmed");
    expect(r.results.find((x) => x.checkId === "agents-md.present")?.reason).toBe("Found AGENTS.md.");
    expect(r.results.find((x) => x.checkId === "activity.recent-change")?.reason).toBe("Last change 37 days ago.");
    expect(r.results.find((x) => x.checkId === "architecture.patterns")?.reason).toBe(
      'Found "## Patterns and conventions".',
    );
    expect(r.summary.counts.pass).toBe(pack.checks.length);
  });

  test("each step of the ladder: config without enforcement stops at 1, no architecture at 2, a manual gate at 3", async () => {
    const pack = await loadRulePackDir(CORE_DIR);
    const level = (files: Record<string, string[]>, lines: Record<string, string>) =>
      evaluatePack(pack, healthyFacts(fileFacts(files, lines)), { now });
    const { TreatWarningsAsErrors: _, ...noEnforce } = HEALTHY_LINES;
    const r1 = level(HEALTHY_FILES, noEnforce);
    expect(r1.level).toBe(1);
    expect(r1.results.find((x) => x.checkId === "style.enforced")?.reason).toBe(
      "Rules are configured but nothing fails the build or the PR when they're broken.",
    );
    const { "ARCHITECTURE.md": __, ...noArch } = HEALTHY_FILES;
    expect(level(noArch, HEALTHY_LINES).level).toBe(2);
    const manual = level(HEALTHY_FILES, { ...HEALTHY_LINES, ManualValidation: "- task: ManualValidation@0" });
    expect(statuses(manual)["gates.no-manual-steps"]).toBe("fail");
    expect(manual.results.find((x) => x.checkId === "gates.no-manual-steps")?.reason).toBe(
      "Manual step: - task: ManualValidation@0.",
    );
    expect(manual.level).toBe(3);
  });

  test("requirement checks are repo health: they never change the level", async () => {
    const pack = await loadRulePackDir(CORE_DIR);
    const { ".github/ISSUE_TEMPLATE/*": _, ...noTemplates } = HEALTHY_FILES;
    const { "work item": __, ...noLink } = HEALTHY_LINES;
    const r = evaluatePack(pack, healthyFacts(fileFacts(noTemplates, noLink)), { now });
    expect(statuses(r)["requirements.template"]).toBe("fail");
    expect(statuses(r)["requirements.linked"]).toBe("fail");
    expect(r.level).toBe(4);
  });

  test("nested AGENTS.md only: rootRequired fails it, level 0", async () => {
    const pack = await loadRulePackDir(CORE_DIR);
    const r = evaluatePack(
      pack,
      healthyFacts(
        fileFacts({ ...HEALTHY_FILES, "AGENTS.md": [], "**/AGENTS.md": ["docs/AGENTS.md"] }, HEALTHY_LINES).slice(0, 2),
      ),
      { now },
    );
    expect(statuses(r)["agents-md.present"]).toBe("fail");
    expect(r.results.find((x) => x.checkId === "agents-md.present")?.reason).toBe(
      "No AGENTS.md at the repository root.",
    );
    expect(r.level).toBe(0);
  });

  test("no CODEOWNERS: codeowners.present fails, codeowners.valid is not_applicable", async () => {
    const pack = await loadRulePackDir(CORE_DIR);
    const r = evaluatePack(pack, healthyFacts([fact("codeowners.default_owners", [])]), { now });
    expect(statuses(r)["codeowners.present"]).toBe("fail");
    expect(statuses(r)["codeowners.valid"]).toBe("not_applicable");
    expect(r.results.find((x) => x.checkId === "codeowners.valid")?.reason).toBe(
      "dependency_not_met:codeowners.present",
    );
  });

  test("activity: quiet repo fails; archived repo is not_applicable; library gets a longer quiet period", async () => {
    const pack = await loadRulePackDir(CORE_DIR);
    const old = fact("git.default_branch.last_commit_at", "2025-09-01T00:00:00Z"); // 463 days
    expect(statuses(evaluatePack(pack, healthyFacts([old]), { now }))["activity.recent-change"]).toBe("fail");
    expect(
      statuses(evaluatePack(pack, healthyFacts([old, fact("repo.archived", true)]), { now }))["activity.recent-change"],
    ).toBe("not_applicable");
    expect(
      statuses(evaluatePack(pack, healthyFacts([old, fact("repo.archetype", "library")]), { now }))[
        "activity.recent-change"
      ],
    ).toBe("pass");
    expect(
      statuses(evaluatePack(pack, healthyFacts([old]), { now, parameters: { "activity.quietDays": 500 } }))[
        "activity.recent-change"
      ],
    ).toBe("pass");
  });

  test("unavailable fact → not_applicable (onUnavailable default); missing fact → unknown and level unconfirmed", async () => {
    const pack = await loadRulePackDir(CORE_DIR);
    const unavailable = evaluatePack(
      pack,
      healthyFacts([fact("git.default_branch.last_commit_at", null, "unavailable")]),
      { now },
    );
    expect(statuses(unavailable)["activity.recent-change"]).toBe("not_applicable");
    const missing = evaluatePack(
      pack,
      healthyFacts().filter((f) => f.key !== "files.present"),
      { now },
    );
    expect(statuses(missing)["agents-md.present"]).toBe("unknown");
    expect(missing.results.find((x) => x.checkId === "agents-md.present")?.reason).toBe("missing_fact:files.present");
    expect(missing.level).toBe(0);
    expect(missing.levelState).toBe("unconfirmed");
  });

  test("deterministic: same inputs, same result", async () => {
    const pack = await loadRulePackDir(CORE_DIR);
    expect(evaluatePack(pack, healthyFacts(), { now, ...JUDGED })).toEqual(
      evaluatePack(pack, healthyFacts(), { now, ...JUDGED }),
    );
  });
});

const MANIFEST = `apiVersion: footing.dev/v1
kind: RulePack
metadata: { id: test-pack, version: 1.0.0, title: Test }
engine: ">=0.4.0 <0.5.0"
levels: [{ id: 1, name: One }, { id: 2, name: Two }, { id: 3, name: Three }]
categories: [{ id: ready, levelled: true }, { id: health, levelled: false }]
parameters:
  x.max: { default: 5, byArchetype: { docs: null } }
`;
const TOPIC = "---\nid: t\ntitle: T\nkind: local\n---\nbody";

function pack(checks: string, manifest = MANIFEST): RulePack {
  return parseRulePack({ "pack.yaml": manifest, "checks/a.yaml": checks, "topics/t.md": TOPIC });
}

describe("loader lint", () => {
  test("reports every problem at once", () => {
    try {
      pack(`
- { id: a.one, category: ready, level: 1, required: true, topic: missing, type: llm-vibes }
- { id: a.two, category: nope, type: fact, with: { fact: x, op: equals } }
- { id: a.three, category: health, level: 1, type: fact, with: { fact: x, op: nonEmpty }, dependsOn: [a.zero] }
- { id: a.four, category: health, type: fact-age, with: { fact: x, maxAgeDays: "{{param y.max}}" } }
`);
      throw new Error("expected RulePackError");
    } catch (e) {
      expect(e).toBeInstanceOf(RulePackError);
      const problems = (e as RulePackError).problems.join("\n");
      expect(problems).toContain("unknown topic missing");
      expect(problems).toContain('check type "llm-vibes" is not supported by engine 0.4.0');
      expect(problems).toContain("unknown category nope");
      expect(problems).toContain("op equals needs a value");
      expect(problems).toContain("level set in non-levelled category");
      expect(problems).toContain("dependsOn unknown check a.zero");
      expect(problems).toContain("unknown parameter y.max");
    }
  });

  test("dependency cycles and engine range", () => {
    expect(() =>
      pack(`
- { id: a.one, category: health, type: fact, with: { fact: x, op: nonEmpty }, dependsOn: [a.two] }
- { id: a.two, category: health, type: fact, with: { fact: x, op: nonEmpty }, dependsOn: [a.one] }
`),
    ).toThrow("dependsOn cycle");
    expect(() => pack("[]", MANIFEST.replace(">=0.4.0 <0.5.0", ">=1.0.0"))).toThrow("pack needs engine >=1.0.0");
  });
});

describe("engine", () => {
  test("levels: stop at the first level with a blocking result or no checks", () => {
    const p = pack(`
- { id: r.one, category: ready, level: 1, required: true, type: fact, with: { fact: a, op: equals, value: true } }
- { id: r.two, category: ready, level: 2, required: true, type: fact, with: { fact: b, op: equals, value: true } }
- { id: r.info, category: ready, level: 2, type: fact, with: { fact: c, op: equals, value: true } }
`);
    const facts = (a: boolean, b: boolean) => [fact("a", a), fact("b", b), fact("c", false)];
    expect(evaluatePack(p, facts(true, true), { now }).level).toBe(2); // level 3 has no checks
    expect(evaluatePack(p, facts(true, false), { now }).level).toBe(1);
    expect(evaluatePack(p, facts(false, true), { now }).level).toBe(0);
    const unknownAtNext = evaluatePack(p, [fact("a", true)], { now });
    expect(unknownAtNext.level).toBe(1);
    expect(unknownAtNext.levelState).toBe("unconfirmed");
  });

  test("fact operators, all/any, parameters null per archetype", () => {
    const p = pack(`
- { id: h.in, category: health, type: fact, with: { fact: v, op: in, value: [private, internal] } }
- { id: h.gte, category: health, type: fact, with: { fact: n, op: gte, value: 3 } }
- { id: h.contains, category: health, type: fact, with: { fact: l, op: contains, value: bun } }
- id: h.any
  category: health
  type: any
  with: { checks: [{ type: fact, with: { fact: n, op: lte, value: 1 } }, { type: fact, with: { fact: v, op: equals, value: private } }] }
- id: h.all
  category: health
  type: all
  with: { checks: [{ type: fact, with: { fact: n, op: gte, value: 1 } }, { type: fact, with: { fact: missing, op: nonEmpty } }] }
- { id: h.age, category: health, type: fact-age, with: { fact: t, maxAgeDays: "{{param x.max}}" } }
- { id: h.archetype, category: health, appliesTo: { archetypes: [service] }, type: fact, with: { fact: n, op: gte, value: 0 } }
`);
    const facts = [fact("v", "private"), fact("n", 3), fact("l", ["npm", "bun"]), fact("t", "2026-12-01T00:00:00Z")];
    const s = statuses(evaluatePack(p, facts, { now }));
    expect(s).toEqual({
      "h.in": "pass",
      "h.gte": "pass",
      "h.contains": "pass",
      "h.any": "pass",
      "h.all": "unknown",
      "h.age": "fail",
      "h.archetype": "not_applicable",
    });
    const docs = statuses(evaluatePack(p, [...facts, fact("repo.archetype", "docs")], { now }));
    expect(docs["h.age"]).toBe("not_applicable");
  });

  test("file-content: match, no-match, files missing, probe not collected", () => {
    const p = pack(`
- { id: h.match, category: health, type: file-content, with: { paths: ["ci/*.yml"], regex: "lint" } }
- { id: h.none, category: health, type: file-content, with: { paths: ["ci/*.yml"], regex: "Manual", ignoreCase: true, expect: no-match } }
- { id: h.other, category: health, type: file-content, with: { paths: ["x"], regex: "y" } }
`);
    const probes = packContentProbes(p);
    expect(probes.map(probeKey)).toEqual(["(?i)Manual @ ci/*.yml", "lint @ ci/*.yml", "y @ x"]);
    const facts = (
      m: Record<string, { files: string[]; matches: Array<{ path: string; line: number; text: string }> }>,
    ) => [fact("files.content_probes", m)];
    const s = statuses(
      evaluatePack(
        p,
        facts({
          "lint @ ci/*.yml": {
            files: ["ci/a.yml"],
            matches: [{ path: "ci/a.yml", line: 3, text: "run: npm run lint" }],
          },
          "(?i)Manual @ ci/*.yml": { files: ["ci/a.yml"], matches: [] },
        }),
        { now },
      ),
    );
    expect(s).toEqual({ "h.match": "pass", "h.none": "pass", "h.other": "unknown" });
    const empty = evaluatePack(
      p,
      facts({ "lint @ ci/*.yml": { files: [], matches: [] }, "(?i)Manual @ ci/*.yml": { files: [], matches: [] } }),
      { now },
    );
    expect(empty.results.find((r) => r.checkId === "h.match")?.reason).toBe("no_files");
    expect(statuses(empty)["h.none"]).toBe("pass");
  });

  test("helpers", () => {
    expect(satisfies("0.1.0", ">=0.1.0 <0.2.0")).toBe(true);
    expect(satisfies("0.2.0", ">=0.1.0 <0.2.0")).toBe(false);
    expect(render("Found {{matches[0]}} ({{n}})", { matches: ["AGENTS.md"], n: 2 })).toBe("Found AGENTS.md (2)");
  });
});

describe("agent-judgment (engine 0.3)", () => {
  const RUBRIC = `id: r
version: 2.0.0
criteria:
  - { id: a, weight: 3, question: "A?" }
  - { id: b, weight: 1, question: "B?" }
`;
  const SKILL = "---\nname: grader\nversion: 0.1.0\ndescription: Grades.\n---\n\n# Grade\n";
  const CHECKS = `
- { id: doc.present, category: ready, level: 1, required: true, type: file-exists, with: { paths: [DOC.md] } }
- id: doc.good
  category: ready
  level: 1
  dependsOn: [doc.present]
  type: agent-judgment
  with: { rubric: rubrics/r.yaml, skill: grader, files: [DOC.md, "docs/*.md"], facts: [tech.*, repo.size_kb], thresholds: { pass: 0.75, warn: 0.5 } }
  explain: { fail: "Scored {{score}}." }
`;
  const p = parseRulePack({
    "pack.yaml": MANIFEST,
    "checks/a.yaml": CHECKS,
    "rubrics/r.yaml": RUBRIC,
    "skills/grader/SKILL.md": SKILL,
  });
  const ref = (h: string) => ({ hash: `sha256:${h.repeat(64)}`, size: 3, text: `text ${h}`, truncated: false });
  const facts = (present = { "DOC.md": ["DOC.md"], "docs/*.md": ["docs/x.md"] }) => [
    fact("files.present", present),
    fact("files.content_ref", { "DOC.md": ref("1"), "docs/x.md": ref("2") }),
    fact("tech.build_tools", ["dotnet"]),
    fact("tech.languages", [], "unavailable"),
    fact("repo.size_kb", 10),
    fact("repo.archived", false),
  ];
  const files = { "DOC.md": "1".repeat(64), "docs/x.md": "2".repeat(64) };
  const run = (j?: RecordedJudgment, f = facts()) =>
    evaluatePack(p, f, { now, judgments: j ? { "doc.good": j } : {} }).results.find((r) => r.checkId === "doc.good");

  test("thresholds give pass / warn / fail; evidence has scores, quotes and the model", () => {
    expect(run(judged(0.75, files))?.status).toBe("pass");
    expect(run(judged(0.5, files))?.status).toBe("warn");
    const fail = run(judged(0.4999, files));
    expect(fail?.status).toBe("fail");
    expect(fail?.reason).toBe("Scored 0.5.");
    expect(fail?.evidence).toMatchObject({
      rubric: "agents-md@1.0.0",
      model: "fake/judge",
      files: ["DOC.md", "docs/x.md"],
      criteria: [{ id: "commands-accurate", score: 3, quotes: ["bun test"] }],
    });
  });

  test("not judged, judge unknown, stale judgment, nothing to judge, dependency failed", () => {
    expect(run()).toMatchObject({ status: "unknown", reason: "judge_not_run", evidence: { judgePending: true } });
    expect(run({ status: "unknown", reason: "run_cap_reached" })).toMatchObject({
      status: "unknown",
      reason: "run_cap_reached",
    });
    expect(run(judged(0.9, { ...files, "DOC.md": "f".repeat(64) }))).toMatchObject({
      status: "unknown",
      reason: "judgment_stale",
      evidence: { files: ["DOC.md"] },
    });
    expect(run(judged(0.9, { "DOC.md": "1".repeat(64) }))?.reason).toBe("judgment_stale");
    expect(run(undefined, facts({ "DOC.md": ["DOC.md"], "docs/*.md": [] }))?.status).toBe("unknown");
    const noCapture = [fact("files.present", { "DOC.md": ["DOC.md"], "docs/*.md": [] }), fact("files.content_ref", {})];
    expect(run(undefined, noCapture)).toMatchObject({ status: "not_applicable", reason: "no_files_to_judge" });
    expect(run(judged(0.9, files), facts({ "DOC.md": [], "docs/*.md": [] }))?.reason).toBe(
      "dependency_not_met:doc.present",
    );
  });

  test("judgmentRequests: what the judge needs, only for checks still to judge", () => {
    const f = facts();
    const first = evaluatePack(p, f, { now });
    const [req, ...rest] = judgmentRequests(p, f, first);
    expect(rest).toEqual([]);
    expect(req).toEqual({
      checkId: "doc.good",
      rubric: p.rubrics["rubrics/r.yaml"]?.rubric as never,
      rubricText: RUBRIC,
      skill: { name: "grader", version: "0.1.0", content: SKILL },
      files: [
        { path: "DOC.md", content: "text 1", sha256: "1".repeat(64) },
        { path: "docs/x.md", content: "text 2", sha256: "2".repeat(64) },
      ],
      // tech.* and the named key; an unavailable fact is left out.
      facts: { "repo.size_kb": 10, "tech.build_tools": ["dotnet"] },
    });
    const judgedOnce = evaluatePack(p, f, { now, judgments: { "doc.good": judged(0.9, files) } });
    expect(judgmentRequests(p, f, judgedOnce)).toEqual([]);
    const blocked = facts({ "DOC.md": [], "docs/*.md": [] });
    expect(judgmentRequests(p, blocked, evaluatePack(p, blocked, { now }))).toEqual([]);
    expect(packCapturePatterns(p)).toEqual(["DOC.md", "docs/*.md"]);
  });

  test("loader: rubric and skill must exist and be valid; skills are small and named after their directory", () => {
    const problems = (files: Record<string, string>) => {
      try {
        parseRulePack({ "pack.yaml": MANIFEST, "checks/a.yaml": CHECKS, ...files });
        return [];
      } catch (e) {
        return (e as RulePackError).problems;
      }
    };
    expect(problems({})).toEqual([
      "check doc.good: unknown rubric rubrics/r.yaml",
      "check doc.good: unknown skill grader",
    ]);
    expect(
      problems({
        "rubrics/r.yaml":
          "id: r\nversion: 1.0.0\ncriteria: [{ id: a, weight: 1, question: A }, { id: a, weight: 1, question: B }]\n",
        "skills/grader/SKILL.md": SKILL.replace("name: grader", "name: other"),
        "skills/big/SKILL.md": `${SKILL.replace("name: grader", "name: big")}${"x".repeat(33 * 1024)}`,
      }),
    ).toEqual([
      "rubrics/r.yaml: (root): duplicate criterion a",
      "skills/grader/SKILL.md: name other differs from its directory",
      `skills/big/SKILL.md: ${SKILL.length - "grader".length + "big".length + 33 * 1024} bytes; a skill is at most 32768`,
      "check doc.good: unknown rubric rubrics/r.yaml",
      "check doc.good: unknown skill grader",
    ]);
    expect(problems({ "rubrics/r.yaml": RUBRIC, "skills/grader/SKILL.md": SKILL })).toEqual([]);
    const bad = CHECKS.replace("pass: 0.75, warn: 0.5", "pass: 0.5, warn: 0.75");
    expect(() =>
      parseRulePack({
        "pack.yaml": MANIFEST,
        "checks/a.yaml": bad,
        "rubrics/r.yaml": RUBRIC,
        "skills/grader/SKILL.md": SKILL,
      }),
    ).toThrow("thresholds.warn must not exceed thresholds.pass");
  });

  test("footing-core: agents-md.accurate is not required, so an unknown judgment keeps the level", async () => {
    const r = evaluatePack(core, healthyFacts(), { now });
    expect(statuses(r)["agents-md.accurate"]).toBe("unknown");
    expect(r.level).toBe(4);
    expect(r.levelState).toBe("confirmed");
    expect(
      judgmentRequests(core, healthyFacts(), r).map((q) => [q.checkId, q.files.map((f) => f.path), q.facts]),
    ).toEqual([
      ["agents-md.accurate", ["AGENTS.md"], { "files.present": expect.any(Object), "tech.build_tools": ["bun"] }],
    ]);
  });
});

describe("file-exists: expect and minBytes (engine 0.4)", () => {
  const CHECKS = `
- { id: doc.present, category: health, type: file-exists, with: { paths: [DOC.md, "**/DOC.md"], rootRequired: true, minBytes: 100 } }
- { id: local.absent, category: health, type: file-exists, with: { paths: [".agent/settings.local.json"], expect: absent } }
`;
  const p = parseRulePack({ "pack.yaml": MANIFEST, "checks/a.yaml": CHECKS });
  const run = (present: Record<string, string[]>, sizes: Record<string, number | null> | null) => {
    const facts = [fact("files.present", present)];
    if (sizes) facts.push(fact("files.sizes", sizes));
    const r = evaluatePack(p, facts, { now });
    return (id: string) => r.results.find((x) => x.checkId === id);
  };
  const files = (doc: string[], local: string[] = []) => ({
    "DOC.md": doc.filter((x) => !x.includes("/")),
    "**/DOC.md": doc,
    ".agent/settings.local.json": local,
  });

  test("a root file at or over minBytes passes", () => {
    expect(run(files(["DOC.md"]), { "DOC.md": 100 })("doc.present")).toMatchObject({ status: "pass", reason: "found" });
  });

  test("a root file under minBytes is a stub: fail too_small, even with a big nested copy", () => {
    const r = run(files(["DOC.md", "pkg/DOC.md"]), { "DOC.md": 14, "pkg/DOC.md": 5000 })("doc.present");
    expect(r).toMatchObject({ status: "fail", reason: "too_small" });
    expect(r?.evidence).toMatchObject({ small: ["DOC.md"], matches: ["pkg/DOC.md"] });
  });

  test("no file: fail not_found", () => {
    expect(run(files([]), {})("doc.present")).toMatchObject({ status: "fail", reason: "not_found" });
  });

  test("a null size (over the clone's blob limit) counts as large", () => {
    expect(run(files(["DOC.md"]), { "DOC.md": null })("doc.present")?.status).toBe("pass");
  });

  test("minBytes without files.sizes is unknown, never a guess", () => {
    expect(run(files(["DOC.md"]), null)("doc.present")?.status).toBe("unknown");
    expect(run(files(["DOC.md"]), {})("doc.present")).toMatchObject({
      status: "unknown",
      reason: "size_not_collected",
    });
  });

  test("expect absent: pass when no file matches, fail when one does", () => {
    expect(run(files([]), {})("local.absent")).toMatchObject({ status: "pass", reason: "absent" });
    const r = run(files([], [".agent/settings.local.json"]), {})("local.absent");
    expect(r).toMatchObject({ status: "fail", reason: "found" });
    expect(r?.evidence).toMatchObject({ matches: [".agent/settings.local.json"] });
  });

  test("the loader refuses minBytes with expect absent and unknown with keys", () => {
    const bad = (w: string) => () =>
      parseRulePack({
        "pack.yaml": MANIFEST,
        "checks/a.yaml": `- { id: x, category: health, type: file-exists, with: ${w} }`,
      });
    expect(bad("{ paths: [A], expect: absent, minBytes: 10 }")).toThrow(RulePackError);
    expect(bad("{ paths: [A], minByte: 10 }")).toThrow(RulePackError);
  });
});
