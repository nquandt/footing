export * from "./catalog.ts";
export * from "./codeowners.ts";
export * from "./collect.ts";
export * from "./files.ts";
export * from "./glob.ts";
export * from "./tech-detect.ts";

import type { Analyzer } from "@footing/ports";
import { codeownersAnalyzer } from "./codeowners.ts";
import { filesAnalyzer } from "./files.ts";
import { techDetectAnalyzer } from "./tech-detect.ts";

/** The Phase 0.5 analyzer set. `patterns` = every `paths` pattern used by the active rule pack(s). */
export function defaultAnalyzers(opts: {
  patterns: string[];
  probes?: import("./files.ts").ContentProbeInput[];
  captures?: string[];
}): Analyzer[] {
  return [filesAnalyzer(opts), techDetectAnalyzer, codeownersAnalyzer];
}
