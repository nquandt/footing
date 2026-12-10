import {
  CONFORMANCE_AGENT,
  CONFORMANCE_INPUT_SCHEMA,
  CONFORMANCE_OUTPUT_SCHEMA,
  CONFORMANCE_PERSONA,
  SCENARIOS,
} from "@footing/agent-run-contract/conformance";
import type { FakeAgent, FakeScript } from "./client.ts";

/** The conformance suite's agent, as a host registers it (`conformance/registry` of the contract package). */
export const conformanceAgent: FakeAgent = {
  id: CONFORMANCE_AGENT,
  displayName: "Agent Run API conformance",
  description: "Adds numbers.",
  personas: [
    {
      id: CONFORMANCE_PERSONA,
      description: "Adds the input's numbers.",
      inputSchema: CONFORMANCE_INPUT_SCHEMA,
      outputSchema: CONFORMANCE_OUTPUT_SCHEMA,
      limits: { timeoutSeconds: 600, maxTurns: 10, hints: 3 },
    },
  ],
};

/**
 * A script that answers the conformance suite's scenarios as a well-behaved host with a real agent would: a short
 * queue, the sum set first, the explanation later (so an early read sees a partial output), and a long run for the
 * cancel scenario.
 */
export const conformanceScript: FakeScript = (req) => {
  const numbers = ((req.input as { numbers?: number[] } | undefined)?.numbers ?? []) as number[];
  const sum = numbers.reduce((a, b) => a + b, 0);
  const sets = [
    { atMs: 5000, field: "sum", value: sum },
    { atMs: 15_000, field: "explanation", value: "Added the input's numbers." },
  ];
  switch (req.metadata?.scenario) {
    case SCENARIOS.cancel:
      return { queuedMs: 1000, runMs: 10 * 60_000 - 5000, sets };
    default:
      return {
        queuedMs: 1000,
        runMs: 20_000,
        sets,
        usage: { inputTokens: 120, outputTokens: 20, provider: "fake", model: "fake-1" },
      };
  }
};
