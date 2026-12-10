import { AgentRunError } from "@footing/agent-run-contract";
import { type ManagedIdentityContext, managedIdentityTokens } from "@footing/managed-identity";
import type { AgentRunAuth } from "./client.ts";

// An app-only Entra token of the server's managed identity (`footing-id`) for the run host's audience: Agent Plane's
// app, app role `AgentPlane.Invoke` (build plan A3). The shared `@footing/managed-identity` source caches it.

const NO_MI_HINT = "Outside Azure, point agent.client at a local host with auth { type: api-key } or none.";

export function managedIdentityAuth(
  ctx: ManagedIdentityContext,
  opts: { audience: string; clientId: string | null },
): AgentRunAuth {
  const tokens = managedIdentityTokens(ctx, { resource: opts.audience, clientId: opts.clientId, hint: NO_MI_HINT });
  return {
    type: "bearer",
    async token() {
      try {
        return (await tokens.get()).token;
      } catch (err) {
        throw new AgentRunError("unauthorized", `no token for the run host: ${(err as Error).message}`, 0);
      }
    },
  };
}
