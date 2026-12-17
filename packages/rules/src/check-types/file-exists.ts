import { z } from "zod";
import type { CheckType } from "./types.ts";

// Reads `files.present` (filled by the `files` analyzer from the pack's patterns), never files directly, and
// `files.sizes` when the check sets `minBytes`.
const With = z
  .object({
    paths: z.array(z.string()).min(1),
    rootRequired: z.boolean().default(false),
    /** present: pass when a file matches. absent: pass when none matches (for example a committed personal file). */
    expect: z.enum(["present", "absent"]).default("present"),
    /**
     * A matching file smaller than this counts as missing (a stub). Only with `expect: present`. Evidence lists the
     * files that were too small (`small`).
     */
    minBytes: z.number().int().positive().optional(),
  })
  .strict()
  .refine((w) => w.expect === "present" || w.minBytes === undefined, {
    message: "minBytes applies only with expect: present",
  });
type W = z.infer<typeof With>;

export const fileExistsCheck: CheckType<W> = {
  type: "file-exists",
  withSchema: With,
  requiredFacts: (w) => (w.minBytes === undefined ? ["files.present"] : ["files.present", "files.sizes"]),
  pathPatterns: (w) => w.paths,
  evaluate(w, { facts }) {
    const present = (facts.get("files.present")?.value ?? {}) as Record<string, string[]>;
    const missing = w.paths.filter((p) => !(p in present));
    if (missing.length > 0) {
      return { status: "unknown", reason: "pattern_not_collected", evidence: { patterns: missing } };
    }
    const all = [...new Set(w.paths.flatMap((p) => present[p] ?? []))];
    let small: string[] = [];
    let found = all;
    if (w.minBytes !== undefined) {
      // null: over the clone's blob limit, so large enough.
      const sizes = (facts.get("files.sizes")?.value ?? {}) as Record<string, number | null>;
      const unsized = all.filter((p) => !(p in sizes));
      if (unsized.length > 0) {
        return { status: "unknown", reason: "size_not_collected", evidence: { files: unsized } };
      }
      const min = w.minBytes;
      const big = (p: string) => sizes[p] === null || (sizes[p] ?? 0) >= min;
      small = all.filter((p) => !big(p));
      found = all.filter(big);
    }
    const root = found.filter((p) => !p.includes("/"));
    const matches = [...root, ...found.filter((p) => p.includes("/"))];
    const hit = w.rootRequired ? root.length > 0 : matches.length > 0;
    if (w.expect === "absent") {
      return hit
        ? { status: "fail", reason: "found", evidence: { matches } }
        : { status: "pass", reason: "absent", evidence: { matches } };
    }
    if (hit) return { status: "pass", reason: "found", evidence: { matches, small } };
    return { status: "fail", reason: small.length > 0 ? "too_small" : "not_found", evidence: { matches, small } };
  },
};
