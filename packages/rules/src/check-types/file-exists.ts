import { z } from "zod";
import type { CheckType } from "./types.ts";

// Reads `files.present` (filled by the `files` analyzer from the pack's patterns), never files directly.
const With = z.object({
  paths: z.array(z.string()).min(1),
  rootRequired: z.boolean().default(false),
});

export const fileExistsCheck: CheckType<z.infer<typeof With>> = {
  type: "file-exists",
  withSchema: With,
  requiredFacts: () => ["files.present"],
  pathPatterns: (w) => w.paths,
  evaluate(w, { facts }) {
    const present = (facts.get("files.present")?.value ?? {}) as Record<string, string[]>;
    const missing = w.paths.filter((p) => !(p in present));
    if (missing.length > 0) {
      return { status: "unknown", reason: "pattern_not_collected", evidence: { patterns: missing } };
    }
    const all = [...new Set(w.paths.flatMap((p) => present[p] ?? []))];
    const root = all.filter((p) => !p.includes("/"));
    const matches = [...root, ...all.filter((p) => p.includes("/"))];
    const ok = w.rootRequired ? root.length > 0 : matches.length > 0;
    return { status: ok ? "pass" : "fail", reason: ok ? "found" : "not_found", evidence: { matches } };
  },
};
