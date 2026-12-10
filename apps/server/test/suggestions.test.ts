import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import type { SuggestionDto, SuggestionListResponse } from "@footing/api-contract";
import { type Fact, newId } from "@footing/domain";
import { devIdentityProvider } from "@footing/identity-dev";
import type { Store } from "@footing/ports";
import { ENGINE_VERSION, evaluatePack, loadRulePackDir, recordSuggestions } from "@footing/rules";
import { openSqliteStore } from "@footing/store-sqlite";
import { createApp } from "../src/app.ts";

const pack = await loadRulePackDir(fileURLToPath(new URL("../../../rulepacks/footing-core", import.meta.url)));
const DAY = 86_400_000;
const T1 = new Date("2026-12-08T10:00:00.000Z");

async function seeded(): Promise<{ store: Store; api: string; web: string }> {
  const store = openSqliteStore(":memory:");
  const ids = await store.tx(async (u) => {
    await u.connections.upsert({
      id: "gh-contoso",
      kind: "github",
      displayName: "GitHub · contoso",
      host: "github.com",
      scope: "contoso",
      config: {},
      credentialRef: null,
      role: "reader",
      enabled: true,
    });
    const ns = await u.namespaces.upsert({ connectionId: "gh-contoso", kind: "org", path: "contoso", externalId: "O" });
    const out: string[] = [];
    for (const name of ["api", "web"]) {
      const r = await u.repos.upsert(
        {
          key: `github:github.com/contoso/${name}`,
          externalId: name,
          connectionId: "gh-contoso",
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
        },
        "2026-12-01T00:00:00Z",
      );
      out.push(r.id);
    }
    return out;
  });
  return { store, api: ids[0] as string, web: ids[1] as string };
}

/** Assess a repo the way `footing assess` does: write the assessment, then derive its suggestions. */
async function assess(store: Store, repoId: string, at: Date, files: { agents: boolean; codeowners: boolean }) {
  const iso = at.toISOString();
  const facts: Fact[] = [
    { key: "repo.archived", value: false, source: "connector:test@0", observedAt: iso, confidence: "exact" },
    {
      key: "files.present",
      value: files.agents
        ? { "AGENTS.md": ["AGENTS.md"], "**/AGENTS.md": ["AGENTS.md"] }
        : { "AGENTS.md": [], "**/AGENTS.md": [] },
      source: "analyzer:files@0",
      observedAt: iso,
      confidence: "exact",
    },
    { key: "git.default_branch.last_commit_at", value: iso, source: "collector:git@0", observedAt: iso },
    {
      key: "codeowners.path",
      value: files.codeowners ? ".github/CODEOWNERS" : null,
      source: "analyzer:codeowners@0",
      observedAt: iso,
    },
    {
      key: "codeowners.default_owners",
      value: files.codeowners ? ["@contoso/core"] : [],
      source: "analyzer:codeowners@0",
      observedAt: iso,
    },
    { key: "codeowners.errors", value: [], source: "analyzer:codeowners@0", observedAt: iso },
  ];
  const ev = evaluatePack(pack, facts, { now: at });
  const snapId = newId("snap");
  const asmtId = newId("asmt");
  const results = ev.results.map((r) => ({ ...r, assessmentId: asmtId }));
  await store.tx(async (u) => {
    await u.snapshots.create(
      {
        id: snapId,
        repoId,
        commitSha: null,
        collectedAt: iso,
        factCatalogVersion: "0",
        collectorVersions: {},
        status: "complete",
      },
      facts,
    );
    await u.assessments.create(
      {
        id: asmtId,
        repoId,
        snapshotId: snapId,
        packId: pack.manifest.metadata.id,
        packVersion: pack.manifest.metadata.version,
        engineVersion: ENGINE_VERSION,
        evaluation: "canonical",
        policyDigest: null,
        level: ev.level,
        levelState: ev.levelState,
        summary: ev.summary,
        createdAt: iso,
      },
      results,
    );
    await recordSuggestions(u, { repoId, assessmentId: asmtId, packs: [pack], results, now: at });
  });
  return asmtId;
}

const identity = devIdentityProvider({ userId: "lead", displayName: "Lead" }, {}, [
  { userId: "ada", displayName: "Ada", roles: ["viewer", "contributor"] },
  { userId: "val", displayName: "Val", roles: ["viewer"] },
]);
const as = (user: string, init: RequestInit = {}) => ({
  ...init,
  headers: { cookie: `footing_dev_user=${user}`, "content-type": "application/json", ...(init.headers ?? {}) },
});

