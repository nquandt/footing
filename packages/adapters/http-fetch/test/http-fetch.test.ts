import { describe, expect, test } from "bun:test";
import { type BudgetExhausted, fixedClock, type HttpClient, isBudgetExhausted, memoryHttpCache } from "@footing/ports";
import { budgetHttpClient, countingHttpClient, etagCacheKey, etagHttpClient, fetchHttpClient } from "../src/index.ts";

test("retries 429 honouring Retry-After, then returns the response", async () => {
  const waits: number[] = [];
  let n = 0;
  const http = fetchHttpClient({
    fetch: (async () =>
      ++n < 3
        ? new Response("slow down", { status: 429, headers: { "retry-after": "2" } })
        : new Response("ok")) as unknown as typeof fetch,
    sleep: async (ms) => {
      waits.push(ms);
    },
  });
  const res = await http.fetch("https://api.example.com/x");
  expect(await res.text()).toBe("ok");
  expect(waits).toEqual([2000, 2000]);
});

test("does not retry client errors, and gives up after maxAttempts", async () => {
  let n = 0;
  const http = fetchHttpClient({
    fetch: (async () => {
      n++;
      return new Response("", { status: n === 1 ? 404 : 503 });
    }) as unknown as typeof fetch,
    sleep: async () => {},
    maxAttempts: 2,
  });
  expect((await http.fetch("https://api.example.com/a")).status).toBe(404);
  expect((await http.fetch("https://api.example.com/b")).status).toBe(503);
  expect(n).toBe(3);
});

