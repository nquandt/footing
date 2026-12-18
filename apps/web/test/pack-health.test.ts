import { describe, expect, test } from "bun:test";
import type { CheckDetailDto, RepoDetail } from "@footing/api-contract";
import { evidenceText, filterChecks, packCounts, packViews } from "../src/ui/packHealth.ts";

const check = (checkId: string, status: string, level: number | null = 1): CheckDetailDto =>
  ({
    checkId,
    status,
    reason: "",
    title: checkId,
    category: "c",
    level,
    required: false,
    topic: null,
    evidence: null,
  }) as CheckDetailDto;

describe("packViews", () => {
  test("the main pack first, then each team pack", () => {
    const r = {
      assessment: { packId: "core", level: 2, levelState: "stable", checks: [] },
      checks: [check("a", "pass")],
      teamViews: [{ packId: "team-x", teamIds: ["t1"], level: 1, levelState: "stable", checks: [check("b", "fail")] }],
    } as unknown as RepoDetail;
    expect(packViews(r).map((v) => [v.key, v.packId, v.level, v.checks.length, v.teamIds])).toEqual([
      ["main", "core", 2, 1, []],
      ["team:team-x", "team-x", 1, 1, ["t1"]],
    ]);
  });

  test("no views before the first assessment and with no team packs", () => {
    expect(packViews({ assessment: null, checks: [] } as unknown as RepoDetail)).toEqual([]);
  });
});

describe("packCounts and filterChecks", () => {
  const checks = [
    check("p2", "pass", 2),
    check("f3", "fail", 3),
    check("w1", "warn", 1),
    check("na", "not_applicable"),
    check("h", "fail", null),
  ];

  test("counts pass, open (fail and warn) and the rest", () => {
    expect(packCounts(checks)).toEqual({ pass: 1, open: 3, other: 1 });
  });

  test("open shows fail and warn, by level, with no-level checks last", () => {
    expect(filterChecks(checks, "open").map((c) => c.checkId)).toEqual(["w1", "f3", "h"]);
  });

  test("pass shows only passes; all puts the open checks first", () => {
    expect(filterChecks(checks, "pass").map((c) => c.checkId)).toEqual(["p2"]);
    expect(filterChecks(checks, "all").map((c) => c.checkId)).toEqual(["w1", "f3", "h", "na", "p2"]);
  });
});

describe("evidenceText", () => {
  test("none for null, undefined and an empty object", () => {
    expect(evidenceText(null)).toBeNull();
    expect(evidenceText(undefined)).toBeNull();
    expect(evidenceText({})).toBeNull();
  });

  test("a string as is, an object as JSON, and a long text cut", () => {
    expect(evidenceText("no file")).toBe("no file");
    expect(evidenceText({ path: "x" })).toBe('{\n  "path": "x"\n}');
    expect(evidenceText("a".repeat(10), 4)).toBe("aaaa\n…");
  });
});
