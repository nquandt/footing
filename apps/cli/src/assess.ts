import { FACT_CATALOG_VERSION, stampFacts, validateFactValue } from "@footing/analyzers";
import { teamMatcher, teamPackIds } from "@footing/config";
import { type Assessment, type Connection, type Fact, newId, type Repository, type Snapshot } from "@footing/domain";
import { countingHttpClient } from "@footing/http-fetch";
import type { CollectJobRecord, GitRemote, RemoteHead, RepoRef, UnitOfWork } from "@footing/ports";
import { isBudgetExhausted } from "@footing/ports";
import { inProcessQueue } from "@footing/queue-inprocess";
import {
  ENGINE_VERSION,
  evaluatePack,
  judgmentRequests,
  packCapturePatterns,
  packCollectInputs,
  packContentProbes,
  packHistoryWindowDays,
  packPathPatterns,
  packRequiredFacts,
  probeKey,
  type RecordedJudgment,
  type RulePack,
  recordSuggestions,
} from "@footing/rules";
import {
  type ChangeDecision,
  type CloneCounts,
  chooseMode,
  collectFromApi,
  collectFromClone,
  decideCollect,
  discoveryFacts,
  headDecision,
} from "./collect.ts";
import { connectorModules } from "./registry.ts";
import { createConnector, type Runtime } from "./runtime.ts";

export type OutcomeStatus = "collected" | "skipped" | "deferred" | "failed";

export interface AssessOutcome {
  repoKey: string;
  /** Assessed: collected, or skipped (unchanged) and evaluated again on the stored facts. */
  ok: boolean;
  status: OutcomeStatus;
  /** Why it was collected (new, pushed, head_changed, missing_facts, refresh, forced, …) or skipped. */
  reason: string;
  mode: "clone" | "api" | "none";
  /** Over collect.maxRepoBytes: collected from the API instead of a clone (listed for an admin). */
  oversize?: boolean;
  notBefore?: string;
  error?: string;
  problems: string[];
  apiCalls: number;
  apiNotModified: number;
  gitRequests: number;
  bytesFetched: number;
  durationMs: number;
}

export interface AssessOptions {
  connectionId?: string;
  repoKey?: string;
  /** Collect again even when nothing changed. */
  force?: boolean;
  /** Judge again: skip the judgment cache lookup, start a run, and cache the new judgments. */
  rejudge?: boolean;
}

function emptyOutcome(repoKey: string, error?: string): AssessOutcome {
  return {
    repoKey,
    ok: false,
    status: "failed",
    reason: error ? "error" : "",
    mode: "none",
    error,
    problems: [],
    apiCalls: 0,
    apiNotModified: 0,
    gitRequests: 0,
    bytesFetched: 0,
    durationMs: 0,
  };
}

/** Registers the loaded packs as the active versions (local draft "publish"). */
export async function registerPacks(rt: Runtime, packs: RulePack[]): Promise<void> {
  const at = rt.clock.now().toISOString();
  await rt.store.tx(async (u) => {
    for (const p of packs) {
      await u.rulepacks.register({
        packId: p.manifest.metadata.id,
        version: p.manifest.metadata.version,
        digest: p.digest,
        publishedAt: at,
        publishedBy: "local",
        active: true,
      });
    }
  });
}

async function repoRef(rt: Runtime, repo: Repository): Promise<RepoRef> {
  const ns = await rt.store.tx((u) => u.namespaces.get(repo.namespaceId));
  if (!ns) throw new Error(`namespace ${repo.namespaceId} missing for ${repo.key}`);
  return {
    connectionId: repo.connectionId,
    key: repo.key,
    externalId: repo.externalId,
    name: repo.name,
    path: repo.path,
    defaultBranch: repo.defaultBranch,
    namespace: { kind: ns.kind, path: ns.path, externalId: ns.externalId },
  };
}

/**
 * The packs to evaluate for a repo, each with its evaluation: every canonical pack, and the team packs of the teams
 * that own the repo (CODEOWNERS default owners or repo patterns, from the snapshot's facts) as `policy` evaluations,
 * which never change the canonical score (ADR-0020 decision 6, ADR-0015).
 */
