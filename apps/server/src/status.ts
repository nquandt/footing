import {
  type Check,
  type ResponderOptions,
  type StatusResponder,
  startStatusResponder,
} from "./vendor/platform-status.ts";
import type { VersionInfo } from "./version.ts";

// Footing on the platform dashboard (nquandt/platform ADR 0009). Optional: the responder is off unless
// PLATFORM_STATUS_KEY and PLATFORM_DASHBOARD_IDS are set and the optional package `@number0/iroh` loads; it never
// throws, and the server does not wait for it. The checks report what Footing already knows; they call no other
// product, so a dashboard that looks does not wake Agent Plane.

export interface StatusInput {
  info: VersionInfo;
  /** The rule packs loaded at startup. */
  packs: () => number;
  /** Where the judge runs: `http` (Agent Plane) or `none` (judged checks read `unknown`). */
  agentClient: "http" | "none";
  /** The discover + assess schedule runs in the server. */
  schedule: boolean;
  env?: Record<string, string | undefined>;
  log?: (line: string) => void;
  loadIroh?: ResponderOptions["loadIroh"];
}

export function statusChecks(input: StatusInput): Check[] {
  const packs = input.packs();
  return [
    { name: "rulepacks", state: packs > 0 ? "ok" : "warn", detail: `${packs} loaded` },
    input.agentClient === "http"
      ? { name: "dependency:agentplane", state: "ok", detail: "the judge runs on Agent Plane" }
      : { name: "judge", state: "warn", detail: "no agent client: judged checks read unknown" },
    { name: "schedule", state: "ok", detail: input.schedule ? "discover + assess on a schedule" : "off" },
  ];
}

export function startPlatformStatus(input: StatusInput): StatusResponder {
  return startStatusResponder({
    product: "footing",
    version: input.info.version,
    api: input.info.api,
    requires: input.info.requires,
    checks: () => statusChecks(input),
    ...(input.env ? { env: input.env } : {}),
    log: input.log ?? ((line) => console.error(`footing: ${line}`)),
    ...(input.loadIroh ? { loadIroh: input.loadIroh } : {}),
  });
}
