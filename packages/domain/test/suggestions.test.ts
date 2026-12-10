import { describe, expect, test } from "bun:test";
import {
  allowedActions,
  deriveSuggestions,
  type Suggestion,
  type SuggestionAction,
  type SuggestionState,
  type TopicCheckResult,
  transition,
  wake,
} from "../src/index.ts";

const T0 = new Date("2026-12-09T12:00:00Z");
const later = (days: number) => new Date(T0.getTime() + days * 86_400_000);

function sug(state: SuggestionState, extra: Partial<Suggestion> = {}): Suggestion {
  return {
    id: "sug_1",
    repoId: "repo_1",
    topicId: "agents-md",
    checkIds: ["agents.file-present"],
    state,
    stateReason: null,
    snoozedUntil: null,
    assigneeId: null,
    firstSeenAssessmentId: "asmt_1",
    lastSeenAssessmentId: "asmt_1",
    createdAt: T0.toISOString(),
    updatedAt: T0.toISOString(),
    ...extra,
  };
}

const ok = (s: Suggestion, a: SuggestionAction, now = T0) => {
  const r = transition(s, a, now);
  if (!r.ok) throw new Error(r.error);
  return r.suggestion;
};
const refused = (s: Suggestion, a: SuggestionAction, now = T0) => {
  const r = transition(s, a, now);
  if (r.ok) throw new Error(`expected ${a.type} on ${s.state} to be refused`);
  return r.error;
};

describe("state machine", () => {
  test("snooze: until a future time, open again when it passes", () => {
    const s = ok(sug("open"), { type: "snooze", until: later(7).toISOString(), reason: " after the release " });
    expect(s).toMatchObject({
      state: "snoozed",
      snoozedUntil: later(7).toISOString(),
      stateReason: "after the release",
    });
    expect(wake(s, later(6))).toBe(s);
    expect(wake(s, later(7))).toMatchObject({ state: "open", snoozedUntil: null, stateReason: null });
    expect(refused(sug("open"), { type: "snooze", until: T0.toISOString() })).toContain("future");
    expect(refused(sug("open"), { type: "snooze", until: "soon" })).toContain("date");
    // snoozing again moves the date
    expect(ok(s, { type: "snooze", until: later(30).toISOString() }).snoozedUntil).toBe(later(30).toISOString());
  });

  test("won't adopt needs a reason and stays until a person reopens it", () => {
    expect(refused(sug("open"), { type: "wont_adopt", reason: "  " })).toContain("why");
    expect(refused(sug("open"), { type: "wont_adopt", reason: "x".repeat(501) })).toContain("500");
    const w = ok(sug("open"), { type: "wont_adopt", reason: "Generated repo" });
    expect(w).toMatchObject({ state: "wont_adopt", stateReason: "Generated repo" });
    expect(wake(w, later(400))).toBe(w);
    expect(ok(w, { type: "reopen" })).toMatchObject({ state: "open", stateReason: null });
  });

  test("reopen: from snoozed, won't adopt and declined only", () => {
    for (const st of ["snoozed", "wont_adopt", "declined"] as const)
      expect(
        ok(sug(st, { snoozedUntil: st === "snoozed" ? later(3).toISOString() : null }), { type: "reopen" }).state,
      ).toBe("open");
    for (const st of ["open", "proposed", "pr_open", "done", "resolved"] as const)
      expect(refused(sug(st), { type: "reopen" })).toContain(`is ${st}`);
  });

  test("propose and apply: open → proposed → pr_open → done | declined; discard goes back to open", () => {
    const p = ok(sug("open"), { type: "propose" });
    expect(p.state).toBe("proposed");
    expect(ok(p, { type: "discard_proposal" }).state).toBe("open");
    const pr = ok(p, { type: "open_pr", assigneeId: "ada" });
    expect(pr).toMatchObject({ state: "pr_open", assigneeId: "ada" });
    expect(ok(pr, { type: "pr_merged" }).state).toBe("done");
    const d = ok(pr, { type: "pr_closed" });
    expect(d).toMatchObject({ state: "declined", stateReason: "pr_closed" });
    expect(refused(sug("pr_open"), { type: "propose" })).toContain("pr_open");
    expect(refused(sug("declined"), { type: "propose" })).toContain("declined");
    expect(refused(sug("snoozed", { snoozedUntil: later(1).toISOString() }), { type: "propose" })).toContain("snoozed");
  });

  test("a snooze that has passed counts as open for the next action", () => {
    const s = sug("snoozed", { snoozedUntil: later(1).toISOString() });
    expect(ok(s, { type: "propose" }, later(2)).state).toBe("proposed");
  });

  test("assign keeps the state; not on finished suggestions", () => {
    const a = ok(sug("wont_adopt", { stateReason: "r" }), { type: "assign", userId: "ada" });
    expect(a).toMatchObject({ state: "wont_adopt", stateReason: "r", assigneeId: "ada" });
    expect(ok(a, { type: "unassign" }).assigneeId).toBeNull();
    expect(refused(sug("done"), { type: "assign", userId: "ada" })).toContain("done");
    expect(refused(sug("resolved"), { type: "unassign" })).toContain("resolved");
  });

  test("allowed actions per state", () => {
    expect(allowedActions(sug("open"))).toEqual(["snooze", "wont_adopt", "assign", "unassign", "propose"]);
    expect(allowedActions(sug("declined"))).toEqual(["reopen", "assign", "unassign"]);
    expect(allowedActions(sug("done"))).toEqual([]);
  });
});

