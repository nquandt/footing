import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { type AssessOptions, type AssessOutcome, assessRepos, summaryLine } from "./assess.ts";
import { connectionFromSeed, discoverConnection } from "./discover.ts";
import { loadPacks, type Runtime } from "./runtime.ts";

export function printOutcomes(rt: Runtime, outcomes: AssessOutcome[], elapsedMs: number): number {
  let failed = 0;
  for (const o of outcomes) {
    if (o.status === "deferred") rt.out(`${o.repoKey}: deferred until ${o.notBefore} (${o.error})`);
    else if (!o.ok) {
      failed++;
      rt.out(`${o.repoKey}: not assessed: ${o.error}`);
    }
    if (o.oversize) rt.out(`${o.repoKey}: over collect.maxRepoBytes: collected from the API, not a clone`);
    for (const p of o.problems) rt.log.warn("collect problem", { repo: o.repoKey, problem: p });
    rt.log.info("collect", {
      repo: o.repoKey,
      status: o.status,
      reason: o.reason,
      mode: o.mode,
      apiCalls: o.apiCalls,
      notModified: o.apiNotModified,
      gitRequests: o.gitRequests,
      bytes: o.bytesFetched,
      ms: o.durationMs,
    });
  }
  rt.out(`assessed ${outcomes.filter((o) => o.ok).length} of ${outcomes.length} repo(s)`);
  rt.out(summaryLine(outcomes, elapsedMs));
  return failed ? 1 : 0;
}

/**
 * Discover + assess one checkout on disk (`footing assess <path>`, and the first step of `judge` and `propose`): a
 * `local` connection keyed by the path, no tokens, no config.
 */
export async function assessPath(
  rt: Runtime,
  path: string,
  opts: Pick<AssessOptions, "force" | "rejudge">,
): Promise<{ code: number; connectionId: string }> {
  const t0 = performance.now();
  const abs = resolve(path);
  const id = `local-${createHash("sha256").update(abs).digest("hex").slice(0, 8)}`;
  const connection = connectionFromSeed(rt, {
    id,
    kind: "local",
    role: "reader",
    enabled: true,
    config: { path: abs },
    credentialRef: null,
  });
  await rt.store.tx((u) => u.connections.upsert(connection));
  const d = await discoverConnection(rt, connection);
  if (d.error) {
    rt.out(`${abs}: ${d.error}`);
    return { code: 1, connectionId: id };
  }
  const packs = await loadPacks(rt);
  const code = printOutcomes(rt, await assessRepos(rt, packs, { ...opts, connectionId: id }), performance.now() - t0);
  return { code, connectionId: id };
}
