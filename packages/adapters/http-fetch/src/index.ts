import { createHash } from "node:crypto";
import type { Clock, HttpCache, HttpClient, Logger } from "@footing/ports";
import { BudgetExhausted, systemClock } from "@footing/ports";

/**
 * HttpClient over fetch: retries 502/503/504 and network errors, and (unless `retryRateLimited` is
 * false) 429 / 403-with-no-remaining, honouring `Retry-After`. Under `budgetHttpClient`, rate limits
 * are not retried here: the budget turns them into a `BudgetExhausted` and the job is deferred.
 */
export function fetchHttpClient(
  opts: {
    fetch?: typeof fetch;
    maxAttempts?: number;
    maxWaitMs?: number;
    sleep?: (ms: number) => Promise<void>;
    log?: Logger;
    retryRateLimited?: boolean;
  } = {},
): HttpClient {
  const doFetch = opts.fetch ?? fetch;
  const maxAttempts = opts.maxAttempts ?? 3;
  const maxWaitMs = opts.maxWaitMs ?? 30_000;
  const retryRateLimited = opts.retryRateLimited ?? true;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  return {
    async fetch(url, init) {
      for (let attempt = 1; ; attempt++) {
        let res: Response;
        try {
          res = await doFetch(url, init);
        } catch (err) {
          if (attempt >= maxAttempts) throw err;
          await sleep(Math.min(maxWaitMs, 500 * 2 ** attempt));
          continue;
        }
        const serverError = res.status === 502 || res.status === 503 || res.status === 504;
        const retry = serverError || (retryRateLimited && isRateLimited(res));
        if (!retry || attempt >= maxAttempts) return res;
        const wait = retryAfterMs(res, Date.now()) ?? 500 * 2 ** attempt;
        if (wait > maxWaitMs) return res;
        opts.log?.warn("http retry", { status: res.status, attempt, waitMs: wait, host: new URL(url).host });
        await res.body?.cancel();
        await sleep(wait);
      }
    },
  };
}

