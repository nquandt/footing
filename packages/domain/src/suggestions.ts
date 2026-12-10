import { z } from "zod";
import type { CheckStatus } from "./entities.ts";

// Suggestions (opportunities), docs/specs/domain-model.md#suggestionstate and assessment.md#suggestions.
// One per (repo, topic). Pure: the state machine, and the derivation from an assessment's check results.
// The server stores them; people move them with the actions below; Propose and Apply (F3.3, F3.4) use the
// proposal and PR transitions.

const isoDate = z.iso.datetime({ offset: true });

export const SuggestionState = z.enum([
  "open",
  "snoozed",
  "wont_adopt",
  "proposed",
  "pr_open",
  "done",
  "declined",
  "resolved",
]);
export type SuggestionState = z.infer<typeof SuggestionState>;
export const SUGGESTION_STATES = SuggestionState.options;

/** Set aside by a person: shown apart with the reason, never back on their own. */
export const SET_ASIDE_STATES: readonly SuggestionState[] = ["snoozed", "wont_adopt", "declined"];
/** Finished: the topic's checks pass (resolved) or our PR merged (done). A new failure opens them again. */
export const CLOSED_STATES: readonly SuggestionState[] = ["done", "resolved"];

export const REASON_MAX = 500;

export const Suggestion = z.object({
  id: z.string(),
  repoId: z.string(),
  topicId: z.string(),
  /** The topic's checks that fail (or warn with `suggestOnWarn`) in the last assessment that saw it. */
  checkIds: z.array(z.string()),
  state: SuggestionState,
  /** Why it is in its state: a person's reason (won't adopt, snooze) or a system code (`checks_pass`, `topic_retired`). */
  stateReason: z.string().max(REASON_MAX).nullable(),
  /** Only while snoozed: the suggestion is open again from this time. */
  snoozedUntil: isoDate.nullable(),
  /** The person who owns this improvement (set when they apply a PR, or explicitly). */
  assigneeId: z.string().nullable(),
  firstSeenAssessmentId: z.string(),
  lastSeenAssessmentId: z.string(),
  createdAt: isoDate,
  updatedAt: isoDate,
});
export type Suggestion = z.infer<typeof Suggestion>;

export type SuggestionAction =
  | { type: "snooze"; until: string; reason?: string }
  | { type: "wont_adopt"; reason: string }
  | { type: "reopen"; reason?: string }
  | { type: "assign"; userId: string }
  | { type: "unassign" }
  // Propose and Apply (F3.3, F3.4):
  | { type: "propose" }
  | { type: "discard_proposal" }
  | { type: "open_pr"; assigneeId?: string }
  | { type: "pr_merged" }
  | { type: "pr_closed" };

export type TransitionResult = { ok: true; suggestion: Suggestion } | { ok: false; error: string };

/** A snoozed suggestion whose date has passed is open. Apply before reading or changing one. */
export function wake(s: Suggestion, now: Date): Suggestion {
  if (s.state !== "snoozed" || !s.snoozedUntil || Date.parse(s.snoozedUntil) > now.getTime()) return s;
  return { ...s, state: "open", stateReason: null, snoozedUntil: null };
}

const FROM: Record<SuggestionAction["type"], readonly SuggestionState[]> = {
  snooze: ["open", "snoozed"],
  wont_adopt: ["open", "snoozed"],
  reopen: ["snoozed", "wont_adopt", "declined"],
  assign: ["open", "snoozed", "wont_adopt", "proposed", "pr_open", "declined"],
  unassign: ["open", "snoozed", "wont_adopt", "proposed", "pr_open", "declined"],
  propose: ["open"],
  discard_proposal: ["proposed"],
  open_pr: ["proposed"],
  pr_merged: ["pr_open"],
  pr_closed: ["pr_open"],
};

/** The actions a person or a flow may take on a suggestion in its state (after `wake`). */
export function allowedActions(s: Suggestion): SuggestionAction["type"][] {
  return (Object.keys(FROM) as SuggestionAction["type"][]).filter((a) => FROM[a].includes(s.state));
}

/**
 * Applies an action. Snoozed suggestions past their date are woken first. `declined` and `wont_adopt` leave only
 * by `reopen` (never resend a change a team turned down).
 */
