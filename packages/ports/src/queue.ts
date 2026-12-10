// WorkQueue port (ADR-0008). Azure Storage queue in prod; in-process for local runs.

export interface JobMessage<P = unknown> {
  id: string;
  kind: string;
  payload: P;
  /** (kind, repoId, inputs digest): a queued job with the same key is not enqueued twice. */
  dedupeKey?: string;
  attempt: number;
}

export type JobHandler = (job: JobMessage) => Promise<void>;

export interface WorkQueue {
  enqueue<P>(job: { kind: string; payload: P; dedupeKey?: string }): Promise<{ id: string; deduped: boolean }>;
  /** Start handling jobs; returns a function that stops consuming. */
  consume(handler: JobHandler, opts?: { concurrency?: number; maxAttempts?: number }): () => void;
  /** Resolves when the queue is empty and nothing is in flight. */
  drain(): Promise<void>;
  /** Jobs that exhausted their attempts. */
  failed(): Array<{ job: JobMessage; error: string }>;
}