export function packsForRepo(
  rt: Pick<Runtime, "loaded">,
  repo: Pick<Repository, "key">,
  facts: Fact[],
  packs: RulePack[],
): Array<{ pack: RulePack; evaluation: Assessment["evaluation"] }> {
  const teams = rt.loaded.config.teams;
  const team = teamPackIds(teams);
  const owners = facts.find((f) => f.key === "codeowners.default_owners")?.value;
  const defaultOwners = Array.isArray(owners) ? owners.filter((o): o is string => typeof o === "string") : [];
  const owning = new Set(teamMatcher(teams)({ key: repo.key, codeowners: { defaultOwners } }));
  const mine = new Set(teams.filter((t) => owning.has(t.id)).flatMap((t) => t.packs));
  return packs.flatMap((pack): Array<{ pack: RulePack; evaluation: Assessment["evaluation"] }> => {
    const id = pack.manifest.metadata.id;
    if (!team.has(id)) return [{ pack, evaluation: "canonical" as const }];
    return mine.has(id) ? [{ pack, evaluation: "policy" as const }] : [];
  });
}

/**
 * Evaluates the packs over a snapshot's facts. `agent-judgment` checks are judged in between: a first evaluation
 * finds the ones that apply (dependencies met, files present), the judge grades them (cache first, then one Agent
 * Plane run per pack that clones the repo at `commitSha`), and the second evaluation reads the recorded judgments.
 * The engine itself never calls a model.
 */
async function assessFacts(
  rt: Runtime,
  repo: Repository,
  snapshotId: string,
  commitSha: string | null,
  facts: Fact[],
  packs: RulePack[],
  rejudge = false,
) {
  const now = rt.clock.now();
  return Promise.all(
    packsForRepo(rt, repo, facts, packs).map(async ({ pack, evaluation: kind }) => {
      const first = evaluatePack(pack, facts, { now });
      const requests = judgmentRequests(pack, facts, first);
      let evaluation = first;
      if (requests.length > 0) {
        const judge = await rt.judge();
        // The judge gets the files' paths and hashes only: the agent reads the files in its own clone at the commit.
        const judgments: Record<string, RecordedJudgment> = await judge.judge(
          {
            pack: { id: pack.manifest.metadata.id, version: pack.manifest.metadata.version },
            repo: { url: repo.url, branch: repo.defaultBranch, ref: commitSha },
            checks: requests.map((r) => ({ ...r, files: r.files.map((f) => ({ path: f.path, sha256: f.sha256 })) })),
            context: { repoId: repo.id, correlationId: snapshotId },
          },
          { skipCache: rejudge },
        );
        evaluation = evaluatePack(pack, facts, { now, judgments });
      }
      return assessmentOf(repo, snapshotId, pack, evaluation, now, kind);
    }),
  );
}

function assessmentOf(
  repo: Repository,
  snapshotId: string,
  pack: RulePack,
  evaluation: ReturnType<typeof evaluatePack>,
  now: Date,
  kind: Assessment["evaluation"],
) {
  const assessment: Assessment = {
    id: newId("asmt"),
    repoId: repo.id,
    snapshotId,
    packId: pack.manifest.metadata.id,
    packVersion: pack.manifest.metadata.version,
    engineVersion: ENGINE_VERSION,
    evaluation: kind,
    policyDigest: null,
    level: evaluation.level,
    levelState: evaluation.levelState,
    summary: evaluation.summary,
    createdAt: now.toISOString(),
  };
  return { assessment, results: evaluation.results.map((r) => ({ ...r, assessmentId: assessment.id })) };
}

/**
 * assessment.md step 5: the repo's suggestions from the checks with a topic, in the same unit of work. Only canonical
 * assessments make suggestions; a team pack's results are the team's view (not built yet: its suggestions).
 */