function isRateLimited(res: Response): boolean {
  return res.status === 429 || (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0");
}

function retryAfterMs(res: Response, now: number): number | null {
  const ra = res.headers.get("retry-after");
  if (ra) {
    const s = Number(ra);
    if (Number.isFinite(s)) return s * 1000;
    const d = Date.parse(ra);
    if (!Number.isNaN(d)) return Math.max(0, d - now);
  }
  const reset = res.headers.get("x-ratelimit-reset");
  if (reset && res.headers.get("x-ratelimit-remaining") === "0") return Math.max(0, resetAtMs(reset, now) - now);
  return null;
}

/** `X-RateLimit-Reset` is epoch seconds on GitHub and ADO; a small number is read as seconds from now. */
function resetAtMs(reset: string, now: number): number {
  const n = Number(reset);
  if (!Number.isFinite(n)) return now + 60_000;
  return n > 1_000_000_000 ? n * 1000 : now + n * 1000;
}

export interface BudgetOptions {
  /** Share of the platform limit kept for the server and pull requests (default 0.2). */
  headroom?: number;
  /** Requests in flight at once (default 20). */
  maxConcurrent?: number;
  /** Requests in any 60-second window (default 600). */
  maxPerMinute?: number;
  clock?: Clock;
  log?: Logger;
}

export interface BudgetState {
  limit: number | null;
  remaining: number | null;
  resetAt: Date | null;
  blockedUntil: Date | null;
  inFlight: number;
  lastMinute: number;
}

export type BudgetedHttpClient = HttpClient & { state(): BudgetState };

/**
 * The per-connection budget of ADR-0019 decision 4. Reads `X-RateLimit-Limit/Remaining/Reset` (GitHub
 * and ADO) and `Retry-After`; keeps `headroom` of the limit; caps concurrency and requests per minute.
 * When the budget is spent it throws `BudgetExhausted { notBefore }` instead of sleeping. Waiting for a
 * free concurrency slot is the only wait (it ends when another request finishes).
 */
export function budgetHttpClient(inner: HttpClient, opts: BudgetOptions = {}): BudgetedHttpClient {
  const headroom = opts.headroom ?? 0.2;
  const maxConcurrent = opts.maxConcurrent ?? 20;
  const maxPerMinute = opts.maxPerMinute ?? 600;
  const clock = opts.clock ?? systemClock;
  let limit: number | null = null;
  let remaining: number | null = null;
  let resetAt: number | null = null;
  let blockedUntil: number | null = null;
  let inFlight = 0;
  const started: number[] = [];
  const waiters: Array<() => void> = [];

  function check(now: number): void {
    if (blockedUntil !== null && now < blockedUntil) {
      throw new BudgetExhausted(new Date(blockedUntil), "throttled by the server");
    }
    if (remaining !== null && resetAt !== null && now < resetAt) {
      const reserve = limit !== null ? Math.ceil(limit * headroom) : 0;
      if (remaining <= reserve) {
        throw new BudgetExhausted(
          new Date(resetAt),
          `${remaining} of ${limit ?? "?"} left, ${reserve} kept as headroom`,
        );
      }
    }
    while (started.length > 0 && (started[0] as number) <= now - 60_000) started.shift();
    if (started.length >= maxPerMinute) {
      throw new BudgetExhausted(new Date((started[0] as number) + 60_000), `${maxPerMinute} requests per minute`);
    }
  }

  function observe(res: Response, now: number): void {
    const l = res.headers.get("x-ratelimit-limit");
    const r = res.headers.get("x-ratelimit-remaining");
    const reset = res.headers.get("x-ratelimit-reset");
    if (l !== null && Number.isFinite(Number(l))) limit = Number(l);
    if (r !== null && Number.isFinite(Number(r))) remaining = Number(r);
    if (reset !== null) resetAt = resetAtMs(reset, now);
    // A rate-limit answer, or ADO's Retry-After on a delayed (still successful) response: stop until then.
    if (isRateLimited(res) || res.headers.has("retry-after")) {
      blockedUntil = now + (retryAfterMs(res, now) ?? 60_000);
    }
  }

  async function slot(): Promise<void> {
    while (inFlight >= maxConcurrent) await new Promise<void>((r) => waiters.push(r));
    inFlight++;
  }
  function release(): void {
    inFlight--;
    waiters.shift()?.();
  }

  return {
    async fetch(url, init) {
      check(clock.now().getTime());
      await slot();
      try {
        const now = clock.now().getTime();
        check(now);
        started.push(now);
        const res = await inner.fetch(url, init);
        observe(res, clock.now().getTime());
        if (isRateLimited(res)) {
          await res.body?.cancel();
          const until = new Date(blockedUntil ?? clock.now().getTime() + 60_000);
          opts.log?.warn("rate limited", { host: new URL(url).host, until: until.toISOString() });
          throw new BudgetExhausted(until, `HTTP ${res.status} from ${new URL(url).host}`);
        }
        return res;
      } finally {
        release();
      }
    },
    state: () => ({
      limit,
      remaining,
      resetAt: resetAt === null ? null : new Date(resetAt),
      blockedUntil: blockedUntil === null ? null : new Date(blockedUntil),
      inFlight,
      lastMinute: started.filter((t) => t > clock.now().getTime() - 60_000).length,
    }),
  };
}

/** Header set on a response served from the ETag cache after a 304. */
export const REVALIDATED_HEADER = "x-footing-cache";
const KEPT_HEADERS = ["content-type", "link", "x-ms-continuationtoken"];

function headerOf(init: RequestInit | undefined, name: string): string | null {
  if (!init?.headers) return null;
  return new Headers(init.headers).get(name);
}

/** sha256 of the Authorization header: tells credentials apart without storing one. */
export function credentialFingerprint(init: RequestInit | undefined): string {
  const auth = headerOf(init, "authorization");
  return auth ? createHash("sha256").update(auth).digest("hex").slice(0, 16) : "anonymous";
}

/** Cache key: URL + Accept + credential fingerprint, hashed. */
export function etagCacheKey(url: string, init: RequestInit | undefined): string {
  return createHash("sha256")
    .update(`${url}\0${headerOf(init, "accept") ?? ""}\0${credentialFingerprint(init)}`)
    .digest("hex");
}

/**
 * Conditional GETs (ADR-0019 decision 5): sends `If-None-Match` for a cached URL and serves the cached
 * body on `304 Not Modified` (GitHub does not count a 304 against the limit). The served response has
 * `x-footing-cache: revalidated`.
 */
export function etagHttpClient(inner: HttpClient, cache: HttpCache, opts: { clock?: Clock } = {}): HttpClient {
  const clock = opts.clock ?? systemClock;
  return {
    async fetch(url, init) {
      if ((init?.method ?? "GET").toUpperCase() !== "GET") return inner.fetch(url, init);
      const key = etagCacheKey(url, init);
      const cached = await cache.get(key);
      const headers = new Headers(init?.headers);
      if (cached) headers.set("If-None-Match", cached.etag);
      const res = await inner.fetch(url, { ...init, headers });
      if (res.status === 304 && cached) {
        const h = new Headers(cached.headers);
        h.set(REVALIDATED_HEADER, "revalidated");
        h.set("etag", cached.etag);
        return new Response(cached.body as BodyInit, { status: cached.status, headers: h });
      }
      const etag = res.headers.get("etag");
      if (res.status !== 200 || !etag) return res;
      const body = new Uint8Array(await res.arrayBuffer());
      const kept: Record<string, string> = {};
      for (const name of KEPT_HEADERS) {
        const v = res.headers.get(name);
        if (v !== null) kept[name] = v;
      }
      await cache.put(key, { etag, status: 200, headers: kept, body, storedAt: clock.now().toISOString() });
      return new Response(body as BodyInit, { status: res.status, statusText: res.statusText, headers: res.headers });
    },
  };
}

export interface HttpCounts {
  calls: number;
  notModified: number;
}

/** Counts the calls of one job, and how many were answered 304 from the ETag cache. */
export function countingHttpClient(inner: HttpClient): HttpClient & { counts: HttpCounts } {
  const counts: HttpCounts = { calls: 0, notModified: 0 };
  return {
    counts,
    async fetch(url, init) {
      // Counted once sent: a request the budget refused (BudgetExhausted) never left.
      const res = await inner.fetch(url, init);
      counts.calls++;
      if (res.headers.get(REVALIDATED_HEADER)) counts.notModified++;
      return res;
    },
  };
}
