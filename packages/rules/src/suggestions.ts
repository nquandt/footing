import {
  type CheckResult,
  deriveSuggestions,
  newId,
  type Suggestion,
  type SuggestionChange,
  type TopicCheckResult,
} from "@footing/domain";
import type { UnitOfWork } from "@footing/ports";
import type { RulePack } from "./schema.ts";

// assessment.md#suggestions, step 5 of an assessment: after the canonical assessments are written, derive the
// repo's suggestions from the results of the checks that have a topic. The packs say which check has which
// topic and which warnings count.

/** The topic of every check in the packs, and whether a warning counts. */
export function topicResults(packs: RulePack[], results: CheckResult[]): TopicCheckResult[] {
  const defs = new Map(packs.flatMap((p) => p.checks.map((c) => [c.id, c] as const)));
  const out: TopicCheckResult[] = [];
  for (const r of results) {
    const d = defs.get(r.checkId);
    if (d?.topic) out.push({ checkId: r.checkId, topicId: d.topic, status: r.status, suggestOnWarn: d.suggestOnWarn });
  }
  return out;
}

/** Topic ids of the loaded packs. */
export function packTopics(packs: RulePack[]): Set<string> {
  return new Set(packs.flatMap((p) => Object.keys(p.topics)));
}

/**
 * Upserts the repo's suggestions after an assessment, in the caller's unit of work. Each state change is an audit
 * event by `footing` (`suggestion.state`). Returns what changed.
 */
export async function recordSuggestions(
  u: UnitOfWork,
  input: { repoId: string; assessmentId: string; packs: RulePack[]; results: CheckResult[]; now: Date },
): Promise<SuggestionChange[]> {
  const existing = await u.suggestions.list({ repoId: input.repoId });
  const changes = deriveSuggestions({
    repoId: input.repoId,
    assessmentId: input.assessmentId,
    results: topicResults(input.packs, input.results),
    topics: packTopics(input.packs),
    existing,
    now: input.now,
    newId: () => newId("sug", input.now.getTime()),
  });
  for (const c of changes) {
    await u.suggestions.put(c.suggestion);
    if (c.from !== c.suggestion.state) await u.audit.record(stateEvent(c.suggestion, c.from, input.now));
  }
  return changes;
}

function stateEvent(s: Suggestion, from: Suggestion["state"] | null, now: Date) {
  return {
    id: newId("audit", now.getTime()),
    actor: "footing",
    action: "suggestion.state",
    target: s.id,
    data: {
      repoId: s.repoId,
      topicId: s.topicId,
      from,
      to: s.state,
      reason: s.stateReason,
      assessmentId: s.lastSeenAssessmentId,
    },
    at: now.toISOString(),
  };
}
