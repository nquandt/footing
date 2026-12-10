import { azureDevOpsConnector } from "@footing/connector-azure-devops";
import { githubConnector } from "@footing/connector-github";
import { localConnector } from "@footing/connector-local";
import type { ConnectorModule } from "@footing/ports";

// Static registration at the composition root (ADR-0004): no runtime plugin loading.
export const connectorModules: Record<string, ConnectorModule<unknown>> = Object.fromEntries(
  [githubConnector, azureDevOpsConnector, localConnector].map((m) => [m.kind, m as ConnectorModule<unknown>]),
);
