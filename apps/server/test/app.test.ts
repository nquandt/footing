import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import type {
  MeResponse,
  RepoDetail,
  RollupDto,
  RulePackDto,
  TeamDto,
  TopicDto,
  UsageDto,
} from "@footing/api-contract";
import { TeamConfig } from "@footing/config";
import { type Fact, newId } from "@footing/domain";
import { UnavailableError } from "@footing/handoff";
import { devIdentityProvider } from "@footing/identity-dev";
import type { IdentityProvider, Store } from "@footing/ports";
import { ENGINE_VERSION, evaluatePack, loadRulePackDir } from "@footing/rules";
import { StoreUnavailableError } from "@footing/store-libsql";
import { openTestStore } from "../../../test/test-store.ts";
import { createApp, topicWhy } from "../src/app.ts";

const pack = await loadRulePackDir(fileURLToPath(new URL("../../../rulepacks/footing-core", import.meta.url)));

async function seeded() {
  const store = openTestStore();
  await store.tx(async (u) => {
    await u.connections.upsert({
      id: "gh-contoso",
      kind: "github",
      displayName: "GitHub · contoso",
      host: "github.com",
      scope: "contoso",
      config: { org: "contoso" },
      credentialRef: null,
      role: "reader",
      enabled: true,
    });
    const ns = await u.namespaces.upsert({
      connectionId: "gh-contoso",
      kind: "org",
      path: "contoso",
      externalId: "O_1",
    });
    for (const name of ["api", "web", "zz-archived"]) {
      await u.repos.upsert(
        {
          key: `github:github.com/contoso/${name}`,
          externalId: name,
          connectionId: "gh-contoso",
          namespaceId: ns.id,
          name,
          path: `contoso/${name}`,
          url: `https://github.com/contoso/${name}`,
          defaultBranch: "main",
          archived: name === "zz-archived",
          disabled: false,
          fork: false,
          visibility: "private",
          createdAt: null,
          pushedAt: "2026-11-30T00:00:00Z",
        },
        "2026-12-08T00:00:00Z",
      );
    }
  });
  return store;
}

describe("server", () => {
  test("/healthz", async () => {
    const app = createApp({ store: await seeded(), identity: devIdentityProvider({}, {}) });
    expect(await (await app.request("/healthz")).json()).toEqual({ status: "ok", version: "dev" });
  });

  test("GET /v1/version: no sign-in; the version, the API version and what it needs", async () => {
    // No principal is asked for: an identity provider that throws is never called.
    const identity: IdentityProvider = {
      kind: "refuses",
      authenticate: async () => {
        throw new Error("GET /v1/version must not authenticate");
      },
    };
    const version = { version: "0.4.0", api: 1, requires: { agentplane: { version: ">=0.8.0", api: 1 } } };
    const app = createApp({ store: await seeded(), identity, version });
    const answer = await app.request("/v1/version");
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual(version);
    const plain = createApp({ store: await seeded(), identity });
    expect(await (await plain.request("/v1/version")).json()).toEqual({ version: "dev", api: 1, requires: {} });
  });

  test("GET /api/v1/repos lists repos with filters and cursor pagination", async () => {
    const app = createApp({ store: await seeded(), identity: devIdentityProvider({}, {}) });
    const all = (await (await app.request("/api/v1/repos")).json()) as {
      items: Array<{ name: string; assessment: unknown; lastChangedAt: string }>;
      nextCursor: string | null;
    };
    expect(all.items.map((i) => i.name)).toEqual(["api", "web", "zz-archived"]);
    expect(all.items[0]?.assessment).toBeNull();
    expect(all.items[0]?.lastChangedAt).toBe("2026-11-30T00:00:00Z");
    const active = (await (await app.request("/api/v1/repos?archived=false")).json()) as { items: unknown[] };
    expect(active.items).toHaveLength(2);
    const page1 = (await (await app.request("/api/v1/repos?limit=2")).json()) as {
      items: Array<{ name: string }>;
      nextCursor: string;
    };
    expect(page1.items.map((i) => i.name)).toEqual(["api", "web"]);
    const page2 = (await (await app.request(`/api/v1/repos?limit=2&cursor=${page1.nextCursor}`)).json()) as {
      items: Array<{ name: string }>;
      nextCursor: null;
    };
    expect(page2.items.map((i) => i.name)).toEqual(["zz-archived"]);
    expect(page2.nextCursor).toBeNull();
  });

  test("problem+json for bad input, unknown repos and unauthenticated calls", async () => {
    const app = createApp({ store: await seeded(), identity: devIdentityProvider({}, {}) });
    const bad = await app.request("/api/v1/repos?limit=0");
    expect(bad.status).toBe(400);
    expect(bad.headers.get("content-type")).toBe("application/problem+json");
    expect((await app.request("/api/v1/repos/repo_nope")).status).toBe(404);
    const anonymous: IdentityProvider = { kind: "none", authenticate: async () => null };
    expect((await createApp({ store: await seeded(), identity: anonymous }).request("/api/v1/repos")).status).toBe(401);
  });

  test("writer unavailability returns 503 with Retry-After", async () => {
    const store = await seeded();
    store.tx = async () => {
      throw new UnavailableError("this instance is not the writer now", 4);
    };
    const app = createApp({ store, identity: devIdentityProvider({}, {}) });
    const response = await app.request("/api/v1/me/pins/repo_missing", { method: "PUT" });
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("4");
    expect(response.headers.get("content-type")).toBe("application/problem+json");
  });

  test("a sqliteless store that is not reachable now returns 503 with Retry-After", async () => {
    const store = await seeded();
    store.read.inventory = async () => {
      throw new StoreUnavailableError("the database is not available now: ECONNRESET");
    };
    const response = await createApp({ store, identity: devIdentityProvider({}, {}) }).request("/api/v1/repos");
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("1");
  });

  test("GET /api/v1/me returns the dev principal", async () => {
    const app = createApp({ store: await seeded(), identity: devIdentityProvider({ displayName: "Ada" }, {}) });
    expect(await (await app.request("/api/v1/me")).json()).toMatchObject({ displayName: "Ada" });
  });
});

