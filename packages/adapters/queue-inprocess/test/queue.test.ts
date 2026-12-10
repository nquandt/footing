import { expect, test } from "bun:test";
import { inProcessQueue } from "../src/index.ts";

test("runs jobs with bounded concurrency and dedupes queued keys", async () => {
  const q = inProcessQueue();
  let running = 0;
  let peak = 0;
  const seen: unknown[] = [];
  for (const n of [1, 2, 3, 4, 5]) await q.enqueue({ kind: "t", payload: n, dedupeKey: `k${n}` });
  expect((await q.enqueue({ kind: "t", payload: 99, dedupeKey: "k5" })).deduped).toBe(true);
  q.consume(
    async (job) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 5));
      seen.push(job.payload);
      running--;
    },
    { concurrency: 2 },
  );
  await q.drain();
  expect(seen.sort()).toEqual([1, 2, 3, 4, 5]);
  expect(peak).toBe(2);
});

test("retries up to maxAttempts, then records the failure", async () => {
  const q = inProcessQueue();
  let calls = 0;
  q.consume(
    async () => {
      calls++;
      throw new Error("nope");
    },
    { maxAttempts: 3 },
  );
  await q.enqueue({ kind: "t", payload: null });
  await q.drain();
  expect(calls).toBe(3);
  expect(q.failed()).toMatchObject([{ error: "nope", job: { attempt: 3 } }]);
});