async function suggest(
  u: UnitOfWork,
  rt: Runtime,
  repo: Repository,
  all: Awaited<ReturnType<typeof assessFacts>>,
  packs: RulePack[],
) {
  const assessments = all.filter((a) => a.assessment.evaluation === "canonical");
  const first = assessments[0];
  if (!first) return;
  const canonical = new Set(assessments.map((a) => a.assessment.packId));
  await recordSuggestions(u, {
    repoId: repo.id,
    assessmentId: first.assessment.id,
    packs: packs.filter((p) => canonical.has(p.manifest.metadata.id)),
    results: assessments.flatMap((a) => a.results),
    now: rt.clock.now(),
  });
}

type Slot = <T>(fn: () => Promise<T>) => Promise<T>;

/** Limit on work in flight; used for clones per connection (ADR-0019 decision 4: git has its own limit). */
function semaphore(max: number): Slot {
  let active = 0;
  const waiters: Array<() => void> = [];
  return async (fn) => {
    while (active >= max) await new Promise<void>((r) => waiters.push(r));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      waiters.shift()?.();
    }
  };
}

/**
 * One collect job: decide whether the repo changed (ADR-0019 decision 3), collect from a clone or the
 * API, and assess. An unchanged repo is not collected; its stored facts are assessed again (no network).
 * A spent budget defers the job with a not-before time. Every job is recorded with its counts.
 */