/** Collects and assesses "api" twice (no AGENTS.md, then with one) and records the collect jobs. */
async function assessed(): Promise<{ store: Store; apiId: string }> {
  const store = await seeded();
  const api = await store.tx(async (u) => u.repos.getByKey("github:github.com/contoso/api"));
  const apiId = api?.id ?? "";
  for (const [i, at] of ["2026-12-01T10:00:00.000Z", "2026-12-08T10:00:00.000Z"].entries()) {
    const facts: Fact[] = [
      { key: "repo.archived", value: false, source: "connector:test@0", observedAt: at, confidence: "exact" },
      {
        key: "files.present",
        value:
          i === 0
            ? { "AGENTS.md": [], "**/AGENTS.md": [] }
            : { "AGENTS.md": ["AGENTS.md"], "**/AGENTS.md": ["AGENTS.md"] },
        source: "analyzer:files@0",
        observedAt: at,
        confidence: "exact",
      },
      { key: "git.default_branch.last_commit_at", value: at, source: "collector:git@0", observedAt: at },
      { key: "codeowners.path", value: null, source: "analyzer:codeowners@0", observedAt: at },
    ];
    const ev = evaluatePack(pack, facts, { now: new Date(at) });
    const snapId = newId("snap");
    const asmtId = newId("asmt");
    await store.tx(async (u) => {
      await u.snapshots.create(
        {
          id: snapId,
          repoId: apiId,
          commitSha: `sha${i}`,
          collectedAt: at,
          factCatalogVersion: "0",
          collectorVersions: {},
          status: "complete",
        },
        facts,
      );
      await u.assessments.create(
        {
          id: asmtId,
          repoId: apiId,
          snapshotId: snapId,
          packId: pack.manifest.metadata.id,
          packVersion: pack.manifest.metadata.version,
          engineVersion: ENGINE_VERSION,
          evaluation: "canonical",
          policyDigest: null,
          level: ev.level,
          levelState: ev.levelState,
          summary: ev.summary,
          createdAt: at,
        },
        ev.results.map((r) => ({
          assessmentId: asmtId,
          checkId: r.checkId,
          status: r.status,
          reason: r.reason,
          evidence: r.evidence,
        })),
      );
      await u.collectJobs.create({
        id: newId("job"),
        repoId: apiId,
        connectionId: "gh-contoso",
        startedAt: at,
        finishedAt: at,
        status: "collected",
        reason: i === 0 ? "new" : "head_changed",
        mode: "clone",
        apiCalls: 0,
        apiNotModified: 0,
        gitRequests: 2,
        bytesFetched: 1000,
        durationMs: 50,
        pushedAt: at,
        headSha: `sha${i}`,
        notBefore: null,
        error: null,
      });
    });
  }
  return { store, apiId };
}

