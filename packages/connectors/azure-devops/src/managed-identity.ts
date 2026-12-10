import {
  clearManagedIdentityTokenCache as clearShared,
  type IdentityToken,
  ManagedIdentityError,
  managedIdentityTokens as sharedTokens,
} from "@footing/managed-identity";
import type { ConnectorContext } from "@footing/ports";
import { ConnectorError } from "@footing/ports";

// Managed-identity auth for the Azure DevOps connector (docs/deploy.md#azure-devops-with-a-managed-identity): an Entra
// access token for Azure DevOps from the Container Apps identity endpoint, so a deployed Footing reads Azure DevOps
// with no PAT. The request, the cache (per endpoint, resource and client id; renewed 5 minutes before the end; one
// request for parallel callers) and the error rules live in the shared `@footing/managed-identity`, which the Agent
// Run API's HTTP adapter (agent-run-http) uses too. This module keeps the connector's names and turns errors into ConnectorErrors.

export { IDENTITY_API_VERSION, type IdentityToken, RENEW_AHEAD_MS } from "@footing/managed-identity";

/** The Entra resource (application id) of Azure DevOps. */
export const AZURE_DEVOPS_RESOURCE = "499b84ac-1321-427f-aa17-267ca6975798";

export const NO_IDENTITY_ENDPOINT =
  'Azure DevOps auth "managed-identity" needs the managed identity endpoint of Azure Container Apps ' +
  "(IDENTITY_ENDPOINT and IDENTITY_HEADER), and this process has none. Outside Azure, use auth " +
  '"bearer" (AZURE_DEVOPS_TOKEN, e.g. from `az account get-access-token --resource ' +
  `${AZURE_DEVOPS_RESOURCE} --query accessToken -o tsv\`) or "pat" (AZURE_DEVOPS_PAT).`;

/** Tests only: forget the cached tokens. */
export function clearManagedIdentityTokenCache(): void {
  clearShared();
}

export interface ManagedIdentityTokenSource {
  /** A token with more than 5 minutes left: the cached one, else a new one. */
  get(): Promise<IdentityToken>;
  /** Drop a token Azure DevOps refused, so the next call asks for a new one. */
  forget(token: string): Promise<void>;
}

/**
 * Tokens for Azure DevOps from the managed identity. `clientId` picks a user-assigned identity; null asks for the
 * system-assigned one. The token never goes into a message or a log.
 */
export function managedIdentityTokens(ctx: ConnectorContext, clientId: string | null): ManagedIdentityTokenSource {
  const source = sharedTokens(ctx, { resource: AZURE_DEVOPS_RESOURCE, clientId });
  return {
    async get() {
      try {
        return await source.get();
      } catch (err) {
        if (!(err instanceof ManagedIdentityError)) throw err;
        if (err.code === "no_endpoint") throw new ConnectorError(NO_IDENTITY_ENDPOINT);
        throw new ConnectorError(err.message.replace(AZURE_DEVOPS_RESOURCE, "Azure DevOps"), err.status);
      }
    },
    forget: (token) => source.forget(token),
  };
}
