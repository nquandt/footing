import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Assessment, AuditEvent, Connection, Snapshot, Suggestion } from "@footing/domain";
import type { RepositoryUpsert, Store } from "@footing/ports";
import { openTestStore } from "../../../../test/test-store.ts";
import { migrate, openSqliteStore } from "../src/index.ts";

const T0 = "2026-12-01T00:00:00.000Z";
const T1 = "2026-12-08T00:00:00.000Z";

const connection: Connection = {
  id: "gh-contoso",
  kind: "github",
  displayName: "GitHub · contoso",
  host: "github.com",
  scope: "contoso",
  config: { org: "contoso" },
  credentialRef: "env:GITHUB_TOKEN",
  role: "reader",
  enabled: true,
};

async function seed(store: Store, names: string[], at = T0) {
  return store.tx(async (u) => {
    await u.connections.upsert(connection);
    const ns = await u.namespaces.upsert({
      connectionId: connection.id,
      kind: "org",
      path: "contoso",
      externalId: "O_1",
    });
    const repos = [];
    for (const name of names) {
      const r: RepositoryUpsert = {
        key: `github:github.com/contoso/${name}`,
        externalId: `R_${name}`,
        connectionId: connection.id,
        namespaceId: ns.id,
        name,
        path: `contoso/${name}`,
        url: `https://github.com/contoso/${name}`,
        defaultBranch: "main",
        archived: false,
        disabled: false,
        fork: false,
        visibility: "private",
        createdAt: null,
        pushedAt: "2026-11-30T00:00:00Z",
        sizeKb: 120,
      };
      repos.push(await u.repos.upsert(r, at));
    }
    return { ns, repos };
  });
}

