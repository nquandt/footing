import { z } from "zod";
import type { CheckType } from "./types.ts";

const With = z.object({ fact: z.string(), maxAgeDays: z.coerce.number().positive() });
const DAY_MS = 24 * 60 * 60 * 1000;

export const factAgeCheck: CheckType<z.infer<typeof With>> = {
  type: "fact-age",
  withSchema: With,
  requiredFacts: (w) => [w.fact],
  evaluate(w, { facts, now }) {
    const raw = facts.get(w.fact)?.value;
    const at = typeof raw === "string" ? new Date(raw) : null;
    if (!at || Number.isNaN(at.getTime())) {
      return { status: "unknown", reason: "invalid_datetime", evidence: { fact: w.fact, value: raw } };
    }
    const ageDays = Math.floor((now.getTime() - at.getTime()) / DAY_MS);
    const ok = ageDays <= w.maxAgeDays;
    return {
      status: ok ? "pass" : "fail",
      reason: ok ? "within_max_age" : "older_than_max_age",
      evidence: { fact: w.fact, at: raw, ageDays, maxAgeDays: w.maxAgeDays },
    };
  },
};
