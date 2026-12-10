import type { Clock, HttpClient, Logger, SecretStore } from "@footing/ports";

// Entra access tokens from the managed identity endpoint of Azure Container Apps (and App Service):
// `GET $IDENTITY_ENDPOINT?api-version=2019-08-01&resource=<audience>[&client_id=<id>]` with `X-IDENTITY-HEADER`.
// No SDK: the same request the GitHub connector makes for Key Vault and the Azure DevOps connector for Azure DevOps.
// A package of its own so adapters (agent-run-http) and connectors can share it: they may not import each other
// (.dependency-cruiser.cjs). It imports only ports.

/** The identity endpoint's API version on Container Apps and App Service. */
export const IDENTITY_API_VERSION = "2019-08-01";
/** A cached token is renewed when it ends in less than this. */
export const RENEW_AHEAD_MS = 5 * 60 * 1000;

export interface IdentityToken {
  token: string;
  /** Milliseconds since 1970. */
  expiresAt: number;
}

export type ManagedIdentityErrorCode = "no_endpoint" | "unreachable" | "refused";

/** The message has the status and Entra's error code at most: never a token or a response body. */
export class ManagedIdentityError extends Error {
  constructor(
    readonly code: ManagedIdentityErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "ManagedIdentityError";
  }
}

export interface ManagedIdentityContext {
  /** Reads `env:IDENTITY_ENDPOINT` and `env:IDENTITY_HEADER`. */
  secrets: SecretStore;
  http: HttpClient;
  clock: Clock;
  log: Logger;
}

export interface ManagedIdentityTokenSource {
  /** A token with more than 5 minutes left: the cached one, else a new one. */
  get(): Promise<IdentityToken>;
  /** Drop a token the resource refused, so the next call asks for a new one. */
  forget(token: string): Promise<void>;
}

// Tokens per endpoint, resource and client id, shared in the process; a pending request is shared too, so parallel
// callers ask once.
const cache = new Map<string, Promise<IdentityToken>>();

/** Tests only: forget the cached tokens. */
export function clearManagedIdentityTokenCache(): void {
  cache.clear();
}

/**
 * Tokens for `resource` (an audience: Azure DevOps' app id, Agent Plane's app ID URI) from the managed identity.
 * `clientId` picks a user-assigned identity; null asks for the system-assigned one. `hint` ends the error a process
 * without the endpoint gets (what to use outside Azure).
 */
export function managedIdentityTokens(
  ctx: ManagedIdentityContext,
  opts: { resource: string; clientId: string | null; hint?: string },
): ManagedIdentityTokenSource {
  const { resource, clientId } = opts;
  async function endpoint(): Promise<{ url: string; header: string }> {
    const url = await ctx.secrets.get("env:IDENTITY_ENDPOINT");
    const header = await ctx.secrets.get("env:IDENTITY_HEADER");
    if (!url || !header) {
      throw new ManagedIdentityError(
        "no_endpoint",
        "a managed identity needs the identity endpoint of Azure Container Apps (IDENTITY_ENDPOINT and " +
          `IDENTITY_HEADER), and this process has none.${opts.hint ? ` ${opts.hint}` : ""}`,
      );
    }
    return { url, header };
  }
  const keyOf = (url: string) => `${url}|${resource}|${clientId ?? ""}`;

  return {
    async get() {
      const { url, header } = await endpoint();
      const key = keyOf(url);
      const before = cache.get(key)?.catch(() => null) ?? Promise.resolve(null);
      const next = before.then((held) =>
        held && held.expiresAt - ctx.clock.now().getTime() > RENEW_AHEAD_MS
          ? held
          : requestToken(ctx, url, header, resource, clientId),
      );
      cache.set(key, next);
      next.catch(() => {
        if (cache.get(key) === next) cache.delete(key);
      });
      return next;
    },
    async forget(token) {
      const url = await ctx.secrets.get("env:IDENTITY_ENDPOINT");
      if (!url) return;
      const key = keyOf(url);
      const entry = cache.get(key);
      const held = await entry?.catch(() => null);
      if (held?.token === token && cache.get(key) === entry) cache.delete(key);
    },
  };
}

async function requestToken(
  ctx: ManagedIdentityContext,
  endpoint: string,
  header: string,
  resource: string,
  clientId: string | null,
): Promise<IdentityToken> {
  const query = new URLSearchParams({ "api-version": IDENTITY_API_VERSION, resource });
  if (clientId) query.set("client_id", clientId);
  const who = clientId ? `the managed identity ${clientId}` : "the system-assigned managed identity";
  let res: Response;
  try {
    res = await ctx.http.fetch(`${endpoint}?${query}`, { headers: { "X-IDENTITY-HEADER": header } });
  } catch (err) {
    throw new ManagedIdentityError(
      "unreachable",
      `no answer from the managed identity endpoint: ${(err as Error).message}`,
    );
  }
  const body = (await res.json().catch(() => ({}))) as {
    access_token?: unknown;
    expires_on?: unknown;
    expires_in?: unknown;
    error?: unknown;
  };
  if (!res.ok || typeof body.access_token !== "string" || !body.access_token) {
    // Only the status and Entra's error code: never the body, which could hold a token.
    const code = typeof body.error === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(body.error) ? ` ${body.error}` : "";
    throw new ManagedIdentityError(
      "refused",
      `the managed identity endpoint refused a token of ${who} for ${resource}: HTTP ${res.status}${code}`,
      res.status === 200 ? 502 : res.status,
    );
  }
  const now = ctx.clock.now().getTime();
  const expiresOn = Number(body.expires_on);
  const expiresIn = Number(body.expires_in);
  const expiresAt =
    Number.isFinite(expiresOn) && expiresOn > 0
      ? expiresOn * 1000
      : Number.isFinite(expiresIn) && expiresIn > 0
        ? now + expiresIn * 1000
        : Number.NaN;
  if (Number.isNaN(expiresAt)) {
    throw new ManagedIdentityError(
      "refused",
      `the managed identity endpoint gave a token of ${who} with no expiry`,
      502,
    );
  }
  ctx.log.debug("managed identity token", { resource, clientId, expiresAt: new Date(expiresAt).toISOString() });
  return { token: body.access_token, expiresAt };
}