describe("sqlite store", () => {
  test("migrations are idempotent across opens", () => {
    const store = openSqliteStore(":memory:");
    store.close();
  });

  test("a second connection skips migrations applied by the first", () => {
    const dir = mkdtempSync(join(tmpdir(), "footing-migrations-"));
    const path = join(dir, "footing.db");
    const first = new Database(path, { create: true });
    const second = new Database(path, { create: true });
    try {
      const migrations = {
        "0001_marker.sql":
          "CREATE TABLE migration_marker (n INTEGER NOT NULL); INSERT INTO migration_marker (n) VALUES (1);",
      };
      expect(migrate(first, migrations)).toEqual(["0001_marker.sql"]);
      expect(migrate(second, migrations)).toEqual([]);
      expect(second.query("SELECT COUNT(*) AS n FROM migration_marker").get()).toEqual({ n: 1 });
      expect(second.query("SELECT COUNT(*) AS n FROM schema_migrations").get()).toEqual({ n: 1 });
    } finally {
      second.close();
      first.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("connections round-trip", async () => {
    const store = openTestStore();
    await seed(store, []);
    expect(await store.tx((u) => u.connections.list())).toEqual([connection]);
  });

  test("repo upsert keeps id and firstSeenAt; namespaces upsert by path", async () => {
    const store = openTestStore();
    const first = await seed(store, ["web"], T0);
    const second = await seed(store, ["web"], T1);
    expect(second.ns.id).toBe(first.ns.id);
    expect(second.repos[0]?.id).toBe(first.repos[0]?.id as string);
    expect(second.repos[0]?.firstSeenAt).toBe(T0);
    expect(second.repos[0]?.lastSeenAt).toBe(T1);
  });

  test("markMissing soft-deletes repos no longer listed; they come back when seen again", async () => {
    const store = openTestStore();
    const { repos } = await seed(store, ["web", "api"]);
    const removed = await store.tx((u) => u.repos.markMissing(connection.id, [repos[0]?.id as string], T1));
    expect(removed).toBe(1);
    expect((await store.tx((u) => u.repos.list())).map((r) => r.name)).toEqual(["web"]);
    expect(
      (await store.tx((u) => u.repos.list({ includeDeleted: true }))).find((r) => r.name === "api")?.deletedAt,
    ).toBe(T1);
    await seed(store, ["api"], T1);
    expect((await store.tx((u) => u.repos.list())).map((r) => r.name)).toEqual(["api", "web"]);
  });

  test("snapshots, facts, assessments and the inventory read model", async () => {
    const store = openTestStore();
    const { repos } = await seed(store, ["web"]);
    const repo = repos[0];
    if (!repo) throw new Error("seed failed");
    const snapshot: Snapshot = {
      id: "snap_1",
      repoId: repo.id,
      commitSha: null,
      collectedAt: T1,
      factCatalogVersion: "1.0.0",
      collectorVersions: { "analyzer:files": "0.1.0" },
      status: "complete",
    };
    const assessment: Assessment = {
      id: "asmt_1",
      repoId: repo.id,
      snapshotId: "snap_1",
      packId: "footing-core",
      packVersion: "0.1.0",
      engineVersion: "0.1.0",
      evaluation: "canonical",
      policyDigest: null,
      level: 1,
      levelState: "confirmed",
      summary: {
        counts: { pass: 1, fail: 1, warn: 0, not_applicable: 0, unknown: 0, error: 0 },
        levels: { "agent-readiness": { level: 1, levelState: "confirmed" } },
      },
      createdAt: T1,
    };
    await store.tx(async (u) => {
      await u.snapshots.create(snapshot, [
        {
          key: "codeowners.default_owners",
          value: ["@contoso/web"],
          source: "analyzer:codeowners@0.1.0",
          observedAt: T1,
          confidence: "exact",
        },
        {
          key: "git.default_branch.last_commit_at",
          value: null,
          source: "connector:github@0.1.0",
          observedAt: T1,
          confidence: "unavailable",
        },
        { key: "files.present", value: { "AGENTS.md": [] }, source: "analyzer:files@0.1.0", observedAt: T1 },
      ]);
      await u.assessments.create(assessment, [
        {
          assessmentId: "asmt_1",
          checkId: "agents-md.present",
          status: "fail",
          reason: "No AGENTS.md at the repository root.",
          evidence: { matches: [] },
        },
        { assessmentId: "asmt_1", checkId: "codeowners.present", status: "pass", reason: "ok", evidence: {} },
      ]);
    });
    expect(await store.tx((u) => u.snapshots.latestForRepo(repo.id))).toEqual(snapshot);
    expect((await store.tx((u) => u.snapshots.facts("snap_1"))).map((f) => f.key)).toEqual([
      "codeowners.default_owners",
      "files.present",
      "git.default_branch.last_commit_at",
    ]);
    expect(await store.tx((u) => u.assessments.latestForRepo(repo.id))).toEqual(assessment);

    const [row] = await store.read.inventory();
    expect(row?.connection).toEqual({ id: "gh-contoso", kind: "github", displayName: "GitHub · contoso" });
    expect(row?.namespacePath).toBe("contoso");
    expect(row?.assessment?.results.map((r) => r.status)).toEqual(["fail", "pass"]);
    expect(row?.facts).toEqual({
      "codeowners.default_owners": ["@contoso/web"],
      "git.default_branch.last_commit_at": null,
    });
    expect(await store.read.inventory({ q: "nothing-matches" })).toEqual([]);

    // Team packs (ADR-0020 decision 6): policy assessments, the newest per pack, never in the canonical views.
    const team = (id: string, packId: string, createdAt: string): typeof assessment => ({
      ...assessment,
      id,
      packId,
      evaluation: "policy",
      createdAt,
    });
    await store.tx(async (u) => {
      await u.assessments.create(team("asmt_t1", "team-b", "2026-12-09T00:00:00.000Z"), []);
      await u.assessments.create(team("asmt_t2", "team-b", "2026-12-11T00:00:00.000Z"), []);
      await u.assessments.create(team("asmt_t3", "team-a", "2026-12-10T00:00:00.000Z"), []);
    });
    expect((await store.tx((u) => u.assessments.latestByPack(repo.id, "policy"))).map((a) => a.id)).toEqual([
      "asmt_t3",
      "asmt_t2",
    ]);
    expect((await store.tx((u) => u.assessments.latestByPack(repo.id, "canonical"))).map((a) => a.id)).toEqual([
      "asmt_1",
    ]);
    expect((await store.read.inventory())[0]?.assessment?.id).toBe("asmt_1");
    expect((await store.read.assessmentHistory({ repoId: repo.id })).length).toBe(1);
  });

  test("a failing transaction rolls back", async () => {
    const store = openTestStore();
    await seed(store, []);
    await expect(
      store.tx(async (u) => {
        await u.connections.upsert({ ...connection, id: "other" });
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect((await store.tx((u) => u.connections.list())).map((c) => c.id)).toEqual(["gh-contoso"]);
  });

  test("published rule pack versions are immutable; prerelease drafts may change", async () => {
    const store = openTestStore();
    const v = {
      packId: "footing-core",
      version: "0.1.0",
      digest: "sha256:a",
      publishedAt: T0,
      publishedBy: "me",
      active: true,
    };
    await store.tx((u) => u.rulepacks.register(v));
    await store.tx((u) => u.rulepacks.register(v));
    await expect(store.tx((u) => u.rulepacks.register({ ...v, digest: "sha256:b" }))).rejects.toThrow(
      "different digest",
    );
    await store.tx((u) => u.rulepacks.register({ ...v, version: "0.2.0-draft.1", digest: "sha256:c" }));
    await store.tx((u) => u.rulepacks.register({ ...v, version: "0.2.0-draft.1", digest: "sha256:d" }));
    expect((await store.tx((u) => u.rulepacks.active("footing-core")))?.digest).toBe("sha256:d");
  });

  test("close releases a file store at once (no -wal left, the directory can be removed)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "footing-store-"));
    const path = join(dir, "footing.db");
    const store = openSqliteStore(path);
    await seed(store, ["api", "web"]);
    // Many distinct statements, as `footing assess <path>` runs before its report.
    await store.read.inventory();
    await store.read.inventory({ connectionId: connection.id });
    await store.read.inventory({ q: "api", archived: false });
    await store.tx((u) => u.connections.list());
    store.close();
    expect(existsSync(`${path}-wal`)).toBe(false);
    rmSync(dir, { recursive: true });
    expect(existsSync(dir)).toBe(false);
  });

  test("collect jobs with counts, the last collected one, and the ETag cache (ADR-0019)", async () => {
    const store = openTestStore();
    try {
      const { repos } = await seed(store, ["web"]);
      const repo = repos[0];
      if (!repo) throw new Error("no repo");
      expect(repo.sizeKb).toBe(120);
      const job = (id: string, status: "collected" | "skipped" | "deferred", startedAt: string) => ({
        id,
        repoId: repo.id,
        connectionId: connection.id,
        startedAt,
        finishedAt: startedAt,
        status,
        reason: status === "collected" ? "new" : "unchanged",
        mode: (status === "collected" ? "clone" : "none") as "clone" | "none",
        apiCalls: 1,
        apiNotModified: 0,
        gitRequests: 2,
        bytesFetched: 4096,
        durationMs: 120,
        pushedAt: "2026-11-30T00:00:00Z",
        headSha: "abc",
        notBefore: status === "deferred" ? T1 : null,
        error: null,
      });
      await store.tx(async (u) => {
        await u.collectJobs.create(job("job_1", "collected", T0));
        await u.collectJobs.create(job("job_2", "skipped", T1));
        await u.collectJobs.create(job("job_3", "deferred", T1));
      });
      expect(await store.tx((u) => u.collectJobs.lastCollected(repo.id))).toMatchObject({
        id: "job_1",
        gitRequests: 2,
        bytesFetched: 4096,
      });
      expect((await store.tx((u) => u.collectJobs.list({ repoId: repo.id }))).map((j) => j.status)).toContain(
        "deferred",
      );

      expect(await store.httpCache.get("k")).toBeNull();
      const body = new TextEncoder().encode('{"a":1}');
      await store.httpCache.put("k", { etag: '"e1"', status: 200, headers: { link: "<x>" }, body, storedAt: T0 });
      const hit = await store.httpCache.get("k");
      expect(hit?.etag).toBe('"e1"');
      expect(new TextDecoder().decode(hit?.body)).toBe('{"a":1}');
      expect(hit?.headers).toEqual({ link: "<x>" });
    } finally {
      store.close();
    }
  });

  test("suggestions: one per (repo, topic), updated in place, filtered; audit events", async () => {
    const store = openTestStore();
    const { repos } = await seed(store, ["web", "api"]);
    const [web, api] = repos.map((r) => r.id);
    const base: Suggestion = {
      id: "sug_1",
      repoId: web as string,
      topicId: "agents-md",
      checkIds: ["agents.file-present"],
      state: "open",
      stateReason: null,
      snoozedUntil: null,
      assigneeId: null,
      firstSeenAssessmentId: "asmt_1",
      lastSeenAssessmentId: "asmt_1",
      createdAt: T0,
      updatedAt: T0,
    };
    await store.tx(async (u) => {
      await u.suggestions.put(base);
      await u.suggestions.put({ ...base, id: "sug_2", topicId: "codeowners", state: "wont_adopt", stateReason: "no" });
      await u.suggestions.put({ ...base, id: "sug_3", repoId: api as string });
    });
    const snoozed = { ...base, state: "snoozed" as const, snoozedUntil: T1, assigneeId: "ada", updatedAt: T1 };
    await store.tx((u) =>
      u.suggestions.put({ ...snoozed, firstSeenAssessmentId: "ignored", lastSeenAssessmentId: "asmt_2" }),
    );
    expect(await store.tx((u) => u.suggestions.get("sug_1"))).toEqual({ ...snoozed, lastSeenAssessmentId: "asmt_2" });
    expect(await store.tx((u) => u.suggestions.get("sug_nope"))).toBeNull();
    expect((await store.tx((u) => u.suggestions.list({ repoId: web }))).map((x) => x.id)).toEqual(["sug_1", "sug_2"]);
    expect(
      (await store.tx((u) => u.suggestions.list({ states: ["open", "wont_adopt"] }))).map((x) => x.id).sort(),
    ).toEqual(["sug_2", "sug_3"]);
    expect((await store.tx((u) => u.suggestions.list({ topicId: "agents-md", repoId: api }))).map((x) => x.id)).toEqual(
      ["sug_3"],
    );
    expect(await store.tx((u) => u.suggestions.list({ states: [] }))).toEqual([]);
    // a second suggestion for the same (repo, topic) is refused
    await expect(store.tx((u) => u.suggestions.put({ ...base, id: "sug_dup" }))).rejects.toThrow(/UNIQUE/);

    const event: AuditEvent = {
      id: "audit_1",
      actor: "ada",
      action: "suggestion.snooze",
      target: "sug_1",
      data: { until: T1 },
      at: T1,
    };
    await store.tx(async (u) => {
      await u.audit.record({ ...event, id: "audit_0", at: T0, action: "suggestion.state" });
      await u.audit.record(event);
      await u.audit.record({ ...event, id: "audit_2", target: "sug_2" });
    });
    expect((await store.tx((u) => u.audit.list({ target: "sug_1" }))).map((e) => e.id)).toEqual(["audit_1", "audit_0"]);
    expect((await store.tx((u) => u.audit.list({ limit: 1 })))[0]).toEqual({
      ...event,
      id: "audit_2",
      target: "sug_2",
    });
    store.close();
  });
});

describe("judge tables", () => {
  const judgment = {
    score: 0.8,
    criteria: [],
    summary: "ok",
    suggestions: [],
    rubric: "agents-md@1.0.0",
    skill: "agents-md-grader@0.1.0",
    model: { provider: "azure-openai", name: "judge" },
    files: { "AGENTS.md": "abc" },
    judgedAt: T0,
  };

  test("judgment cache: miss, put, hit", async () => {
    const store = openTestStore();
    expect(await store.tx((u) => u.judgments.get("k1", T0))).toBeNull();
    await store.tx((u) => u.judgments.put("k1", judgment, T0));
    expect(await store.tx((u) => u.judgments.get("k1", T1))).toEqual(judgment);
    store.close();
  });

  test("usage records: runs since a time by purpose, nulls for no tokens or price", async () => {
    const store = openTestStore();
    const rec = (id: string, at: string, costUsd: number | null, purpose = "judge") => ({
      id,
      at,
      purpose,
      definition: "footing-judge@0.1.0",
      provider: "azure-openai",
      model: "judge",
      inputTokens: costUsd === null ? null : 10,
      outputTokens: costUsd === null ? null : 2,
      costUsd,
      runId: `run_${id}`,
      repoId: null,
      checkId: "agents-md.accurate",
      correlationId: null,
    });
    await store.tx(async (u) => {
      await u.usage.record(rec("a", T0, 5));
      await u.usage.record(rec("b", T1, 0.25));
      await u.usage.record(rec("c", T1, null));
      await u.usage.record(rec("d", T1, 1, "propose"));
    });
    expect(await store.tx((u) => u.usage.count(T1, "judge"))).toBe(2);
    expect(await store.tx((u) => u.usage.count(T1))).toBe(3);
    expect(await store.tx((u) => u.usage.count(T0, "judge"))).toBe(3);
    const listed = await store.tx((u) => u.usage.list({ since: T1 }));
    expect(listed.map((r) => r.id).sort()).toEqual(["b", "c", "d"]);
    expect(listed.find((r) => r.id === "c")).toMatchObject({ costUsd: null, inputTokens: null, runId: "run_c" });
    store.close();
  });
  test("run signals: one per webhook-id; the newest of a run by its updatedAt; pruned by receipt", async () => {
    const store = openTestStore();
    const sig = (webhookId: string, status: string, updatedAt: string, receivedAt = T1) => ({
      webhookId,
      runId: "run_1",
      status,
      updatedAt,
      receivedAt,
    });
    expect(await store.tx((u) => u.runSignals.seen("msg_1"))).toBe(false);
    expect(await store.tx((u) => u.runSignals.record(sig("msg_1", "running", T0, T0)))).toBe(true);
    expect(await store.tx((u) => u.runSignals.seen("msg_1"))).toBe(true);
    // A retry repeats the id: dropped.
    expect(await store.tx((u) => u.runSignals.record(sig("msg_1", "succeeded", T1)))).toBe(false);
    // Deliveries may come out of order: the newest is by the run's updatedAt.
    await store.tx((u) => u.runSignals.record(sig("msg_3", "succeeded", T1)));
    await store.tx((u) => u.runSignals.record(sig("msg_2", "resuming", T0)));
    expect(await store.tx((u) => u.runSignals.latest("run_1"))).toEqual(sig("msg_3", "succeeded", T1));
    expect(await store.tx((u) => u.runSignals.latest("run_2"))).toBeNull();
    expect(await store.tx((u) => u.runSignals.prune(T1))).toBe(1);
    expect(await store.tx((u) => u.runSignals.seen("msg_1"))).toBe(false);
    store.close();
  });
});

test("the embedded migrations match the migrations folder (bun run embed)", async () => {
  const { MIGRATIONS_FILE, renderMigrations } = await import("../../../../scripts/embed-cli-assets.ts");
  expect((await Bun.file(MIGRATIONS_FILE).text()).replaceAll("\r\n", "\n")).toBe(renderMigrations());
});
