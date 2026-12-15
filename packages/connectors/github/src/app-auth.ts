import { createHash, createPrivateKey, sign as signWithKey } from "node:crypto";
import type { ConnectorContext } from "@footing/ports";
import { ConnectorError } from "@footing/ports";

// GitHub App authentication for the connector (docs/specs/connectors.md#github-connector-packagesconnectorsgithub,
// ADR-0013's "Footing Reader"). The connector reads as an installation of the App, never as a person.
//
// The App's private key either stays in Azure Key Vault as a non-exportable RSA key (`keyvault:<key id>`; Key Vault
// signs the JWT's digest, so the key never exists in Footing), or is a PEM behind a secret ref (local dev, tests).
// Same approach as Sand's control plane (repos/sand/src/control/github-app.ts).

/** Signs data with RS256 (RSASSA-PKCS1-v1_5 with SHA-256). */
export interface AppSigner {
  sign(data: Uint8Array): Promise<Uint8Array>;
}

export interface InstallationToken {
  token: string;
  /** Milliseconds since 1970. */
  expiresAt: number;
  installationId: string;
}

/** The App JWT lives this long; GitHub accepts at most 10 minutes. */
export const JWT_SECONDS = 9 * 60;
/** `iat` is this far in the past, for clock skew between us and GitHub. */
export const JWT_SKEW_SECONDS = 60;
/** A cached installation token is renewed when it ends in less than this. */
export const RENEW_AHEAD_MS = 5 * 60 * 1000;

const APP_ID = /^(?:[0-9]{1,20}|Iv[0-9A-Za-z._-]{1,60})$/;
const GITHUB_API_VERSION = "2022-11-28";

const base64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

/** The App JWT (RS256): `iss` is the App ID (or client ID), `iat` 60 s back, `exp` 9 min ahead. */
export async function appJwt(appId: string, signer: AppSigner, now: Date): Promise<string> {
  if (!APP_ID.test(appId)) throw new ConnectorError("the GitHub App ID must be the App's number or its client ID");
  const seconds = Math.floor(now.getTime() / 1000);
  const encode = (value: object) => base64url(new TextEncoder().encode(JSON.stringify(value)));
  const input = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
    iat: seconds - JWT_SKEW_SECONDS,
    exp: seconds + JWT_SECONDS,
    iss: appId,
  })}`;
  const signature = await signer.sign(new TextEncoder().encode(input));
  return `${input}.${base64url(signature)}`;
}

/** A signer over a PEM private key (PKCS#1, as GitHub hands it out, or PKCS#8). Local dev and tests. */
export function pemSigner(pem: string): AppSigner {
  let key: ReturnType<typeof createPrivateKey>;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new ConnectorError("the GitHub App private key is not a PEM private key");
  }
  return { sign: async (data) => new Uint8Array(signWithKey("sha256", data, key)) };
}

/** `https://<vault>.vault.azure.net/keys/<name>[/<version>]`, normalized (no trailing slash). */
export function parseKeyVaultKeyId(text: string): string {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new ConnectorError("the Key Vault key id is not a URL");
  }
  const path = url.pathname.replace(/\/+$/, "");
  if (
    url.protocol !== "https:" ||
    url.search ||
    url.hash ||
    url.username ||
    url.password ||
    !/^\/keys\/[A-Za-z0-9-]{1,127}(\/[0-9a-f]{32})?$/.test(path)
  ) {
    throw new ConnectorError('the Key Vault key id must be "https://<vault>.vault.azure.net/keys/<name>[/<version>]"');
  }
  return `${url.origin}${path}`;
}

const VAULT_RESOURCE = "https://vault.azure.net";

/** Key Vault access tokens of the managed identity, per endpoint and client id, shared in the process. */
const identityTokens = new Map<string, { token: string; expiresAt: number }>();

/**
 * An access token for Key Vault from the managed identity: the Container Apps / App Service identity endpoint
 * (`IDENTITY_ENDPOINT` + `IDENTITY_HEADER`), else the VM metadata endpoint (IMDS). `clientId` picks the
 * user-assigned identity (`footing-id`). Cached until 5 minutes before it ends.
 */
export function managedIdentityToken(ctx: ConnectorContext, clientId: string | null): () => Promise<string> {
  return async () => {
    const now = ctx.clock.now().getTime();
    const endpoint = await ctx.secrets.get("env:IDENTITY_ENDPOINT");
    const header = await ctx.secrets.get("env:IDENTITY_HEADER");
    const key = `${endpoint ?? "imds"}|${clientId ?? ""}`;
    const held = identityTokens.get(key);
    if (held && held.expiresAt - now > RENEW_AHEAD_MS) return held.token;
    const query = new URLSearchParams({ resource: VAULT_RESOURCE });
    if (clientId) query.set("client_id", clientId);
    let res: Response;
    try {
      if (endpoint && header) {
        query.set("api-version", "2019-08-01");
        res = await ctx.http.fetch(`${endpoint}?${query}`, { headers: { "X-IDENTITY-HEADER": header } });
      } else {
        query.set("api-version", "2018-02-01");
        res = await ctx.http.fetch(`http://169.254.169.254/metadata/identity/oauth2/token?${query}`, {
          headers: { Metadata: "true" },
        });
      }
    } catch (err) {
      throw new ConnectorError(`no answer from the managed identity endpoint: ${(err as Error).message}`);
    }
    const body = (await res.json().catch(() => ({}))) as { access_token?: unknown; expires_on?: unknown };
    if (!res.ok || typeof body.access_token !== "string") {
      throw new ConnectorError(`the managed identity endpoint refused a Key Vault token: HTTP ${res.status}`);
    }
    const expiresOn = Number(body.expires_on);
    identityTokens.set(key, {
      token: body.access_token,
      expiresAt: Number.isFinite(expiresOn) && expiresOn > 0 ? expiresOn * 1000 : now + 10 * 60 * 1000,
    });
    return body.access_token;
  };
}

