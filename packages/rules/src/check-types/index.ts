import { agentJudgmentCheck } from "./agent-judgment.ts";
import { allCheck, anyCheck } from "./composite.ts";
import { factCheck } from "./fact.ts";
import { factAgeCheck } from "./fact-age.ts";
import { fileContentCheck } from "./file-content.ts";
import { fileExistsCheck } from "./file-exists.ts";
import type { CheckType } from "./types.ts";

export {
  type AgentJudgmentWith,
  bareHash,
  type CapturedFile,
  judgedFiles,
} from "./agent-judgment.ts";
export { applyOp } from "./fact.ts";
export { type ProbeResult, probeKey } from "./file-content.ts";
export type { CheckType, ContentProbe, EvalContext, Outcome, RecordedJudgment } from "./types.ts";

// Engine v0.3 registry: v0.2 plus `agent-judgment` (Phase 2, the judge).
export const checkTypes: Record<string, CheckType<unknown>> = Object.fromEntries(
  [fileExistsCheck, fileContentCheck, factCheck, factAgeCheck, allCheck, anyCheck, agentJudgmentCheck].map((t) => [
    t.type,
    t as CheckType<unknown>,
  ]),
);
