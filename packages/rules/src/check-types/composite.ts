import { z } from "zod";
import type { CheckType, Outcome } from "./types.ts";

const Inline = z.object({ type: z.string(), with: z.record(z.string(), z.unknown()).default({}) });
const With = z.object({ checks: z.array(Inline).min(1) });
type W = z.infer<typeof With>;

const RANK: Record<string, number> = { pass: 0, not_applicable: 0, warn: 1, fail: 2, unknown: 3, error: 4 };

function combine(kind: "all" | "any", children: Outcome[]): Outcome {
  const evidence = { children: children.map((c) => ({ status: c.status, reason: c.reason, evidence: c.evidence })) };
  if (kind === "all") {
    const worst = children.reduce((a, b) => ((RANK[b.status] ?? 4) > (RANK[a.status] ?? 4) ? b : a));
    return { status: worst.status, reason: worst.status === "pass" ? "all_passed" : `child_${worst.status}`, evidence };
  }
  if (children.some((c) => c.status === "pass")) return { status: "pass", reason: "one_passed", evidence };
  if (children.some((c) => c.status === "warn")) return { status: "warn", reason: "one_warned", evidence };
  if (children.some((c) => c.status === "unknown" || c.status === "error"))
    return { status: "unknown", reason: "undetermined", evidence };
  return { status: "fail", reason: "none_passed", evidence };
}

function compositeType(kind: "all" | "any"): CheckType<W> {
  return {
    type: kind,
    withSchema: With,
    // Children declare their own facts; the engine asks the registry for them.
    requiredFacts: () => [],
    evaluate: (w, ctx) =>
      combine(
        kind,
        w.checks.map((c) => ctx.evaluateInline(c.type, c.with)),
      ),
  };
}

export const allCheck = compositeType("all");
export const anyCheck = compositeType("any");
