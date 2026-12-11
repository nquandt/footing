import type { AgentClientConfig } from "@footing/config";
import rootPackage from "../../../package.json" with { type: "json" };

// GET /v1/version and the platform dashboard's status (nquandt/platform ADR 0009): the same shape as the platform's
// other products, `{ version, api, requires }`.

/** The version of Footing's HTTP API (`/api/v1`); a breaking change increments it. */
export const API_VERSION = 1;

/** What Footing needs from Agent Plane when the judge runs there (`agent.client.kind: http`). */
export const AGENT_PLANE_REQUIREMENT = { version: ">=0.8.0", api: 1 } as const;

export interface VersionInfo {
  version: string;
  api: number;
  requires: Record<string, { version: string; api?: number }>;
}

/**
 * The version of this deployment: FOOTING_VERSION (the deploy sets the image tag, `v0.4.0`) without the "v", as the
 * other products give it, so the dashboard compares it with the registered version; else the version in package.json.
 */
export function footingVersion(env: Record<string, string | undefined> = process.env): string {
  return (env.FOOTING_VERSION || rootPackage.version).replace(/^v(?=\d)/, "");
}

/** `requires` names Agent Plane only when Footing calls it (an `http` agent client). */
export function versionInfo(version: string, agentClient: Pick<AgentClientConfig, "kind">): VersionInfo {
  return {
    version,
    api: API_VERSION,
    requires: agentClient.kind === "http" ? { agentplane: { ...AGENT_PLANE_REQUIREMENT } } : {},
  };
}
