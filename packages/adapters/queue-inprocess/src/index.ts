import type { JobHandler, JobMessage, WorkQueue } from "@footing/ports";

/** In-process WorkQueue for local runs (configuration.md: `queue: { kind: inprocess }`). */
export function inProcessQueue(): WorkQueue {
  const pending: JobMessage[] = [];
  const queuedKeys = new Set<string>();
  const failures: Array<{ job: JobMessage; error: string }> = [];
  let inFlight = 0;
  let seq = 0;
  let handler: JobHandler | null = null;
  let concurrency = 1;
  let maxAttempts = 1;
  let idleWaiters: Array<() => void> = [];

  const notifyIdle = () => {
    if (pending.length === 0 && inFlight === 0) {
      const w = idleWaiters;
      idleWaiters = [];
      for (const f of w) f();
    }
  };

  const pump = () => {
    while (handler && inFlight < concurrency && pending.length > 0) {
      const job = pending.shift() as JobMessage;
      if (job.dedupeKey) queuedKeys.delete(job.dedupeKey);
      inFlight++;
      const h = handler;
      void (async () => {
        try {
          await h(job);
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          if (job.attempt < maxAttempts) pending.push({ ...job, attempt: job.attempt + 1 });
          else failures.push({ job, error });
        } finally {
          inFlight--;
          pump();
          notifyIdle();
        }
      })();
    }
  };

  return {
    async enqueue({ kind, payload, dedupeKey }) {
      if (dedupeKey && queuedKeys.has(dedupeKey)) {
        const existing = pending.find((j) => j.dedupeKey === dedupeKey);
        return { id: existing?.id ?? "", deduped: true };
      }
      const id = `job_${++seq}`;
      pending.push({ id, kind, payload, dedupeKey, attempt: 1 });
      if (dedupeKey) queuedKeys.add(dedupeKey);
      queueMicrotask(pump);
      return { id, deduped: false };
    },
    consume(h, opts = {}) {
      handler = h;
      concurrency = Math.max(1, opts.concurrency ?? 1);
      maxAttempts = Math.max(1, opts.maxAttempts ?? 1);
      queueMicrotask(pump);
      return () => {
        handler = null;
      };
    },
    drain() {
      return new Promise<void>((resolve) => {
        idleWaiters.push(resolve);
        queueMicrotask(() => {
          pump();
          notifyIdle();
        });
      });
    },
    failed: () => [...failures],
  };
}