describe("derivation from an assessment", () => {
  let n = 0;
  const derive = (
    results: TopicCheckResult[],
    existing: Suggestion[] = [],
    extra: { topics?: string[]; now?: Date } = {},
  ) =>
    deriveSuggestions({
      repoId: "repo_1",
      assessmentId: "asmt_2",
      results,
      topics: new Set(extra.topics ?? ["agents-md", "codeowners"]),
      existing,
      now: extra.now ?? T0,
      newId: () => `sug_new${++n}`,
    });
  const r = (checkId: string, topicId: string, status: TopicCheckResult["status"], suggestOnWarn = false) => ({
    checkId,
    topicId,
    status,
    suggestOnWarn,
  });

  test("a failing check opens one suggestion per topic with its failing checks", () => {
    n = 0;
    const out = derive([
      r("agents.file-present", "agents-md", "fail"),
      r("agents.size", "agents-md", "fail"),
      r("codeowners.present", "codeowners", "pass"),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]?.from).toBeNull();
    expect(out[0]?.suggestion).toMatchObject({
      id: "sug_new1",
      topicId: "agents-md",
      state: "open",
      checkIds: ["agents.file-present", "agents.size"],
      firstSeenAssessmentId: "asmt_2",
      lastSeenAssessmentId: "asmt_2",
    });
  });

  test("warnings open one only with suggestOnWarn", () => {
    expect(derive([r("agents.size", "agents-md", "warn")])).toEqual([]);
    expect(derive([r("agents.size", "agents-md", "warn", true)])[0]?.suggestion.state).toBe("open");
  });

  test("the state a person chose is kept; checks and last seen follow the assessment", () => {
    for (const st of ["snoozed", "wont_adopt", "proposed", "pr_open", "declined"] as const) {
      const s = sug(st, { snoozedUntil: st === "snoozed" ? later(5).toISOString() : null, stateReason: "why" });
      const [c] = derive([r("agents.other", "agents-md", "fail")], [s]);
      expect(c?.from).toBe(st);
      expect(c?.suggestion).toMatchObject({
        state: st,
        stateReason: "why",
        checkIds: ["agents.other"],
        lastSeenAssessmentId: "asmt_2",
      });
      expect(c?.suggestion.firstSeenAssessmentId).toBe("asmt_1");
    }
  });

  test("checks pass: open and snoozed resolve; set aside and in-flight ones stay", () => {
    const pass = [r("agents.file-present", "agents-md", "pass"), r("agents.size", "agents-md", "not_applicable")];
    expect(derive(pass, [sug("open")])[0]?.suggestion).toMatchObject({ state: "resolved", stateReason: "checks_pass" });
    expect(derive(pass, [sug("snoozed", { snoozedUntil: later(5).toISOString() })])[0]?.suggestion).toMatchObject({
      state: "resolved",
      snoozedUntil: null,
    });
    for (const st of ["wont_adopt", "proposed", "pr_open", "declined", "done", "resolved"] as const)
      expect(derive(pass, [sug(st)])).toEqual([]);
  });

  test("unknown or error results change nothing", () => {
    expect(derive([r("agents.file-present", "agents-md", "unknown")], [sug("open")])).toEqual([]);
    expect(
      derive([r("agents.file-present", "agents-md", "pass"), r("agents.size", "agents-md", "error")], [sug("open")]),
    ).toEqual([]);
  });

  test("a resolved or done topic that fails again opens again, same id", () => {
    for (const st of ["resolved", "done"] as const) {
      const [c] = derive([r("agents.file-present", "agents-md", "fail")], [sug(st, { stateReason: "checks_pass" })]);
      expect(c).toMatchObject({ from: st, suggestion: { id: "sug_1", state: "open", stateReason: null } });
    }
  });

  test("a passed snooze wakes even when nothing else changes", () => {
    const s = sug("snoozed", { snoozedUntil: later(1).toISOString() });
    const [c] = derive([r("agents.file-present", "agents-md", "unknown")], [s], { now: later(2) });
    expect(c).toMatchObject({ from: "snoozed", suggestion: { state: "open", snoozedUntil: null } });
  });

  test("a topic no pack has any more resolves as topic_retired", () => {
    const out = derive([], [sug("wont_adopt", { topicId: "old" }), sug("done", { topicId: "older" })], {
      topics: ["agents-md"],
    });
    expect(out).toHaveLength(1);
    expect(out[0]?.suggestion).toMatchObject({ topicId: "old", state: "resolved", stateReason: "topic_retired" });
  });
});
