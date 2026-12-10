import { describe, expect, test } from "bun:test";
import {
  type ChangeInput,
  chooseMode,
  decideCollect,
  headDecision,
  refreshDue,
  refreshPhaseMs,
} from "../src/collect.ts";

const DAY = 24 * 60 * 60 * 1000;
const now = new Date("2026-12-08T10:00:00.000Z");

function input(over: Partial<ChangeInput> = {}): ChangeInput {
  return {
    repoKey: "github:github.com/contoso/web",
    now,
    force: false,
    refreshDays: 7,
    snapshot: {
      collectedAt: "2026-12-08T09:00:00.000Z",
      commitSha: "abc",
      factCatalogVersion: "1.0.0",
      factKeys: ["files.present", "repo.archived"],
    },
    factCatalogVersion: "1.0.0",
    requiredFacts: ["files.present", "repo.archived"],
    pushedAt: "2026-12-01T00:00:00.000Z",
    lastPushedAt: "2026-12-01T00:00:00.000Z",
    canCheckHead: true,
    ...over,
  };
}

describe("change detection (ADR-0019 decision 3)", () => {
  test("new, forced, missing facts, a new fact catalog", () => {
    expect(decideCollect(input({ snapshot: null }))).toEqual({ action: "collect", reason: "new" });
    expect(decideCollect(input({ force: true }))).toEqual({ action: "collect", reason: "forced" });
    expect(decideCollect(input({ requiredFacts: ["files.present", "codeowners.path"] }))).toEqual({
      action: "collect",
      reason: "missing_facts",
    });
    expect(decideCollect(input({ factCatalogVersion: "1.1.0" }))).toMatchObject({ reason: "missing_facts" });
  });

  test("a pack that adds a file pattern or a line probe re-collects instead of reading unknown", () => {
    const snapshot = {
      ...(input().snapshot as NonNullable<ReturnType<typeof input>["snapshot"]>),
      inputs: ["path:AGENTS.md"],
    };
    expect(decideCollect(input({ snapshot, requiredInputs: ["path:AGENTS.md"] })).action).toBe("check_head");
    expect(decideCollect(input({ snapshot, requiredInputs: ["path:AGENTS.md", "probe:lint @ ci.yml"] }))).toEqual({
      action: "collect",
      reason: "missing_facts",
    });
  });

  test("pushedAt changed since the last collect", () => {
    expect(decideCollect(input({ pushedAt: "2026-12-08T08:00:00.000Z" }))).toEqual({
      action: "collect",
      reason: "pushed",
    });
    // No collect recorded yet (a snapshot from before job records): compare with the snapshot time.
    expect(decideCollect(input({ lastPushedAt: undefined, pushedAt: "2026-12-08T09:30:00.000Z" }))).toMatchObject({
      reason: "pushed",
    });
    expect(decideCollect(input({ lastPushedAt: undefined }))).toEqual({ action: "check_head" });
  });

  test("unchanged pushedAt: the remote head decides when git can tell; otherwise skip (or collect with no signal)", () => {
    expect(decideCollect(input())).toEqual({ action: "check_head" });
    expect(decideCollect(input({ canCheckHead: false }))).toEqual({ action: "skip", reason: "unchanged" });
    expect(decideCollect(input({ canCheckHead: false, pushedAt: null, lastPushedAt: null }))).toEqual({
      action: "collect",
      reason: "no_change_signal",
    });
    expect(headDecision("abc", { branch: "main", sha: "abc" })).toEqual({ action: "skip", reason: "unchanged" });
    expect(headDecision("abc", { branch: "main", sha: "def" })).toEqual({ action: "collect", reason: "head_changed" });
    expect(headDecision(null, { branch: null, sha: null })).toMatchObject({ action: "skip" }); // still empty
  });

  test("weekly refresh: once per period, at a stable per-repo phase spread over the week", () => {
    const key = "github:github.com/contoso/web";
    const phase = refreshPhaseMs(key, 7 * DAY);
    expect(refreshPhaseMs(key, 7 * DAY)).toBe(phase);
    const slotStart = Math.ceil((now.getTime() - phase) / (7 * DAY)) * 7 * DAY + phase; // next slot after now
    expect(refreshDue(key, now, new Date(slotStart - 1), 7)).toBe(false);
    expect(refreshDue(key, now, new Date(slotStart), 7)).toBe(true);
    expect(refreshDue(key, new Date(slotStart), new Date(slotStart + 6 * DAY), 7)).toBe(false);
    expect(refreshDue(key, now, new Date(now.getTime() + 7 * DAY), 7)).toBe(true); // a full period always is
    expect(decideCollect(input({ now: new Date(now.getTime() + 8 * DAY) }))).toMatchObject({ reason: "refresh" });

    // 700 repos land on all 7 days of the week, roughly evenly.
    const perDay = new Array(7).fill(0);
    for (let i = 0; i < 700; i++) perDay[Math.floor(refreshPhaseMs(`github:github.com/o/r${i}`, 7 * DAY) / DAY)]++;
    for (const n of perDay) expect(n).toBeGreaterThan(60);
  });

  test("clone unless configured off, not offered, or over maxRepoBytes (GitHub size is KiB)", () => {
    const clone = { clone: { cloneSpec: async () => ({ url: "", headers: {}, expiresAt: now }) } };
    const cfg = { mode: "clone" as const, maxRepoBytes: 2 * 1024 ** 3 };
    expect(chooseMode({ sizeKb: 1024 }, clone, cfg)).toEqual({ mode: "clone", oversize: false });
    expect(chooseMode({ sizeKb: 3 * 1024 * 1024 }, clone, cfg)).toEqual({ mode: "api", oversize: true });
    expect(chooseMode({ sizeKb: null }, clone, cfg)).toEqual({ mode: "clone", oversize: false });
    expect(chooseMode({ sizeKb: 1 }, {}, cfg)).toEqual({ mode: "api", oversize: false });
    expect(chooseMode({ sizeKb: 1 }, clone, { ...cfg, mode: "api" })).toEqual({ mode: "api", oversize: false });
  });
});