export async function collectAndAssess(
  rt: Runtime,
  repo: Repository,
  connection: Connection,
  packs: RulePack[],
  opts: { force?: boolean; rejudge?: boolean; cloneSlot?: Slot } = {},
): Promise<AssessOutcome> {
  const t0 = performance.now();
  const startedAt = rt.clock.now().toISOString();
  const cfg = rt.loaded.config.collect;
  const http = countingHttpClient(rt.connectionHttp(connection.id));
  const counts: CloneCounts = { gitRequests: 0, bytes: 0 };
  const outcome = emptyOutcome(repo.key);
  let headSha: string | null = null;

  try {
    const connector = createConnector(rt, connection, http);
    const ref = await repoRef(rt, repo);
    const { snapshot, storedFacts, lastJob } = await rt.store.tx(async (u) => {
      const snapshot = await u.snapshots.latestForRepo(repo.id);
      return {
        snapshot,
        storedFacts: snapshot ? await u.snapshots.facts(snapshot.id) : [],
        lastJob: await u.collectJobs.lastCollected(repo.id),
      };
    });

    // Change detection: no API calls, at most one `git ls-remote`.
    let decision: ChangeDecision = decideCollect({
      repoKey: repo.key,
      now: rt.clock.now(),
      force: Boolean(opts.force),
      refreshDays: cfg.refreshDays,
      snapshot: snapshot
        ? { ...snapshot, factKeys: storedFacts.map((f) => f.key), inputs: collectedInputs(storedFacts) }
        : null,
      requiredInputs: packs.flatMap(packCollectInputs),
      factCatalogVersion: FACT_CATALOG_VERSION,
      requiredFacts: packs.flatMap(packRequiredFacts),
      pushedAt: repo.pushedAt,
      lastPushedAt: lastJob ? lastJob.pushedAt : undefined,
      canCheckHead: cfg.mode === "clone" && Boolean(connector.clone),
    });
    let remote: GitRemote | null = null;
    let head: RemoteHead | null = null;
    const ensureRemote = async (): Promise<GitRemote> => {
      if (!connector.clone) throw new Error(`connection ${connection.id} has no clone capability`);
      remote ??= await connector.clone.cloneSpec(ref, { ttlSeconds: 3600 });
      return remote;
    };
    const remoteHead = async (): Promise<RemoteHead> => {
      if (!head) {
        head = await rt.git.lsRemoteHead(await ensureRemote(), repo.defaultBranch);
        counts.gitRequests++;
      }
      return head;
    };
    if (decision.action === "check_head") decision = headDecision(snapshot?.commitSha ?? null, await remoteHead());

    if (decision.action === "skip" && snapshot) {
      outcome.status = "skipped";
      outcome.reason = decision.reason;
      headSha = snapshot.commitSha;
      const assessments = await assessFacts(
        rt,
        repo,
        snapshot.id,
        snapshot.commitSha,
        storedFacts,
        packs,
        Boolean(opts.rejudge),
      );
      await rt.store.tx(async (u) => {
        for (const a of assessments) await u.assessments.create(a.assessment, a.results);
        await suggest(u, rt, repo, assessments, packs);
      });
      outcome.ok = true;
      return outcome;
    }
    outcome.reason = decision.action === "collect" ? decision.reason : "new";

    const module = connectorModules[connection.kind];
    const collectedAt = rt.clock.now().toISOString();
    const platformSource = `connector:${connection.kind}@${module?.version ?? "0.0.0"}`;
    const choice = chooseMode(repo, connector, cfg);
    // Clone mode: the platform facts come from the discovery record, and the last commit from the clone,
    // so collecting a repo makes no API call (ADR-0019). The API path asks the connector.
    const rawPlatformFacts =
      choice.mode === "clone" ? discoveryFacts(repo, connection.kind) : await connector.collectPlatformFacts(ref);
    const platformFacts = stampFacts(rawPlatformFacts, platformSource, collectedAt).filter((f) => {
      const p = validateFactValue(f.key, f.value, f.confidence);
      if (p) outcome.problems.push(`${platformSource}: ${p}`);
      return !p;
    });

    const patterns = packs.flatMap(packPathPatterns);
    const probes = packs.flatMap(packContentProbes).map((p) => ({ ...p, key: probeKey(p) }));
    const captures = [...new Set(packs.flatMap(packCapturePatterns))];
    outcome.mode = choice.mode;
    outcome.oversize = choice.oversize;
    let collected: Awaited<ReturnType<typeof collectFromApi>>;
    if (choice.mode === "clone") {
      const windows = packs.map(packHistoryWindowDays).filter((d): d is number => d !== null);
      const slot = opts.cloneSlot ?? ((fn) => fn());
      collected = await slot(async () =>
        collectFromClone({
          git: rt.git,
          remote: await ensureRemote(),
          head: await remoteHead(),
          blobLimitBytes: cfg.blobLimitBytes,
          historyWindowDays: windows.length > 0 ? Math.max(...windows) : null,
          baseFacts: platformFacts,
          patterns,
          probes,
          captures,
          clock: rt.clock,
          counts,
          log: rt.log,
        }),
      );
    } else {
      collected = await collectFromApi({
        connector,
        repo: ref,
        ref: repo.defaultBranch ?? "HEAD",
        baseFacts: platformFacts,
        patterns,
        probes,
        captures,
        clock: rt.clock,
      });
    }
    outcome.problems.push(...collected.problems);

    const facts: Fact[] = collected.facts;
    const sha = facts.find((f) => f.key === "git.default_branch.head_sha")?.value;
    headSha = typeof sha === "string" ? sha : null;
    const snap: Snapshot = {
      id: newId("snap"),
      repoId: repo.id,
      commitSha: headSha,
      collectedAt,
      factCatalogVersion: FACT_CATALOG_VERSION,
      collectorVersions: {
        [`connector:${connection.kind}`]: module?.version ?? "0.0.0",
        ...collected.collectorVersions,
      },
      status: "complete",
    };
    const assessments = await assessFacts(rt, repo, snap.id, headSha, facts, packs, Boolean(opts.rejudge));
    await rt.store.tx(async (u) => {
      await u.snapshots.create(snap, facts);
      for (const a of assessments) await u.assessments.create(a.assessment, a.results);
      await suggest(u, rt, repo, assessments, packs);
    });
    outcome.status = "collected";
    outcome.ok = true;
  } catch (err) {
    if (isBudgetExhausted(err)) {
      outcome.status = "deferred";
      outcome.notBefore = err.notBefore.toISOString();
    } else {
      outcome.status = "failed";
    }
    outcome.error = err instanceof Error ? err.message : String(err);
  } finally {
    outcome.apiCalls = http.counts.calls;
    outcome.apiNotModified = http.counts.notModified;
    outcome.gitRequests = counts.gitRequests;
    outcome.bytesFetched = counts.bytes;
    outcome.durationMs = Math.round(performance.now() - t0);
    const job: CollectJobRecord = {
      id: newId("job"),
      repoId: repo.id,
      connectionId: connection.id,
      startedAt,
      finishedAt: rt.clock.now().toISOString(),
      status: outcome.status,
      reason: outcome.reason || (outcome.status === "deferred" ? "budget" : "error"),
      mode: outcome.mode,
      apiCalls: outcome.apiCalls,
      apiNotModified: outcome.apiNotModified,
      gitRequests: outcome.gitRequests,
      bytesFetched: outcome.bytesFetched,
      durationMs: outcome.durationMs,
      pushedAt: repo.pushedAt,
      headSha,
      notBefore: outcome.notBefore ?? null,
      error: outcome.error ?? null,
    };
    await rt.store
      .tx((u) => u.collectJobs.create(job))
      .catch((e) => rt.log.warn("collect job not recorded", { repo: repo.key, error: String(e) }));
  }
  return outcome;
}