/**
 * Signs with the Key Vault operation `sign` (RS256 over the SHA-256 digest). The key is not exportable, so only
 * Key Vault holds it. The identity needs "Key Vault Crypto User" on the key or the vault.
 */
export function keyVaultSigner(keyId: string, ctx: ConnectorContext, token: () => Promise<string>): AppSigner {
  const id = parseKeyVaultKeyId(keyId);
  return {
    async sign(data) {
      const digest = createHash("sha256").update(data).digest();
      const res = await ctx.http.fetch(`${id}/sign?api-version=7.4`, {
        method: "POST",
        headers: { Authorization: `Bearer ${await token()}`, "Content-Type": "application/json" },
        body: JSON.stringify({ alg: "RS256", value: base64url(digest) }),
      });
      const body = (await res.json().catch(() => ({}))) as { value?: unknown; error?: { code?: string } };
      if (!res.ok || typeof body.value !== "string") {
        throw new ConnectorError(`Key Vault refused to sign: HTTP ${res.status} ${body.error?.code ?? ""}`.trim());
      }
      return new Uint8Array(Buffer.from(body.value, "base64url"));
    },
  };
}

export interface AppTokenSource {
  api: string;
  appId: string;
  signer: AppSigner;
  /** A fixed installation, or else the one of this account. */
  installationId: string | null;
  owner: { kind: "org" | "user"; login: string };
  /** Identifies the key (key id or secret ref, never the key) for the cache. */
  keySource: string;
}

// Installation tokens, shared by every connector instance in the process: collect makes a connector per job, and a
// token is good for an hour. Keyed by API, App, key and installation (or owner).
const cache = new Map<string, Promise<InstallationToken>>();

/** Tests only: forget the cached installation and identity tokens. */
export function clearInstallationTokenCache(): void {
  cache.clear();
  identityTokens.clear();
}

const cacheKey = (s: AppTokenSource) =>
  [s.api, s.appId, s.keySource, s.installationId ?? `${s.owner.kind}:${s.owner.login.toLowerCase()}`].join("\n");

/** Drop a token GitHub refused (401: the installation was removed or the token revoked). */
export async function forgetInstallationToken(source: AppTokenSource, token: string): Promise<void> {
  const key = cacheKey(source);
  const entry = cache.get(key);
  const held = await entry?.catch(() => null);
  if (held?.token === token && cache.get(key) === entry) cache.delete(key);
}

/** An installation token: from the cache while it has more than 5 minutes left, else a new one. */
export function installationToken(source: AppTokenSource, ctx: ConnectorContext): Promise<InstallationToken> {
  const key = cacheKey(source);
  const before = cache.get(key)?.catch(() => null) ?? Promise.resolve(null);
  const next = before.then((held) =>
    held && held.expiresAt - ctx.clock.now().getTime() > RENEW_AHEAD_MS ? held : requestToken(source, ctx),
  );
  cache.set(key, next);
  next.catch(() => {
    if (cache.get(key) === next) cache.delete(key);
  });
  return next;
}

async function requestToken(source: AppTokenSource, ctx: ConnectorContext): Promise<InstallationToken> {
  const jwt = await appJwt(source.appId, source.signer, ctx.clock.now());
  const call = (method: string, path: string, body?: unknown) =>
    ctx.http.fetch(`${source.api}${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${jwt}`,
        "X-GitHub-Api-Version": GITHUB_API_VERSION,
        "User-Agent": "footing",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  let installationId = source.installationId;
  if (!installationId) {
    const { kind, login } = source.owner;
    const path = `/${kind === "org" ? "orgs" : "users"}/${encodeURIComponent(login)}/installation`;
    const res = await call("GET", path);
    const found = (await res.json().catch(() => ({}))) as { id?: unknown };
    if (!res.ok || typeof found.id !== "number") {
      throw new ConnectorError(
        `the GitHub App ${source.appId} is not installed on ${login} (HTTP ${res.status})`,
        res.status,
      );
    }
    installationId = String(found.id);
  }
  // Ask for read access only, whatever else the App may have been given. Pull requests: read is for the state of
  // Footing's draft pull requests. GitHub refuses the whole request (422) when the App lacks a permission that is asked
  // for: then ask again without it, so that an App with Contents and Metadata only still reads the repositories (its
  // pull request reads get 403, docs/deploy.md "GitHub App").
  const tokenPath = `/app/installations/${encodeURIComponent(installationId)}/access_tokens`;
  let res = await call("POST", tokenPath, {
    permissions: { contents: "read", metadata: "read", pull_requests: "read" },
  });
  if (res.status === 422) res = await call("POST", tokenPath, { permissions: { contents: "read", metadata: "read" } });
  const answer = (await res.json().catch(() => ({}))) as { token?: unknown; expires_at?: unknown };
  const expiresAt = typeof answer.expires_at === "string" ? Date.parse(answer.expires_at) : Number.NaN;
  if (!res.ok || typeof answer.token !== "string" || !answer.token || Number.isNaN(expiresAt)) {
    // Only the status: GitHub's error body has no token, but keep the message small.
    throw new ConnectorError(
      `GitHub refused an installation token for installation ${installationId} (HTTP ${res.status})`,
      res.status,
    );
  }
  return { token: answer.token, expiresAt, installationId };
}