async function setup() {
  const seed = await seeded();
  let now = T1;
  const app = createApp({ store: seed.store, identity, packs: [pack], now: () => now });
  const asmt = await assess(seed.store, seed.api, T1, { agents: false, codeowners: false });
  await assess(seed.store, seed.web, T1, { agents: true, codeowners: true });
  const call = async (path: string, init?: RequestInit, user = "ada") => {
    const res = await app.request(path, as(user, init));
    return { status: res.status, body: (await res.json()) as unknown };
  };
  const post = (id: string, action: string, body?: unknown, user = "ada") =>
    call(
      `/api/v1/suggestions/${id}:${action}`,
      { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) },
      user,
    );
  const repoList = async (repoId: string, query = "") =>
    ((await call(`/api/v1/repos/${repoId}/suggestions${query}`)).body as SuggestionListResponse).items;
  const find = async (topic: string): Promise<SuggestionDto> => {
    const s = (await repoList(seed.api, "?state=all")).find((x) => x.topicId === topic);
    if (!s) throw new Error(`no suggestion for ${topic}`);
    return s;
  };
  return {
    ...seed,
    asmt,
    call,
    post,
    repoList,
    find,
    setNow: (d: Date) => {
      now = d;
    },
  };
}

describe("suggestions from assessments", () => {
  test("failing checks with a topic open one suggestion per (repo, topic)", async () => {
    const t = await setup();
    const topics = (await t.repoList(t.api)).map((s) => s.topicId);
    expect(topics).toContain("agents-md");
    expect(topics).toContain("codeowners");
    expect(new Set(topics).size).toBe(topics.length);
    const agents = await t.find("agents-md");
    expect(agents).toMatchObject({
      repoKey: "github:github.com/contoso/api",
      repoName: "api",
      state: "open",
      firstSeenAssessmentId: t.asmt,
      actions: ["snooze", "wont-adopt", "assign", "unassign"],
    });
    expect(agents.checkIds.length).toBeGreaterThan(0);
    const web = (await t.repoList(t.web)).map((s) => s.topicId);
    expect(web).not.toContain("agents-md");
    expect(web).not.toContain("codeowners");
    const events = await t.store.tx((u) => u.audit.list({ target: agents.id }));
    expect(events.map((e) => [e.actor, e.action, e.data.from, e.data.to])).toEqual([
      ["footing", "suggestion.state", null, "open"],
    ]);
  });

  test("passing resolves an open suggestion; failing again opens the same one", async () => {
    const t = await setup();
    // agents-md stays open: with AGENTS.md present its judged check reads unknown here (no model), and unknown
    // changes no state.
    const id = (await t.find("codeowners")).id;
    await assess(t.store, t.api, new Date(T1.getTime() + DAY), { agents: false, codeowners: true });
    expect(await t.find("codeowners")).toMatchObject({
      id,
      state: "resolved",
      stateReason: "checks_pass",
      actions: [],
    });
    expect((await t.find("agents-md")).state).toBe("open");
    expect((await t.repoList(t.api)).map((s) => s.topicId)).not.toContain("codeowners");
    await assess(t.store, t.api, new Date(T1.getTime() + 2 * DAY), { agents: false, codeowners: false });
    expect(await t.find("codeowners")).toMatchObject({ id, state: "open", firstSeenAssessmentId: t.asmt });
  });

  test("won't adopt survives later assessments; reopen brings it back", async () => {
    const t = await setup();
    const id = (await t.find("codeowners")).id;
    const w = await t.post(id, "wont-adopt", { reason: "  Owned by the platform team's monorepo rules  " });
    expect(w.status).toBe(200);
    expect(w.body).toMatchObject({
      state: "wont_adopt",
      stateReason: "Owned by the platform team's monorepo rules",
      actions: ["reopen", "assign", "unassign"],
    });
    await assess(t.store, t.api, new Date(T1.getTime() + DAY), { agents: false, codeowners: false });
    expect((await t.find("codeowners")).state).toBe("wont_adopt");
    await assess(t.store, t.api, new Date(T1.getTime() + 2 * DAY), { agents: false, codeowners: true });
    expect((await t.find("codeowners")).state).toBe("wont_adopt");
    const r = await t.post(id, "reopen");
    expect(r.body).toMatchObject({ state: "open", stateReason: null });
    const events = await t.store.tx((u) => u.audit.list({ target: id }));
    expect(events.map((e) => [e.actor, e.action, e.data.from, e.data.to])).toEqual([
      ["ada", "suggestion.reopen", "wont_adopt", "open"],
      ["ada", "suggestion.wont-adopt", "open", "wont_adopt"],
      ["footing", "suggestion.state", null, "open"],
    ]);
  });
});

