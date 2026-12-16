import { defaultAnalyzers, runAnalyzers } from "@footing/analyzers";
import type { DraftVerification, Fact, VerifiedCheck } from "@footing/domain";
import type { FileSource, TreeEntry } from "@footing/ports";
import {
  type CheckOutcome,
  evaluatePack,
  packCapturePatterns,
  packContentProbes,
  packPathPatterns,
  probeKey,
  type RulePack,
} from "@footing/rules";

// Verify a Draft before approval (docs/specs/improve-flow.md#verify): the deterministic checks of the pack run twice
// over the same file source, once at the base commit and once with the Draft's files laid over it, with the same
// analyzers and the same platform facts. So a difference is the Draft's, not a difference of collection. The judged
// checks need a judge run before and after with the same backend, model and rubric: they are `not_checked` here.

const PASSING = new Set(["pass", "not_applicable"]);
const JUDGED = "agent-judgment";

/** The base commit's files with the Draft's files over them (a new file joins the tree; folders come with it). */
export function overlayFileSource(base: FileSource, files: Array<{ path: string; after: string }>): FileSource {
  const text = new Map(files.map((f) => [f.path, new TextEncoder().encode(f.after)]));
  return {
    async tree() {
      const entries = await base.tree();
      const have = new Set(entries.map((e) => e.path));
      const added: TreeEntry[] = [];
      for (const [path, bytes] of text) {
        const parts = path.split("/");
        for (let i = 1; i < parts.length; i++) {
          const dir = parts.slice(0, i).join("/");
          if (!have.has(dir)) {
            have.add(dir);
            added.push({ path: dir, type: "tree", mode: "040000" });
          }
        }
        if (!have.has(path)) {
          have.add(path);
          added.push({ path, type: "blob", mode: "100644", size: bytes.length });
        }
      }
      return [...entries.map((e) => (text.has(e.path) ? { ...e, size: text.get(e.path)?.length } : e)), ...added];
    },
    read: async (path) => text.get(path) ?? base.read(path),
  };
}

/** The outcome of one check from its status before and after the Draft. */
export function outcomeOf(before: string, after: string, judged: boolean): VerifiedCheck["outcome"] {
  if (judged) return "not_checked";
  const was = PASSING.has(before);
  const now = PASSING.has(after);
  if (!was && now) return "improved";
  if (was && !now) return "regressed";
  if (!was && !now) return "unresolved";
  return "unchanged";
}

/**
 * Runs the pack's deterministic checks before and after the Draft. The result lists every check of the Draft's
 * topic and every other check that the Draft improved or regressed (a regression anywhere shows). `platformFacts` are
 * the snapshot's facts that no analyzer made (connector and git facts): they hold for both runs.
 */
export async function verifyDraft(input: {
  pack: RulePack;
  topicId: string;
  base: FileSource;
  files: Array<{ path: string; after: string }>;
  platformFacts: Fact[];
  now: Date;
}): Promise<DraftVerification> {
  const analyzers = defaultAnalyzers({
    patterns: packPathPatterns(input.pack),
    probes: packContentProbes(input.pack).map((p) => ({ ...p, key: probeKey(p) })),
    captures: [...new Set(packCapturePatterns(input.pack))],
  });
  const clock = { now: () => input.now };
  const evaluate = async (files: FileSource) => {
    const collected = await runAnalyzers({ files, analyzers, baseFacts: input.platformFacts, clock });
    const ev = evaluatePack(input.pack, collected.facts, { now: input.now });
    return { byId: new Map<string, CheckOutcome>(ev.results.map((r) => [r.checkId, r])), problems: collected.problems };
  };
  const before = await evaluate(input.base);
  const after = await evaluate(overlayFileSource(input.base, input.files));
  const checks: VerifiedCheck[] = [];
  for (const check of input.pack.checks) {
    const b = before.byId.get(check.id);
    const a = after.byId.get(check.id);
    if (!b || !a) continue;
    const outcome = outcomeOf(b.status, a.status, check.type === JUDGED);
    const ofTopic = check.topic === input.topicId;
    // Another practice's checks show only when the Draft moved them.
    if (!ofTopic && outcome !== "improved" && outcome !== "regressed") continue;
    if (ofTopic && b.status === "not_applicable" && a.status === "not_applicable") continue;
    checks.push({
      checkId: check.id,
      title: check.title ?? check.id,
      ofTopic,
      before: b.status,
      after: a.status,
      outcome,
      reason: a.reason.slice(0, 500),
    });
  }
  return {
    checkedAt: input.now.toISOString(),
    result: summary(checks),
    checks,
    problems: [...new Set([...before.problems, ...after.problems])].slice(0, 10),
  };
}

/** One word for the whole Draft: a regression wins, then "resolved" when every checked check of the topic passes. */
export function summary(checks: VerifiedCheck[]): DraftVerification["result"] {
  if (checks.some((c) => c.outcome === "regressed")) return "regressed";
  const topic = checks.filter((c) => c.ofTopic && c.outcome !== "not_checked");
  if (topic.length === 0) return "not_checked";
  if (topic.every((c) => PASSING.has(c.after))) return "resolved";
  if (topic.some((c) => c.outcome === "improved")) return "partly_resolved";
  return "unresolved";
}
