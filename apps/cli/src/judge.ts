import type { AgentRunClient } from "@footing/agent-run-contract";
import { type AgentRunAuth, type FetchLike, httpAgentRunClient, managedIdentityAuth } from "@footing/agent-run-http";
import { type JudgeService, judgeService, signalWake } from "@footing/agent-tasks";
import type { AgentClientConfig, FootingConfig } from "@footing/config";
import { newId } from "@footing/domain";
import type { Clock, HttpClient, Logger, SecretStore, Store } from "@footing/ports";

/** A plain fetch for the managed identity endpoint. */
const plainFetch: HttpClient = { fetch: (url, init) => fetch(url, init) };

async function resolveRef(secrets: SecretStore, ref: string, what: string): Promise<string> {
  const value = await secrets.get(ref);
  if (!value) throw new Error(`${what}: ${ref} is not set`);
  return value;
}

async function resolveClientId(secrets: SecretStore, ref: string, what: string): Promise<string> {
  if (!ref.includes("|")) return resolveRef(secrets, ref, what);
  const refs = ref.split("|").map((candidate) => candidate.trim());
  for (const candidate of refs) {
    if (!candidate) throw new Error(`${what}: invalid fallback ref "${ref}"`);
    const value = await secrets.get(candidate);
    if (value) return value;
  }
  throw new Error(`${what}: none of ${refs.join(", ")} are set`);
}

/**
 * The AgentRunClient of `agent.client` (Agent Plane's `/v1/runs`, or a local host), or null for `none`. A managed
 * identity's `clientId` may be a ref (`env:FOOTING_AGENT_PLANE_CLIENT_ID|env:FOOTING_ID_CLIENT_ID`), resolved here.
 */
export async function createAgentRunClient(
  client: AgentClientConfig,
  /** `http`: the identity endpoint's transport; `fetch`: the run host's (tests pass fakes). */
  deps: { secrets: SecretStore; clock: Clock; log: Logger; http?: HttpClient; fetch?: FetchLike },
): Promise<AgentRunClient | null> {
  if (client.kind === "none") return null;
  let auth: AgentRunAuth;
  if (client.auth.type === "managed-identity") {
    const { clientId, audience } = client.auth;
    const id =
      clientId && /^(env|kv):/.test(clientId)
        ? await resolveClientId(deps.secrets, clientId, "agent.client.auth.clientId")
        : clientId;
    auth = managedIdentityAuth(
      { secrets: deps.secrets, http: deps.http ?? plainFetch, clock: deps.clock, log: deps.log },
      { audience, clientId: id },
    );
  } else if (client.auth.type === "api-key") {
    auth = {
      type: "api-key",
      key: await resolveRef(deps.secrets, client.auth.secretRef, "agent.client.auth.secretRef"),
    };
  } else auth = { type: "none" };
  return httpAgentRunClient({
    baseUrl: client.baseUrl,
    auth,
    clock: deps.clock,
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  });
}

/**
 * The judge of `agent` config: an Agent Plane run per pack and commit (agent `footing`, persona `reader`), the cache
 * and usage records in the store, a pool of `agent.concurrency.judge` runs, and the daily run cap. It runs in the
 * assess process (the CLI, which the server's schedule starts), next to the deterministic checks.
 */
export function createJudge(
  agent: FootingConfig["agent"],
  deps: {
    client: AgentRunClient | null;
    store: Store;
    clock: Clock;
    log: Logger;
    sleep?: (ms: number) => Promise<void>;
  },
): JudgeService {
  const { store } = deps;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const cb = agent.judge.callback;
  return judgeService({
    client: deps.client,
    runner: { agent: agent.judge.agent, persona: agent.judge.persona },
    // The repository and tag scheme of the rule packs, sent in each run's input (the config requires the repository
    // with agent.client).
    rulePacks: agent.judge.rulePacks.repo ? { repo: agent.judge.rulePacks.repo, tag: agent.judge.rulePacks.tag } : null,
    timeoutSeconds: agent.judge.timeoutSeconds,
    staleMarginSeconds: agent.judge.staleMarginSeconds,
    // Webhooks: the server keeps a signal per verified delivery; the waiting judge reads it from the store.
    callback: cb
      ? {
          url: cb.url,
          fallbackSeconds: cb.fallbackPollSeconds,
          wake: signalWake({
            latest: (runId) => store.tx((u) => u.runSignals.latest(runId)),
            sleep,
            checkMs: cb.checkSeconds * 1000,
          }),
        }
      : null,
    cache: {
      get: (key, at) => store.tx((u) => u.judgments.get(key, at)),
      put: (key, j, at) => store.tx((u) => u.judgments.put(key, j, at)),
    },
    usage: {
      record: (r) => store.tx((u) => u.usage.record(r)),
      count: (since, purpose) => store.tx((u) => u.usage.count(since, purpose)),
      list: (f) => store.tx((u) => u.usage.list(f)),
    },
    clock: deps.clock,
    log: deps.log,
    concurrency: agent.concurrency.judge,
    dailyRunCap: agent.judge.dailyRunCap === 0 ? null : agent.judge.dailyRunCap,
    sleep,
    newUsageId: () => newId("use"),
  });
}