describe("suggestion endpoints", () => {
  test("snooze until a date; it reads open once the date passes", async () => {
    const t = await setup();
    const id = (await t.find("agents-md")).id;
    const s = await t.post(id, "snooze", { until: "2026-12-15", reason: "after the release" });
    expect(s.status).toBe(200);
    expect(s.body).toMatchObject({
      state: "snoozed",
      snoozedUntil: "2026-12-15T00:00:00.000Z",
      stateReason: "after the release",
    });
    expect((await t.repoList(t.api, "?state=open")).map((x) => x.id)).not.toContain(id);
    expect((await t.repoList(t.api, "?state=snoozed")).map((x) => x.id)).toEqual([id]);
    t.setNow(new Date("2026-12-15T00:00:01Z"));
    expect((await t.repoList(t.api, "?state=open")).map((x) => x.id)).toContain(id);
    expect((await t.find("agents-md")).snoozedUntil).toBeNull();
  });

  test("bad bodies are 400; a move the state does not allow is 409; unknown is 404", async () => {
    const t = await setup();
    const id = (await t.find("agents-md")).id;
    expect((await t.post(id, "wont-adopt", { reason: " " })).status).toBe(400);
    expect((await t.post(id, "wont-adopt")).status).toBe(400);
    expect((await t.post(id, "snooze", { until: "next week" })).status).toBe(400);
    expect((await t.post(id, "snooze", { until: "2026-12-01" })).body).toMatchObject({
      status: 409,
      detail: expect.stringContaining("future"),
    });
    expect((await t.call(`/api/v1/suggestions/${id}:snooze`, { method: "POST", body: "{nope" })).status).toBe(400);
    expect((await t.post(id, "reopen")).body).toMatchObject({
      status: 409,
      detail: "cannot reopen a suggestion that is open",
    });
    expect((await t.post("sug_nope", "reopen")).status).toBe(404);
    expect((await t.post(id, "delete")).status).toBe(404);
    expect((await t.call(`/api/v1/suggestions/${id}`, { method: "POST" })).status).toBe(404);
    expect((await t.call("/api/v1/repos/repo_nope/suggestions")).status).toBe(404);
    expect((await t.call(`/api/v1/repos/${t.api}/suggestions?state=sleeping`)).status).toBe(400);
    // nothing failed was written
    expect((await t.store.tx((u) => u.audit.list({ target: id }))).map((e) => e.action)).toEqual(["suggestion.state"]);
  });

  test("viewers read, contributors change", async () => {
    const t = await setup();
    const id = (await t.find("agents-md")).id;
    expect((await t.call(`/api/v1/repos/${t.api}/suggestions`, undefined, "val")).status).toBe(200);
    expect((await t.post(id, "wont-adopt", { reason: "no" }, "val")).status).toBe(403);
    expect((await t.find("agents-md")).state).toBe("open");
  });

  test("assign defaults to the caller; another person by id; unassign", async () => {
    const t = await setup();
    const id = (await t.find("agents-md")).id;
    expect((await t.post(id, "assign")).body).toMatchObject({ assigneeId: "ada", state: "open" });
    expect((await t.post(id, "assign", { userId: "lead" })).body).toMatchObject({ assigneeId: "lead" });
    expect((await t.post(id, "unassign")).body).toMatchObject({ assigneeId: null });
    const events = await t.store.tx((u) => u.audit.list({ target: id }));
    expect(events[1]?.data).toMatchObject({ userId: "lead", from: "open", to: "open" });
  });

  test("GET /api/v1/suggestions across repos, by topic, state and repo", async () => {
    const t = await setup();
    const all = (await t.call("/api/v1/suggestions")).body as SuggestionListResponse;
    expect(all.items.every((s) => s.state === "open")).toBe(true);
    expect(new Set(all.items.map((s) => s.repoId)).has(t.api)).toBe(true);
    const byTopic = (await t.call("/api/v1/suggestions?topic=agents-md")).body as SuggestionListResponse;
    expect(byTopic.items.map((s) => s.repoName)).toEqual(["api"]);
    const id = byTopic.items[0]?.id as string;
    await t.post(id, "wont-adopt", { reason: "generated" });
    const aside = (await t.call("/api/v1/suggestions?state=snoozed,wont_adopt,declined"))
      .body as SuggestionListResponse;
    expect(aside.items.map((s) => [s.id, s.stateReason])).toEqual([[id, "generated"]]);
    const mine = (await t.call(`/api/v1/suggestions?repo=${t.web}`)).body as SuggestionListResponse;
    expect(mine.items.every((s) => s.repoId === t.web)).toBe(true);
  });
});