/** Runs collect + assess for the selected repos through the in-process queue. */
export async function assessRepos(
  rt: Runtime,
  packs: RulePack[],
  filter: AssessOptions = {},
): Promise<AssessOutcome[]> {
  await registerPacks(rt, packs);
  const { connections, repos } = await rt.store.tx(async (u) => ({
    connections: new Map((await u.connections.list()).map((c) => [c.id, c])),
    repos: await u.repos.list(filter.connectionId ? { connectionId: filter.connectionId } : {}),
  }));
  const selected = repos.filter((r) => !filter.repoKey || r.key === filter.repoKey || r.path === filter.repoKey);
  const outcomes = new Map<string, AssessOutcome>();
  const cloneSlots = new Map<string, Slot>();

  const queue = inProcessQueue();
  const stop = queue.consume(
    async (job) => {
      const repo = job.payload as Repository;
      const connection = connections.get(repo.connectionId);
      if (!connection)
        return void outcomes.set(repo.id, emptyOutcome(repo.key, `connection ${repo.connectionId} not found`));
      if (!connection.enabled) {
        return void outcomes.set(repo.id, emptyOutcome(repo.key, `connection ${connection.id} is disabled`));
      }
      let slot = cloneSlots.get(connection.id);
      if (!slot) {
        slot = semaphore(rt.loaded.config.collect.concurrentClones);
        cloneSlots.set(connection.id, slot);
      }
      outcomes.set(
        repo.id,
        await collectAndAssess(rt, repo, connection, packs, {
          force: filter.force,
          rejudge: filter.rejudge,
          cloneSlot: slot,
        }),
      );
    },
    { concurrency: rt.loaded.config.queue.concurrency },
  );
  for (const repo of selected)
    await queue.enqueue({ kind: "collect-assess", payload: repo, dedupeKey: `collect-assess:${repo.id}` });
  await queue.drain();
  stop();
  return selected.map((r) => outcomes.get(r.id) ?? emptyOutcome(r.key, "not run"));
}

/** The counts line of ADR-0019 decision 7. */
export function summaryLine(outcomes: AssessOutcome[], elapsedMs: number): string {
  const n = (s: OutcomeStatus) => outcomes.filter((o) => o.status === s).length;
  const sum = (k: "apiCalls" | "apiNotModified" | "gitRequests" | "bytesFetched") =>
    outcomes.reduce((a, o) => a + o[k], 0);
  const mb = (sum("bytesFetched") / 1024 / 1024).toFixed(1);
  return (
    `summary: ${n("collected")} assessed, ${n("skipped")} skipped (unchanged), ${n("deferred")} deferred, ` +
    `${n("failed")} failed · API calls ${sum("apiCalls")} (304: ${sum("apiNotModified")}) · ` +
    `git requests ${sum("gitRequests")} · ${mb} MB · ${(elapsedMs / 1000).toFixed(1)} s`
  );
}

/** The file patterns and probes a stored snapshot covers (see packCollectInputs). */
export function collectedInputs(facts: Fact[]): string[] {
  const keys = (k: string) => {
    const v = facts.find((f) => f.key === k)?.value;
    return v && typeof v === "object" ? Object.keys(v) : [];
  };
  return [...keys("files.present").map((p) => `path:${p}`), ...keys("files.content_probes").map((p) => `probe:${p}`)];
}
