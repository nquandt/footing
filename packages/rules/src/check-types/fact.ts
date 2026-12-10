import type { z } from "zod";
import { type FactOp, FactPredicate } from "../schema.ts";
import type { CheckType } from "./types.ts";

function isEmpty(v: unknown): boolean {
  if (v === null || v === undefined || v === "") return true;
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === "object") return Object.keys(v as object).length === 0;
  return false;
}

export function applyOp(op: FactOp, actual: unknown, expected: unknown): boolean {
  switch (op) {
    case "equals":
      return JSON.stringify(actual) === JSON.stringify(expected);
    case "notEquals":
      return JSON.stringify(actual) !== JSON.stringify(expected);
    case "in":
      return Array.isArray(expected) && expected.some((e) => JSON.stringify(e) === JSON.stringify(actual));
    case "nonEmpty":
      return !isEmpty(actual);
    case "empty":
      return isEmpty(actual);
    case "gte":
      return typeof actual === "number" && typeof expected === "number" && actual >= expected;
    case "lte":
      return typeof actual === "number" && typeof expected === "number" && actual <= expected;
    case "contains":
      if (Array.isArray(actual)) return actual.some((a) => JSON.stringify(a) === JSON.stringify(expected));
      return typeof actual === "string" && typeof expected === "string" && actual.includes(expected);
  }
}

const With = FactPredicate.superRefine((w, ctx) => {
  const needsValue = !["nonEmpty", "empty"].includes(w.op);
  if (needsValue && w.value === undefined) ctx.addIssue({ code: "custom", message: `op ${w.op} needs a value` });
});

export const factCheck: CheckType<z.infer<typeof With>> = {
  type: "fact",
  withSchema: With,
  requiredFacts: (w) => [w.fact],
  evaluate(w, { facts }) {
    const value = facts.get(w.fact)?.value;
    const ok = applyOp(w.op, value, w.value);
    return {
      status: ok ? "pass" : "fail",
      reason: ok ? "condition_met" : "condition_not_met",
      evidence: { fact: w.fact, value },
    };
  },
};
