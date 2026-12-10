import {
  type AgentRun,
  type AgentRunClient,
  isAgentRunError,
  RunWebhook,
  verifyWebhook,
  type WebhookCheck,
} from "@footing/agent-run-contract";
import type { Clock, Logger, RunSignalRepo, ServiceCallerCheck } from "@footing/ports";

// Run webhooks (docs/specs/agent-tasks.md#webhooks). Agent Plane POSTs a thin Standard Webhooks body
// `{ id, status, updatedAt }` to a run's `callback.url` on each change of status, with an app-only Entra token from its
// managed identity. Easy Auth validates the token; Footing checks the caller again (app id and app role), checks the
// Standard Webhooks signature when a secret is configured, drops a repeat `webhook-id`, then reads the run from Agent
// Plane with its own token and keeps that run's status as a signal. The body is a hint, not the truth. The judge waiting on the run (in the assess process) sees the signal and polls
// at once. Polling stays the fallback, so a lost or refused delivery costs time, not a result.

/** Signals older than this are dropped (Agent Plane's retries end about 28 hours after a change). */
export const RUN_SIGNAL_RETENTION_MS = 3 * 24 * 3600_000;

export interface RunWebhookDeps {
  /**
   * Who called: Easy Auth's principal checked against `agent.judge.callback.allowedCallers` and `role` when deployed
   * (`easyAuthServiceCaller`), the dev rule locally (`devServiceCaller`). Checked first, on every delivery.
   */
  caller: ServiceCallerCheck;
  /** The `whsec_...` signing secret of `agent.judge.callback.secretRef`; absent: the signature is not checked. */
  secret?: string | null;
  /** Footing's client of Agent Plane: the run is read with it, never taken from the body. */
  client: AgentRunClient;
  signals: Pick<RunSignalRepo, "seen" | "record" | "prune">;
  clock: Clock;
  log: Logger;
}

/** What to answer Agent Plane: a 2xx ends its retries; 401/403/400 are not retried usefully; 503 is retried. */
export interface WebhookAnswer {
  status: 204 | 400 | 401 | 403 | 503;
  /** Why, for the log and a problem body (no secret, no signature). */
  reason?: string;
}

/** Handles one delivery to `/hooks/agent-runs`. `body` is the raw body, exactly as received (it is signed). */
export async function handleRunWebhook(
  deps: RunWebhookDeps,
  headers: { get(name: string): string | null },
  body: string,
): Promise<WebhookAnswer> {
  const now = deps.clock.now();
  const caller = deps.caller(headers);
  if (!caller.ok) {
    deps.log.warn("run webhook refused", { reason: caller.reason });
    return { status: caller.status, reason: caller.reason };
  }
  const check = deps.secret ? verifyWebhook(deps.secret, headers, body, now) : readUnsigned(headers, body);
  if (!check.ok) {
    deps.log.warn("run webhook refused", { reason: check.reason });
    return { status: check.reason === "bad_body" ? 400 : 401, reason: check.reason };
  }
  if (await deps.signals.seen(check.webhookId)) return { status: 204, reason: "duplicate" };
  let run: AgentRun;
  try {
    run = (await deps.client.get(check.payload.id)).run;
  } catch (e) {
    // Not Footing's run, or gone: nothing to wake. Anything else: let Agent Plane deliver again.
    if (isAgentRunError(e) && (e.code === "not_found" || e.code === "forbidden")) {
      deps.log.warn("run webhook for a run Footing cannot read", { runId: check.payload.id, code: e.code });
      return { status: 204, reason: e.code };
    }
    deps.log.warn("run webhook: reading the run failed", { runId: check.payload.id, error: String(e) });
    return { status: 503, reason: "run_unavailable" };
  }
  await deps.signals.record({
    webhookId: check.webhookId,
    runId: run.id,
    status: run.status,
    updatedAt: run.updatedAt,
    receivedAt: now.toISOString(),
  });
  await deps.signals.prune(new Date(now.getTime() - RUN_SIGNAL_RETENTION_MS).toISOString());
  return { status: 204 };
}

/**
 * A delivery with no secret configured (the caller is authenticated by its Entra token): the body's shape, and its
 * `webhook-id` for repeats. Without a `webhook-id`, the run, status and `updatedAt` of the body stand in for it.
 */
function readUnsigned(headers: { get(name: string): string | null }, body: string): WebhookCheck {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return { ok: false, reason: "bad_body", message: "the body is not JSON" };
  }
  const payload = RunWebhook.safeParse(data);
  if (!payload.success) return { ok: false, reason: "bad_body", message: "the body is not { id, status, updatedAt }" };
  const p = payload.data;
  return { ok: true, webhookId: headers.get("webhook-id") || `${p.id}:${p.status}:${p.updatedAt}`, payload: p };
}

/**
 * The judge's `callback.wake` over the store: waits up to `ms`, looking every `checkMs` for a signal of the run newer
 * than the run as last read (by `updatedAt`, or another status); returns at once when there is one.
 */
export function signalWake(deps: {
  latest: RunSignalRepo["latest"];
  sleep: (ms: number) => Promise<void>;
  checkMs: number;
}): (run: AgentRun, ms: number) => Promise<void> {
  return async (run, ms) => {
    let left = ms;
    while (left > 0) {
      const step = Math.min(deps.checkMs, left);
      await deps.sleep(step);
      left -= step;
      const s = await deps.latest(run.id);
      if (s && (s.updatedAt > run.updatedAt || s.status !== run.status)) return;
    }
  };
}