describe("budget (ADR-0019 decision 4)", () => {
  const clock = fixedClock("2026-12-08T10:00:00.000Z");
  const resetEpoch = String(Math.floor(Date.parse("2026-12-08T10:30:00.000Z") / 1000));
  const reply =
    (headers: Record<string, string>, status = 200): HttpClient["fetch"] =>
    async () =>
      new Response("{}", { status, headers });

  test("defers with notBefore = reset once remaining reaches the 20% headroom; no sleeping", async () => {
    let calls = 0;
    const inner: HttpClient = {
      fetch: async (...a) => {
        calls++;
        const remaining = calls === 1 ? "1500" : "1000"; // limit 5000: reserve 1000
        return reply({
          "x-ratelimit-limit": "5000",
          "x-ratelimit-remaining": remaining,
          "x-ratelimit-reset": resetEpoch,
        })(...a);
      },
    };
    const http = budgetHttpClient(inner, { clock });
    await http.fetch("https://api.github.com/a");
    await http.fetch("https://api.github.com/b"); // 1500 left before this one: allowed
    const err = await http.fetch("https://api.github.com/c").catch((e: unknown) => e);
    expect(isBudgetExhausted(err)).toBe(true);
    expect((err as BudgetExhausted).notBefore.toISOString()).toBe("2026-12-08T10:30:00.000Z");
    expect(calls).toBe(2);
    expect(http.state()).toMatchObject({ limit: 5000, remaining: 1000 });
  });

  test("a 429 with Retry-After (ADO) or a 403 with no remaining (GitHub) defers instead of retrying", async () => {
    const ado = budgetHttpClient({ fetch: reply({ "retry-after": "120" }, 429) }, { clock });
    const e1 = (await ado.fetch("https://dev.azure.com/x").catch((e) => e)) as BudgetExhausted;
    expect(e1.notBefore.toISOString()).toBe("2026-12-08T10:02:00.000Z");
    // Later calls fail fast without a request.
    await expect(ado.fetch("https://dev.azure.com/y")).rejects.toThrow("throttled by the server");

    const gh = budgetHttpClient(
      { fetch: reply({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": resetEpoch }, 403) },
      { clock },
    );
    const e2 = (await gh.fetch("https://api.github.com/x").catch((e) => e)) as BudgetExhausted;
    expect(isBudgetExhausted(e2)).toBe(true);
    expect(e2.notBefore.toISOString()).toBe("2026-12-08T10:30:00.000Z");
  });

  test("ADO's Retry-After on a successful (delayed) response stops further calls until then", async () => {
    const http = budgetHttpClient({ fetch: reply({ "retry-after": "30", "x-ratelimit-remaining": "50" }) }, { clock });
    expect((await http.fetch("https://dev.azure.com/a")).status).toBe(200);
    await expect(http.fetch("https://dev.azure.com/b")).rejects.toThrow("throttled by the server");
  });

  test("caps requests per minute and requests in flight", async () => {
    const perMinute = budgetHttpClient({ fetch: reply({}) }, { clock, maxPerMinute: 3 });
    for (let i = 0; i < 3; i++) await perMinute.fetch(`https://api.github.com/${i}`);
    const err = (await perMinute.fetch("https://api.github.com/4").catch((e) => e)) as BudgetExhausted;
    expect(err.notBefore.toISOString()).toBe("2026-12-08T10:01:00.000Z");

    let inFlight = 0;
    let peak = 0;
    const slow: HttpClient = {
      fetch: async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        return new Response("ok");
      },
    };
    const capped = budgetHttpClient(slow, { clock, maxConcurrent: 2 });
    await Promise.all(Array.from({ length: 6 }, (_, i) => capped.fetch(`https://api.github.com/${i}`)));
    expect(peak).toBe(2);
  });

  test("fetchHttpClient leaves rate limits to the budget when retryRateLimited is false", async () => {
    let n = 0;
    const http = fetchHttpClient({
      fetch: (async () => {
        n++;
        return new Response("", { status: 429, headers: { "retry-after": "1" } });
      }) as unknown as typeof fetch,
      sleep: async () => {},
      retryRateLimited: false,
    });
    expect((await http.fetch("https://api.github.com/x")).status).toBe(429);
    expect(n).toBe(1);
  });
});

describe("ETags (ADR-0019 decision 5)", () => {
  test("sends If-None-Match, serves the cached body on 304, and counts it", async () => {
    const seen: Array<string | null> = [];
    const server: HttpClient = {
      fetch: async (_url, init) => {
        const inm = new Headers(init?.headers).get("if-none-match");
        seen.push(inm);
        if (inm === '"v1"') return new Response(null, { status: 304, headers: { "x-ratelimit-remaining": "4999" } });
        return new Response(JSON.stringify({ name: "web" }), {
          headers: { etag: '"v1"', "content-type": "application/json", link: '<https://x?page=2>; rel="next"' },
        });
      },
    };
    const cache = memoryHttpCache();
    const http = countingHttpClient(etagHttpClient(server, cache));
    const init = { headers: { Authorization: "Bearer ghp_secret" } };
    expect(await (await http.fetch("https://api.github.com/repos/o/web", init)).json()).toEqual({ name: "web" });
    const second = await http.fetch("https://api.github.com/repos/o/web", init);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ name: "web" });
    expect(second.headers.get("link")).toContain('rel="next"');
    expect(seen).toEqual([null, '"v1"']);
    expect(http.counts).toEqual({ calls: 2, notModified: 1 });

    // Another credential has its own entry: no If-None-Match with the first one's ETag.
    await http.fetch("https://api.github.com/repos/o/web", { headers: { Authorization: "Bearer other" } });
    expect(seen[2]).toBeNull();
  });

  test("the cache key and stored entry never contain the credential", async () => {
    const entries: string[] = [];
    const cache = memoryHttpCache();
    const spy = {
      get: cache.get,
      put: async (k: string, e: Parameters<typeof cache.put>[1]) => {
        entries.push(k, JSON.stringify(e.headers));
        await cache.put(k, e);
      },
    };
    const server: HttpClient = { fetch: async () => new Response("x", { headers: { etag: "W/1" } }) };
    await etagHttpClient(server, spy).fetch("https://api.github.com/a", {
      headers: { Authorization: "Bearer ghp_secret" },
    });
    expect(entries.join(" ")).not.toContain("ghp_secret");
    expect(etagCacheKey("https://a", { headers: { Authorization: "Bearer 1" } })).not.toBe(
      etagCacheKey("https://a", { headers: { Authorization: "Bearer 2" } }),
    );
  });

  test("non-GET requests and responses without an ETag pass through", async () => {
    let n = 0;
    const server: HttpClient = {
      fetch: async () => {
        n++;
        return new Response("x");
      },
    };
    const cache = memoryHttpCache();
    const http = etagHttpClient(server, cache);
    await http.fetch("https://a", { method: "POST" });
    await http.fetch("https://a");
    await http.fetch("https://a");
    expect(n).toBe(3);
  });
});