describe("lens endpoints", () => {
  const app = async () => {
    const { store, apiId } = await assessed();
    return {
      apiId,
      app: createApp({
        store,
        identity: devIdentityProvider({}, {}),
        packs: [pack],
        now: () => new Date("2026-12-09T00:00:00Z"),
      }),
    };
  };

  test("GET /api/v1/repos/{id}: checks with titles and evidence, facts, history (newest first), jobs", async () => {
    const { app: a, apiId } = await app();
    const r = (await (await a.request(`/api/v1/repos/${apiId}`)).json()) as RepoDetail;
    expect(r.assessment?.level).toBe(1);
    expect(r.snapshot?.commitSha).toBe("sha1");
    const agents = r.checks.find((c) => c.checkId === "agents-md.present");
    expect(agents).toMatchObject({
      status: "pass",
      title: "Agent context file exists",
      category: "agent-readiness",
      level: 1,
      required: true,
      topic: "agents-md",
    });
    expect(agents?.evidence).toBeTruthy();
    expect(r.facts.map((f) => f.key)).toContain("files.present");
    expect(r.history.map((h) => h.level)).toEqual([1, 0]);
    expect(r.jobs.map((j) => j.reason)).toEqual(["head_changed", "new"]);
    expect(r.jobs[0]?.repoKey).toBe("github:github.com/contoso/api");
  });

  test("GET /api/v1/rollups/company: levels, signals, a daily trend to today, pack markers", async () => {
    const { app: a } = await app();
    const r = (await (await a.request("/api/v1/rollups/company")).json()) as RollupDto;
    expect(r.repos).toBe(2);
    expect(r.assessed).toBe(1);
    expect(r.archived).toBe(1);
    expect(r.signals).toMatchObject({ noCodeowners: 1, noAgentsMd: 0, notAssessed: 1 });
    expect(r.trend[0]).toEqual({ date: "2026-12-01", levels: { "0": 1 }, assessed: 1 });
    expect(r.trend.at(-1)).toEqual({ date: "2026-12-09", levels: { "1": 1 }, assessed: 1 });
    expect(r.packMarkers).toEqual([
      { date: "2026-12-01", packId: "footing-core", version: pack.manifest.metadata.version },
    ]);
    const scoped = (await (await a.request("/api/v1/rollups/company?namespace=nope")).json()) as RollupDto;
    expect(scoped.repos).toBe(0);
  });

  test("GET /api/v1/rulepacks and /api/v1/topics/{id}", async () => {
    const { app: a } = await app();
    const packs = (await (await a.request("/api/v1/rulepacks")).json()) as { items: RulePackDto[] };
    expect(packs.items[0]?.checks.map((c) => c.id)).toContain("agents-md.present");
    expect(packs.items[0]?.topics.find((t) => t.id === "agents-md")?.why).toMatch(/Agents stop guessing/);
    // Draftable: proposalPaths and a draft remedy. architecture-docs needs input but lists no paths.
    const draftable = (id: string) => packs.items[0]?.topics.find((t) => t.id === id)?.draftable;
    expect([draftable("agents-md"), draftable("codeowners"), draftable("architecture-docs")]).toEqual([
      true,
      true,
      false,
    ]);
    expect(packs.items[0]?.topics.find((t) => t.id === "codeowners")?.remedy).toBe("draft-with-input");
    const topic = (await (await a.request("/api/v1/topics/agents-md")).json()) as TopicDto;
    expect(topic.body).toContain("## What it is");
    expect((await a.request("/api/v1/topics/nope")).status).toBe(404);
  });

  test("admin: connections show the credential reference only; jobs filter; usage totals", async () => {
    const { app: a } = await app();
    const conns = (await (await a.request("/api/v1/admin/connections")).json()) as {
      items: Array<Record<string, unknown>>;
    };
    expect(conns.items[0]).toMatchObject({
      id: "gh-contoso",
      repos: 3,
      archived: 1,
      lastCollectedAt: "2026-12-08T10:00:00.000Z",
    });
    expect(Object.keys(conns.items[0] ?? {})).not.toContain("config");
    const jobs = (await (await a.request("/api/v1/admin/jobs?status=failed")).json()) as { items: unknown[] };
    expect(jobs.items).toHaveLength(0);
    const usage = (await (await a.request("/api/v1/admin/usage")).json()) as UsageDto;
    expect(usage.totals).toMatchObject({ jobs: 2, apiCalls: 0, gitRequests: 4, bytesFetched: 2000 });
    expect(usage.byDay.map((d) => d.date)).toEqual(["2026-12-08", "2026-12-01"]);
  });

  test("GET /api/v1/migration lists Azure DevOps repos only", async () => {
    const { app: a } = await app();
    expect(await (await a.request("/api/v1/migration")).json()).toEqual({ items: [], projects: [] });
  });
});

