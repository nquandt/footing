import { z } from "zod";
import type { CheckType, ContentProbe } from "./types.ts";

// Reads `files.content_probes` (filled by the `files` analyzer from the pack's probes), never files
// directly. A probe is a set of path patterns and a line regex; the analyzer records which files it read
// and the matching lines.
const With = z.object({
  paths: z.array(z.string()).min(1),
  regex: z.string().min(1),
  ignoreCase: z.boolean().default(false),
  /** match: pass when a line matches. no-match: pass when no line matches (also when no file exists). */
  expect: z.enum(["match", "no-match"]).default("match"),
});
type W = z.infer<typeof With>;

export interface ProbeResult {
  files: string[];
  matches: Array<{ path: string; line: number; text: string }>;
}

export function probeOf(w: Pick<W, "paths" | "regex" | "ignoreCase">): ContentProbe {
  return { paths: [...w.paths].sort(), regex: w.regex, flags: w.ignoreCase ? "i" : "" };
}

/** The key a probe's result is stored under in `files.content_probes`. */
export function probeKey(p: ContentProbe): string {
  return `${p.flags ? `(?${p.flags})` : ""}${p.regex} @ ${p.paths.join(", ")}`;
}

export const fileContentCheck: CheckType<W> = {
  type: "file-content",
  withSchema: With,
  requiredFacts: () => ["files.content_probes"],
  contentProbes: (w) => [probeOf(w)],
  evaluate(w, { facts }) {
    const all = (facts.get("files.content_probes")?.value ?? {}) as Record<string, ProbeResult>;
    const key = probeKey(probeOf(w));
    const r = all[key];
    if (!r) return { status: "unknown", reason: "probe_not_collected", evidence: { probe: key } };
    const evidence = { files: r.files, matches: r.matches, match: r.matches[0]?.text ?? null };
    if (w.expect === "match") {
      if (r.matches.length > 0) return { status: "pass", reason: "matched", evidence };
      return { status: "fail", reason: r.files.length ? "no_match" : "no_files", evidence };
    }
    return r.matches.length === 0
      ? { status: "pass", reason: "absent", evidence }
      : { status: "fail", reason: "matched", evidence };
  },
};
