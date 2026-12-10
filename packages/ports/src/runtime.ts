// Small cross-cutting ports: Clock, Logger, HttpClient, SecretStore, IdentityProvider.

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

export function fixedClock(at: Date | string): Clock {
  const d = typeof at === "string" ? new Date(at) : at;
  return { now: () => new Date(d.getTime()) };
}

export interface Logger {
  debug(msg: string, data?: Record<string, unknown>): void;
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}

export const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/**
 * Shared HTTP client for connectors: retries, rate-limit budget, tracing live behind it
 * (docs/specs/connectors.md, rule 3). Same shape as fetch so tests can pass a fake.
 */
export interface HttpClient {
  fetch(url: string, init?: RequestInit): Promise<Response>;
}

/**
 * The connection's request budget is spent (ADR-0019 decision 4). Nothing sleeps: the caller puts the
 * job back with `notBefore` and moves on to other work.
 */
export class BudgetExhausted extends Error {
  constructor(
    readonly notBefore: Date,
    readonly reason: string,
  ) {
    super(`request budget spent (${reason}); retry after ${notBefore.toISOString()}`);
    this.name = "BudgetExhausted";
  }
}

export function isBudgetExhausted(err: unknown): err is BudgetExhausted {
  return err instanceof BudgetExhausted || (err instanceof Error && err.name === "BudgetExhausted");
}

/** A cached GET response for conditional requests (ADR-0019 decision 5). */
export interface CachedResponse {
  etag: string;
  status: number;
  /** The headers a caller needs again (content-type, link, continuation tokens). */
  headers: Record<string, string>;
  body: Uint8Array;
  storedAt: string;
}

/** ETag cache. Keys are digests of URL + credential fingerprint; a credential is never stored. */
export interface HttpCache {
  get(key: string): Promise<CachedResponse | null>;
  put(key: string, entry: CachedResponse): Promise<void>;
}

export function memoryHttpCache(): HttpCache {
  const m = new Map<string, CachedResponse>();
  return {
    get: async (k) => m.get(k) ?? null,
    put: async (k, e) => {
      m.set(k, e);
    },
  };
}

/** Resolves a connection's credentialRef (`env:NAME`, `kv://name`). Never logged. */
export interface SecretStore {
  get(ref: string): Promise<string | null>;
}

/** ADR-0010: `{userId, upn, displayName, groups}` plus mapped roles. */
export interface Principal {
  userId: string;
  upn: string;
  displayName: string;
  groups: string[];
  roles: Array<"viewer" | "contributor" | "admin" | "rule-author">;
}

export interface IdentityProvider {
  readonly kind: string;
  /** null = not authenticated. */
  authenticate(req: Request): Promise<Principal | null>;
  /** Dev only: the mock users the web app can switch between (cookie `footing_dev_user`). */
  devUsers?(): Principal[];
}

/**
 * Who called a service hook (`/hooks/*`): another service, not a person. Deployed: Easy Auth validated the caller's
 * app-only Entra token and the server checks the principal again (app id and app role). Local dev: accepted without a
 * header (the dev identity's rule; refuses NODE_ENV=production). Never trusts `X-MS-CLIENT-PRINCIPAL` without Easy Auth.
 */
export type ServiceCaller =
  | { ok: true; appId: string }
  | { ok: false; status: 401 | 403; reason: "no_principal" | "not_app_only" | "caller_not_allowed" | "missing_role" };

export type ServiceCallerCheck = (headers: { get(name: string): string | null }) => ServiceCaller;