test("topicWhy takes the 'Why it helps' section as one line", () => {
  expect(topicWhy("## What it is\n\nA file.\n\n## Why it helps\n\nLine one\nline two.\n\n## Next\nx")).toBe(
    "Line one line two.",
  );
});

describe("people, teams and pins", () => {
  const teams = [
    TeamConfig.parse({ id: "core", name: "Core", repos: ["github:github.com/contoso/api"], targetLevel: 1 }),
    TeamConfig.parse({ id: "web", name: "Web", repos: ["github:*/web"] }),
  ];
  const identity = devIdentityProvider({ displayName: "Admin" }, {}, [
    { userId: "ada", displayName: "Ada", teams: ["core"] },
  ]);
  const as = (user: string) => ({ headers: { cookie: `footing_dev_user=${user}` } });

  test("/me follows the dev user cookie; the default user is an admin", async () => {
    const app = createApp({ store: await seeded(), identity, teams });
    const ada = (await (await app.request("/api/v1/me", as("ada"))).json()) as MeResponse;
    expect(ada.displayName).toBe("Ada");
    expect(ada.isAdmin).toBe(false);
    expect(ada.teams.map((t) => t.id)).toEqual(["core"]);
    expect(ada.devUsers.map((u) => u.userId)).toContain("ada");
    const admin = (await (await app.request("/api/v1/me")).json()) as MeResponse;
    expect(admin.isAdmin).toBe(true);
    expect(admin.teams).toEqual([]);
  });

  test("pins are per person; unknown repos are 404", async () => {
    const app = createApp({ store: await seeded(), identity, teams });
    const repos = (await (await app.request("/api/v1/repos")).json()) as { items: Array<{ id: string; name: string }> };
    const api = repos.items.find((r) => r.name === "api")?.id ?? "";
    expect((await app.request(`/api/v1/me/pins/${api}`, { method: "PUT", ...as("ada") })).status).toBe(204);
    expect((await app.request(`/api/v1/me/pins/${api}`, { method: "PUT", ...as("ada") })).status).toBe(204);
    expect(((await (await app.request("/api/v1/me", as("ada"))).json()) as MeResponse).pins).toEqual([api]);
    expect(((await (await app.request("/api/v1/me")).json()) as MeResponse).pins).toEqual([]);
    expect((await app.request("/api/v1/me/pins/repo_nope", { method: "PUT", ...as("ada") })).status).toBe(404);
    expect((await app.request(`/api/v1/me/pins/${api}`, { method: "DELETE", ...as("ada") })).status).toBe(204);
    expect(((await (await app.request("/api/v1/me", as("ada"))).json()) as MeResponse).pins).toEqual([]);
  });

  test("/teams counts repos; repos carry their teams; rollups filter by team", async () => {
    const app = createApp({ store: await seeded(), identity, teams });
    const list = (await (await app.request("/api/v1/teams")).json()) as { items: TeamDto[] };
    expect(list.items.map((t) => [t.id, t.repos])).toEqual([
      ["core", 1],
      ["web", 1],
    ]);
    const repos = (await (await app.request("/api/v1/repos")).json()) as {
      items: Array<{ name: string; teams: string[] }>;
    };
    expect(repos.items.find((r) => r.name === "api")?.teams).toEqual(["core"]);
    const core = (await (await app.request("/api/v1/rollups/company?team=core")).json()) as RollupDto;
    expect(core.scope.team).toBe("core");
    expect(core.repos).toBe(1);
    expect((await app.request("/api/v1/rollups/company?team=nope")).status).toBe(404);
  });
});
