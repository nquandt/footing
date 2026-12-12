import { describe, expect, test } from "bun:test";
import type { RepoListItem } from "@footing/api-contract";
import type { AssessmentPoint } from "@footing/ports";
import { levelTrend, packMarkers, rollup } from "../src/rollups.ts";

const point = (repoId: string, createdAt: string, level: number, packVersion = "1.0.0"): AssessmentPoint => ({
  id: `a-${repoId}-${createdAt}`,
  repoId,
  packId: "core",
  packVersion,
  level,
  levelState: "confirmed",
  counts: {} as AssessmentPoint["counts"],
  createdAt,
});

describe("levelTrend", () => {
  test("carries each repo's latest level forward day by day, up to today", () => {
    const history = [
      point("a", "2026-12-01T10:00:00Z", 0),
      point("b", "2026-12-01T11:00:00Z", 0),
      point("a", "2026-12-03T10:00:00Z", 1),
    ];
    const t = levelTrend(history, new Set(["a", "b"]), "2026-12-04");
    expect(t.map((d) => d.date)).toEqual(["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"]);
    expect(t[1]).toEqual({ date: "2026-12-02", levels: { "0": 2 }, assessed: 2 });
    expect(t[3]).toEqual({ date: "2026-12-04", levels: { "0": 1, "1": 1 }, assessed: 2 });
  });

  test("ignores repos outside the scope and returns nothing without history", () => {
    expect(levelTrend([point("x", "2026-12-01T00:00:00Z", 1)], new Set(["a"]), "2026-12-02")).toEqual([]);
  });

  test("keeps the last year, starting from the levels known before it", () => {
    const t = levelTrend([point("a", "2024-01-01T00:00:00Z", 1)], new Set(["a"]), "2026-12-04");
    expect(t).toHaveLength(366);
    expect(t[0]).toEqual({ date: "2025-12-04", levels: { "1": 1 }, assessed: 1 });
  });
});

test("packMarkers: the first day each pack version was used", () => {
  const h = [point("a", "2026-12-01T00:00:00Z", 0), point("a", "2026-12-05T00:00:00Z", 0, "1.1.0")];
  expect(packMarkers(h, new Set(["a"]))).toEqual([
    { date: "2026-12-01", packId: "core", version: "1.0.0" },
    { date: "2026-12-05", packId: "core", version: "1.1.0" },
  ]);
});

function item(id: string, over: Partial<RepoListItem> = {}): RepoListItem {
  return {
    id,
    key: `github:github.com/o/${id}`,
    name: id,
    url: "",
    platform: "github",
    connection: { id: "gh", displayName: "GH" },
    namespace: "o",
    archived: false,
    disabled: false,
    visibility: "private",
    defaultBranch: "main",
    lastChangedAt: null,
    tech: [],
    codeowners: { path: ".github/CODEOWNERS", defaultOwners: ["@o/team"] },
    assessment: {
      id: `a-${id}`,
      packId: "core",
      packVersion: "1.0.0",
      createdAt: "2026-12-01T00:00:00Z",
      level: 1,
      levelState: "confirmed",
      checks: [{ checkId: "agents-md.present", status: "pass", reason: "" }],
    },
    teams: [],
    claim: null,
    ...over,
  };
}

test("rollup: levels, signals and namespaces count active repos only", () => {
  const items = [
    item("a"),
    item("b", {
      codeowners: { path: null, defaultOwners: [] },
      assessment: {
        id: "a-b",
        packId: "core",
        packVersion: "1.0.0",
        createdAt: "2026-12-01T00:00:00Z",
        level: 0,
        levelState: "unconfirmed",
        checks: [
          { checkId: "agents-md.present", status: "fail", reason: "" },
          { checkId: "activity.recent-change", status: "fail", reason: "" },
        ],
      },
    }),
    item("c", { assessment: null, codeowners: { path: "CODEOWNERS", defaultOwners: [] } }),
    item("z", { archived: true }),
  ];
  const r = rollup(
    items,
    [],
    new Map([["agents-md.present", "AGENTS.md"]]),
    { connection: null, namespace: null, team: null },
    "2026-12-08",
  );
  expect(r.repos).toBe(3);
  expect(r.assessed).toBe(2);
  expect(r.archived).toBe(1);
  expect(r.levels.slice(0, 2)).toEqual([
    { level: 0, confirmed: 0, unconfirmed: 1 },
    { level: 1, confirmed: 1, unconfirmed: 0 },
  ]);
  expect(r.signals).toEqual({ noCodeowners: 1, noDefaultOwner: 1, noAgentsMd: 1, quiet: 1, notAssessed: 1 });
  expect(r.checks.find((c) => c.checkId === "agents-md.present")).toEqual({
    checkId: "agents-md.present",
    title: "AGENTS.md",
    counts: { pass: 1, fail: 1 },
  });
  expect(r.namespaces).toEqual([
    { connection: "gh", namespace: "o", repos: 3, assessed: 2, atLevel1: 1, opportunities: 2 },
  ]);
});