export function transition(current: Suggestion, action: SuggestionAction, now: Date): TransitionResult {
  const s = wake(current, now);
  if (!FROM[action.type].includes(s.state)) {
    return { ok: false, error: `cannot ${action.type.replace("_", " ")} a suggestion that is ${s.state}` };
  }
  const at = now.toISOString();
  const to = (state: SuggestionState, extra: Partial<Suggestion> = {}): TransitionResult => ({
    ok: true,
    suggestion: { ...s, state, stateReason: null, snoozedUntil: null, ...extra, updatedAt: at },
  });
  switch (action.type) {
    case "snooze": {
      const until = Date.parse(action.until);
      if (Number.isNaN(until)) return { ok: false, error: "snooze needs a date" };
      if (until <= now.getTime()) return { ok: false, error: "snooze until a time in the future" };
      const reason = action.reason?.trim();
      if (reason && reason.length > REASON_MAX) return { ok: false, error: `reason over ${REASON_MAX} characters` };
      return to("snoozed", { snoozedUntil: new Date(until).toISOString(), stateReason: reason || null });
    }
    case "wont_adopt": {
      const reason = action.reason.trim();
      if (!reason) return { ok: false, error: "say why the team won't adopt it" };
      if (reason.length > REASON_MAX) return { ok: false, error: `reason over ${REASON_MAX} characters` };
      return to("wont_adopt", { stateReason: reason });
    }
    case "reopen": {
      const reason = action.reason?.trim();
      if (reason && reason.length > REASON_MAX) return { ok: false, error: `reason over ${REASON_MAX} characters` };
      return to("open", { stateReason: reason || null });
    }
    case "assign":
      if (!action.userId) return { ok: false, error: "assign needs a person" };
      return { ok: true, suggestion: { ...s, assigneeId: action.userId, updatedAt: at } };
    case "unassign":
      return { ok: true, suggestion: { ...s, assigneeId: null, updatedAt: at } };
    case "propose":
      return to("proposed");
    case "discard_proposal":
      return to("open");
    case "open_pr":
      return to("pr_open", action.assigneeId ? { assigneeId: action.assigneeId } : {});
    case "pr_merged":
      return to("done");
    case "pr_closed":
      return to("declined", { stateReason: "pr_closed" });
  }
}

/** One check's result in an assessment, with what the pack says about it. */
export interface TopicCheckResult {
  checkId: string;
  topicId: string;
  status: CheckStatus;
  /** The check's `suggestOnWarn`: a warning opens the opportunity too. */
  suggestOnWarn?: boolean;
}

export interface DeriveInput {
  repoId: string;
  assessmentId: string;
  /** Results of every check that has a topic, from every pack assessed. */
  results: TopicCheckResult[];
  /** Topics of the loaded packs: a stored suggestion for any other topic is retired. */
  topics: ReadonlySet<string>;
  /** The repo's stored suggestions. */
  existing: Suggestion[];
  now: Date;
  newId: () => string;
}

export interface SuggestionChange {
  suggestion: Suggestion;
  /** The state before; null for a new suggestion. */
  from: SuggestionState | null;
}

/**
 * assessment.md#suggestions: a topic with a failing check (or a warning with `suggestOnWarn`) has an
 * opportunity; upsert one suggestion per (repo, topic), keeping its state. When the topic's checks all pass (or
 * do not apply), an open or snoozed one is resolved. Unknown and error results change no state. A resolved or
 * done suggestion whose topic fails again opens again. A removed topic resolves with `topic_retired`.
 * Returns the suggestions to write (`from` differs from the state when the state changed).
 */
export function deriveSuggestions(input: DeriveInput): SuggestionChange[] {
  const at = input.now.toISOString();
  const byTopic = new Map<string, TopicCheckResult[]>();
  for (const r of input.results) byTopic.set(r.topicId, [...(byTopic.get(r.topicId) ?? []), r]);
  const existing = new Map(input.existing.map((s) => [s.topicId, wake(s, input.now)]));
  const stored = new Map(input.existing.map((s) => [s.topicId, s]));
  const out: SuggestionChange[] = [];
  const write = (s: Suggestion) => out.push({ suggestion: s, from: stored.get(s.topicId)?.state ?? null });

  for (const [topicId, results] of [...byTopic.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const failing = results
      .filter((r) => r.status === "fail" || (r.status === "warn" && r.suggestOnWarn))
      .map((r) => r.checkId)
      .sort();
    const settled = results.every(
      (r) => r.status === "pass" || r.status === "not_applicable" || (r.status === "warn" && !r.suggestOnWarn),
    );
    const s = existing.get(topicId);
    if (failing.length > 0) {
      if (!s) {
        write({
          id: input.newId(),
          repoId: input.repoId,
          topicId,
          checkIds: failing,
          state: "open",
          stateReason: null,
          snoozedUntil: null,
          assigneeId: null,
          firstSeenAssessmentId: input.assessmentId,
          lastSeenAssessmentId: input.assessmentId,
          createdAt: at,
          updatedAt: at,
        });
      } else if (CLOSED_STATES.includes(s.state)) {
        write({
          ...s,
          checkIds: failing,
          state: "open",
          stateReason: null,
          snoozedUntil: null,
          lastSeenAssessmentId: input.assessmentId,
          updatedAt: at,
        });
      } else {
        write({ ...s, checkIds: failing, lastSeenAssessmentId: input.assessmentId, updatedAt: at });
      }
    } else if (settled && s && (s.state === "open" || s.state === "snoozed")) {
      write({ ...s, state: "resolved", stateReason: "checks_pass", snoozedUntil: null, updatedAt: at });
    } else if (s && s !== stored.get(topicId)) {
      write({ ...s, updatedAt: at }); // woke from a snooze
    }
  }
  for (const [topicId, s] of existing) {
    if (input.topics.has(topicId) || CLOSED_STATES.includes(s.state)) continue;
    write({ ...s, state: "resolved", stateReason: "topic_retired", snoozedUntil: null, updatedAt: at });
  }
  return out;
}
