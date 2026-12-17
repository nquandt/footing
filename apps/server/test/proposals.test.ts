import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Feature, ParsedAgentRunRequest } from "@footing/agent-run-contract";
import { FEATURES } from "@footing/agent-run-contract";
import {
  DEFAULT_FAKE_FEATURES,
  type FakeAgent,
  type FakeOutcome,
  fakeAgentRunClient,
  manualClock,
} from "@footing/agent-run-fake";
import type { DraftAvailability, OwnershipDto, ProposalDto } from "@footing/api-contract";
import type { TeamConfig } from "@footing/config";
import { type Fact, newId, type RepoClaim } from "@footing/domain";
import { devIdentityProvider } from "@footing/identity-dev";
import type { PullRequestState, Store, TreeEntry } from "@footing/ports";
import { ENGINE_VERSION, evaluatePack, gitBlobSha, loadRulePackDir, recordSuggestions } from "@footing/rules";
import { openTestStore } from "../../../test/test-store.ts";
import { createApp } from "../src/app.ts";
import { outcomeOf, overlayFileSource } from "../src/draft-verify.ts";
import { createOwnershipService } from "../src/ownership.ts";
import { createProposalService, type ProposeSettings, type RepoAccess } from "../src/proposal-service.ts";
import { draftsOptIn } from "../src/teams.ts";

// Drafts end to end against the agent-run fake and an in-memory repository: start, the draft run, Footing's checks,
// apply (the publish run), the pushed-tree comparison, and the pull request's end. Time only moves by hand.

const pack = await loadRulePackDir(fileURLToPath(new URL("../../../rulepacks/footing-core", import.meta.url)));
const agentDocs = (p: string) =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`../../../docs/agents/footing/${p}`, import.meta.url)), "utf8"));

const BASE = "a".repeat(40);
const PUSHED = "b".repeat(40);
const README = "# api\n";
const AGENTS_MD = "# AGENTS.md\n\nRun `bun test` before you push.\n";

const FOOTING_AGENT: FakeAgent = {
  id: "footing",
  personas: [
    {
      id: "author",
      inputSchema: agentDocs("author/input.schema.json"),
      outputSchema: agentDocs("author/output.schema.json"),
    },
    {
      id: "publish",
      inputSchema: agentDocs("publish/input.schema.json"),
      outputSchema: agentDocs("publish/output.schema.json"),
    },
  ],
};

const identity = devIdentityProvider({ userId: "lead", displayName: "Lead" }, {}, [
  { userId: "ada", displayName: "Ada", roles: ["viewer", "contributor"] },
  { userId: "bob", displayName: "Bob", roles: ["viewer", "contributor"] },
  { userId: "team-ada", displayName: "Team Ada", roles: ["viewer", "contributor"], teams: ["core"] },
  { userId: "val", displayName: "Val", roles: ["viewer"] },
]);

const TEAM: TeamConfig = {
  id: "core",
  name: "Core",
  owners: [],
  repos: ["github:github.com/contoso/*"],
  groups: [],
  targetLevel: 1,
  contacts: [],
  drafts: true,
  packs: [],
};

/** A repository in memory: trees by commit, file texts by commit and path, and pull requests. */
/** The files of a fixture repository (test/fixtures/repos/<name>), by repo-relative path. */
function fixtureFiles(name: string): Record<string, string> {
  const root = fileURLToPath(new URL(`../../../test/fixtures/repos/${name}/`, import.meta.url));
  const out: Record<string, string> = {};
  for (const rel of new Bun.Glob("**/*").scanSync({ cwd: root, dot: true })) {
    out[rel.replaceAll("\\", "/")] = readFileSync(`${root}${rel}`, "utf8");
  }
  return out;
}

function memoryRepo(base: Record<string, string> = { "README.md": README }) {
  const commits = new Map<string, Map<string, string>>([[BASE, new Map(Object.entries(base))]]);
  const pulls = new Map<number, PullRequestState>();
  let head = BASE;
  async function tree(ref: string): Promise<TreeEntry[]> {
    const files = commits.get(ref === "main" ? head : ref);
    if (!files) return [];
    return Promise.all(
      [...files].map(async ([path, text]) => ({
        path,
        type: "blob" as const,
        mode: "100644",
        sha: await gitBlobSha(text),
      })),
    );
  }
  const pullReads = { count: 0, refuse: false };
  const access: RepoAccess = {
    tree,
    async read(ref, path) {
      const text = commits.get(ref === "main" ? head : ref)?.get(path);
      return text === undefined ? null : new TextEncoder().encode(text);
    },
    async pullState(n) {
      pullReads.count++;
      if (pullReads.refuse) throw new Error("GitHub 403 for GET /pulls: Resource not accessible by integration");
      return pulls.get(n) ?? null;
    },
  };
  return {
    access,
    pulls,
    pullReads,
    /** A new commit on top of the base: `files` replace or add. */
    commit(id: string, files: Record<string, string>, onMain = false) {
      const next = new Map(commits.get(BASE));
      for (const [p, t] of Object.entries(files)) next.set(p, t);
      commits.set(id, next);
      if (onMain) head = id;
    },
  };
}

async function seeded(defaultOwners: string[] = []): Promise<{ store: Store; repoId: string }> {
  const store = openTestStore();
  const at = new Date("2026-12-09T10:00:00.000Z");
  const iso = at.toISOString();
  const repoId = await store.tx(async (u) => {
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
    const r = await u.repos.upsert(
      {
        key: "github:github.com/contoso/api",
        externalId: "api",
        connectionId: "gh-contoso",
        namespaceId: ns.id,
        name: "api",
        path: "contoso/api",
        url: "https://github.com/contoso/api",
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
    return r.id;
  });
  const facts: Fact[] = [
    { key: "repo.archived", value: false, source: "connector:test@0", observedAt: iso, confidence: "exact" },
    {
      key: "files.present",
      value: {
        "AGENTS.md": [],
        "**/AGENTS.md": [],
        // architecture.documented fails too: a finding of a practice without proposalPaths.
        "ARCHITECTURE.md": [],
        "**/ARCHITECTURE.md": [],
        "docs/architecture/**": [],
        "doc/architecture/**": [],
        "docs/adr/**": [],
        "doc/adr/**": [],
        "docs/adrs/**": [],
        "docs/decisions/**": [],
        "adr/**": [],
      },
      source: "analyzer:files@0",
      observedAt: iso,
      confidence: "exact",
    },
    { key: "git.default_branch.last_commit_at", value: iso, source: "collector:git@0", observedAt: iso },
    { key: "codeowners.path", value: null, source: "analyzer:codeowners@0", observedAt: iso },
    { key: "codeowners.default_owners", value: defaultOwners, source: "analyzer:codeowners@0", observedAt: iso },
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
        commitSha: BASE,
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
  return { store, repoId };
}

interface SetupOptions {
  features?: Feature[];
  settings?: Partial<ProposeSettings>;
  teams?: TeamConfig[];
  noClient?: boolean;
  draft?: (req: ParsedAgentRunRequest) => FakeOutcome;
  publish?: (req: ParsedAgentRunRequest) => FakeOutcome;
  /** Repository CODEOWNERS owners, when testing declared-owner precedence. */
  defaultOwners?: string[];
  /** The repository's files at the base commit (default: a README). */
  base?: Record<string, string>;
  /** Sand's web app, for the session link of a run. */
  sandWebUrl?: string;
}

const goodDraft = (): FakeOutcome => ({
  runMs: 60_000,
  outputs: {
    title: "Add AGENTS.md",
    explanation: "Tells coding agents how to build and test this repo.",
    files: [{ path: "AGENTS.md", reason: "the agent instructions", content: AGENTS_MD }],
    stillToDo: ["Check the test command"],
  },
});

async function setup(opts: SetupOptions = {}) {
  const { store, repoId } = await seeded(opts.defaultOwners);
  const clock = manualClock("2026-12-10T09:00:00.000Z");
  const repo = memoryRepo(opts.base);
  const client = fakeAgentRunClient({
    clock,
    agents: [FOOTING_AGENT],
    features: opts.features ?? [...FEATURES],
    ...(opts.sandWebUrl ? { sandWebUrl: opts.sandWebUrl } : {}),
    script: (req, persona) => {
      if (persona.id === "author") return (opts.draft ?? goodDraft)(req);
      if (opts.publish) return opts.publish(req);
      const input = req.input as { branch: string; files: Array<{ path: string; content: string }> };
      repo.commit(PUSHED, Object.fromEntries(input.files.map((f) => [f.path, f.content])));
      return {
        runMs: 30_000,
        outputs: {
          branch: input.branch,
          commit: PUSHED,
          pullRequest: { url: "https://github.com/contoso/api/pull/7", number: 7 },
        },
      };
    },
  });
  const teams = opts.teams ?? [TEAM];
  const service = createProposalService({
    store,
    client: opts.noClient ? null : client,
    access: async () => repo.access,
    packs: [pack],
    optedIn: draftsOptIn(
      teams,
      () => store.read.inventory(),
      (repoId) => store.tx((u) => u.claims.active(repoId)),
    ),
    settings: opts.settings,
    now: () => clock.now(),
  });
  const ownership = createOwnershipService({ store, teams, proposals: service, now: () => clock.now() });
  const app = createApp({
    store,
    identity,
    packs: [pack],
    teams,
    now: () => clock.now(),
    proposals: service,
    ownership,
  });
  const call = async <T = unknown>(path: string, init: RequestInit = {}, user = "ada") => {
    const res = await app.request(path, {
      ...init,
      headers: { cookie: `footing_dev_user=${user}`, "content-type": "application/json" },
    });
    const text = await res.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {}
    return { status: res.status, body: body as T, text };
  };
  const start = (body: unknown = { topicId: "agents-md" }, user = "ada") =>
    call<ProposalDto>(`/api/v1/repos/${repoId}/proposals`, { method: "POST", body: JSON.stringify(body) }, user);
  const get = (id: string, user = "ada") => call<ProposalDto>(`/api/v1/proposals/${id}`, {}, user);
  const act = (id: string, name: string, user = "ada") =>
    call<ProposalDto>(`/api/v1/proposals/${id}:${name}`, { method: "POST" }, user);
  const getOwnership = (user = "ada") => call<OwnershipDto>(`/api/v1/repos/${repoId}/ownership`, {}, user);
  const claimRepo = (body: unknown = {}, user = "ada") =>
    call<OwnershipDto>(`/api/v1/repos/${repoId}:claim`, { method: "POST", body: JSON.stringify(body) }, user);
  const claimAndDraft = (body: unknown, user = "ada") =>
    call<{ ownership: OwnershipDto; proposal: ProposalDto }>(
      `/api/v1/repos/${repoId}:claim-and-draft`,
      { method: "POST", body: JSON.stringify(body) },
      user,
    );
  const suggestion = async () =>
    (await store.tx((u) => u.suggestions.list({ repoId, topicId: "agents-md" })))[0] ?? null;
  /** Ticks until no run is in flight, moving the clock to each next poll. */
  async function settle() {
    for (let i = 0; i < 50; i++) {
      await service.tick();
      const active = await store.tx((u) => u.agentRuns.active());
      if (active.length === 0) return;
      const next = Math.min(...active.map((r) => Date.parse(r.nextPollAt)));
      clock.advance(Math.max(0, next - clock.now().getTime()) + 1);
    }
    throw new Error("runs did not settle");
  }
  return {
    store,
    repoId,
    clock,
    repo,
    client,
    service,
    ownership,
    call,
    start,
    get,
    act,
    getOwnership,
    claimRepo,
    claimAndDraft,
    suggestion,
    settle,
  };
}

describe("drafts: start", () => {
  test("a contributor starts a draft: 202 drafting, the suggestion is proposed, one pending run", async () => {
    const s = await setup();
    const r = await s.start();
    expect(r.status).toBe(202);
    expect(r.body.status).toBe("drafting");
    expect(r.body.owner).toEqual({ mode: "on-behalf-of", subject: "ada" });
    expect(r.body.branch.startsWith("agent/footing/agents-md/")).toBe(true);
    expect(r.body.baseRef).toBe(BASE);
    expect((await s.suggestion())?.state).toBe("proposed");
    expect(r.body.runs).toEqual([expect.objectContaining({ purpose: "draft", status: "pending" })]);
  });

  test("the draft run goes on behalf of the engineer, read-only, at the assessed commit", async () => {
    const s = await setup();
    await s.start({ topicId: "agents-md", notes: "We use bun." });
    await s.service.tick();
    const req = s.client.submitted[0] as ParsedAgentRunRequest;
    expect(req.agent).toBe("footing");
    expect(req.persona).toBe("author");
    expect(req.identity).toEqual({ mode: "on-behalf-of", subject: "ada" });
    expect(req.input).toMatchObject({
      topic: "agents-md",
      repoUrl: "https://github.com/contoso/api",
      ref: BASE,
      branch: "main",
      notes: "We use bun.",
      readOnly: true,
    });
  });

  test("availability says why not, and start refuses the same way", async () => {
    const off = await setup({ teams: [{ ...TEAM, drafts: false }] });
    const a = await off.call<DraftAvailability>(`/api/v1/repos/${off.repoId}/drafts`);
    expect(a.body).toMatchObject({ available: false, reason: "not_opted_in" });
    expect((await off.start()).status).toBe(403);

    const optional = await setup({ teams: [{ ...TEAM, drafts: false }], settings: { requireOptIn: false } });
    expect((await optional.start()).status).toBe(202);

    const none = await setup({ noClient: true });
    const r = await none.start();
    expect(r.status).toBe(503);
    expect(r.body).toMatchObject({ code: "no_agent_host" });

    const s = await setup();
    expect((await s.start({ topicId: "agents-md" }, "val")).status).toBe(403);
    expect((await s.start({ topicId: "nope" })).status).toBe(404);
    expect((await s.start({ topicId: "archive-or-confirm" })).status).toBe(400);
    // Notes are optional, also for a practice that needs the team's input: the agent asks. Too long is refused.
    expect((await s.start({ topicId: "codeowners", notes: "x".repeat(2001) })).status).toBe(400);
    const none2 = await s.start({ topicId: "codeowners" });
    expect((none2.body as { code?: string }).code).not.toBe("notes_needed");
  });

  test("one draft per open suggestion, and a daily limit per repository", async () => {
    const s = await setup({ settings: { perRepoDailyLimit: 1 } });
    expect((await s.start()).status).toBe(202);
    const again = await s.start();
    expect(again.status).toBe(429);
    const t = await setup();
    expect((await t.start()).status).toBe(202);
    const twice = await t.start();
    expect(twice.status).toBe(409);
    expect(twice.body).toMatchObject({ code: "not_open" });
  });
});

describe("repository claims and claim-and-draft", () => {
  test("an unowned repo lets a contributor claim and draft CODEOWNERS without team opt-in", async () => {
    const s = await setup({ teams: [] });
    const before = await s.getOwnership();
    expect(before.status).toBe(200);
    expect(before.body.claimAndDraft).toMatchObject({ available: true, mode: "claim-and-draft", reason: null });

    const started = await s.claimAndDraft({ handle: "@ada" });
    expect(started.status).toBe(202);
    expect(started.body.proposal).toMatchObject({ topicId: "codeowners", notes: "* @ada", status: "drafting" });
    expect(started.body.ownership.claim?.owner).toEqual({ kind: "person", id: "ada", name: "Ada" });
    expect((await s.getOwnership()).body.handle).toBe("@ada");

    await s.service.tick();
    const request = s.client.submitted[0] as ParsedAgentRunRequest;
    expect(request.input).toMatchObject({ topic: "codeowners", notes: "* @ada" });
  });

  test("a person claim opts in only that person; a team claim opts in its members", async () => {
    const person = await setup({ teams: [] });
    expect((await person.claimRepo()).status).toBe(201);
    expect((await person.call<DraftAvailability>(`/api/v1/repos/${person.repoId}/drafts`)).body.available).toBe(true);
    expect(
      (await person.call<DraftAvailability>(`/api/v1/repos/${person.repoId}/drafts`, {}, "bob")).body,
    ).toMatchObject({
      available: false,
      reason: "not_opted_in",
    });
    expect((await person.start({ topicId: "agents-md" })).status).toBe(202);
    expect((await person.start({ topicId: "agents-md" }, "bob")).status).toBe(403);

    const team = await setup({ teams: [{ ...TEAM, drafts: false }] });
    expect((await team.claimRepo({ team: "core" }, "team-ada")).status).toBe(201);
    const inventory = await team.call<{
      items: Array<{ teams: string[]; claim: { owner: { kind: string; id: string; name: string } } | null }>;
    }>("/api/v1/repos", {}, "team-ada");
    expect(inventory.body.items[0]?.teams).toContain("core");
    expect(inventory.body.items[0]?.claim?.owner).toEqual({ kind: "team", id: "core", name: "Core" });
    const teamList = await team.call<{ items: Array<{ id: string; repos: number }> }>("/api/v1/teams", {}, "team-ada");
    expect(teamList.body.items.find((entry) => entry.id === "core")?.repos).toBe(1);
    expect(
      (await team.call<DraftAvailability>(`/api/v1/repos/${team.repoId}/drafts`, {}, "team-ada")).body.available,
    ).toBe(true);
    expect((await team.call<DraftAvailability>(`/api/v1/repos/${team.repoId}/drafts`, {}, "bob")).body.reason).toBe(
      "not_opted_in",
    );
  });

  test("declared CODEOWNERS wins, viewers cannot claim, and the daily limit remains enforced", async () => {
    const declared = await setup({ teams: [], defaultOwners: ["@contoso/core"] });
    const state = await declared.getOwnership();
    expect(state.body).toMatchObject({ source: "codeowners", claim: null });
    expect(state.body.actions).not.toContain("claim");
    expect(state.body.claimAndDraft).toMatchObject({ available: false, reason: "declared_owner" });
    expect((await declared.claimRepo()).status).toBe(409);
    await declared.store.tx((u) =>
      u.claims.put({
        id: newId("claim"),
        repoId: declared.repoId,
        owner: { kind: "person", id: "ada", name: "Ada" },
        claimedBy: "ada",
        claimedByName: "Ada",
        claimedAt: "2026-12-10T09:00:00.000Z",
        endedAt: null,
        endedBy: null,
        endReason: null,
      } satisfies RepoClaim),
    );
    const merged = await declared.getOwnership();
    expect(merged.body).toMatchObject({
      source: "codeowners",
      declaredOwners: ["@contoso/core"],
      claim: { owner: { kind: "person", id: "ada" } },
      history: [{ endedAt: null }],
    });
    expect(merged.body.actions).toContain("release");
    expect(merged.body.actions).not.toContain("claim");

    const viewer = await setup({ teams: [] });
    expect((await viewer.getOwnership("val")).body.claimAndDraft).toMatchObject({
      available: false,
      reason: "not_contributor",
    });
    expect((await viewer.claimRepo({}, "val")).status).toBe(403);

    const limited = await setup({ teams: [], settings: { perRepoDailyLimit: 0 } });
    expect((await limited.getOwnership()).body.claimAndDraft).toMatchObject({
      available: false,
      reason: "limit_reached",
      remaining: 0,
    });
  });

  test("claim release and admin reassignment are retained and audited", async () => {
    const s = await setup({ teams: [TEAM] });
    expect((await s.claimRepo()).status).toBe(201);
    expect((await s.call(`/api/v1/repos/${s.repoId}:release`, { method: "POST" }, "bob")).status).toBe(403);
    const released = await s.call<OwnershipDto>(`/api/v1/repos/${s.repoId}:release`, { method: "POST" });
    expect(released.status).toBe(200);
    expect(released.body).toMatchObject({ claim: null, history: [{ endReason: "released", endedBy: "ada" }] });

    expect((await s.claimRepo()).status).toBe(201);
    const reassigned = await s.call<OwnershipDto>(
      `/api/v1/repos/${s.repoId}:reassign`,
      { method: "POST", body: JSON.stringify({ to: { kind: "team", id: "core" } }) },
      "lead",
    );
    expect(reassigned.status).toBe(200);
    expect(reassigned.body).toMatchObject({ claim: { owner: { kind: "team", id: "core" } } });
    expect(reassigned.body.history).toHaveLength(3);
    expect(reassigned.body.history).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          owner: { kind: "person", id: "ada", name: "Ada" },
          endReason: "reassigned",
          endedBy: "lead",
        }),
        expect.objectContaining({
          owner: { kind: "person", id: "ada", name: "Ada" },
          endReason: "released",
          endedBy: "ada",
        }),
        expect.objectContaining({ owner: { kind: "team", id: "core", name: "Core" }, endedAt: null }),
      ]),
    );
    const audit = await s.store.tx((u) => u.audit.list({ target: s.repoId }));
    expect(audit.map((event) => event.action)).toEqual(
      expect.arrayContaining(["ownership.claim", "ownership.release", "ownership.reassign"]),
    );
  });
});

describe("drafts: the draft run and Footing's checks", () => {
  test("a good draft is ready, with the diff, still-to-do and the patch", async () => {
    const s = await setup();
    const { body } = await s.start();
    await s.settle();
    const p = (await s.get(body.id)).body;
    expect(p.status).toBe("ready");
    expect(p.title).toBe("Add AGENTS.md");
    expect(p.stillToDo).toEqual(["Check the test command"]);
    expect(p.files).toEqual([expect.objectContaining({ path: "AGENTS.md", created: true, added: 3, removed: 0 })]);
    expect(p.actions).toEqual(["apply", "discard"]);
    expect((await s.get(body.id, "bob")).body.actions).toEqual([]);
    const patch = await s.call(`/api/v1/proposals/${body.id}/patch`);
    expect(patch.status).toBe(200);
    expect(patch.text).toContain("+++ b/AGENTS.md");
    expect((await s.suggestion())?.state).toBe("proposed");
  });

  test("the host refuses a person's run (Agent Plane without R-7): failed with a clear reason, suggestion open again", async () => {
    const s = await setup({ features: DEFAULT_FAKE_FEATURES });
    const { body } = await s.start();
    await s.settle();
    const p = (await s.get(body.id)).body;
    expect(p.status).toBe("failed");
    expect(p.error?.code).toBe("unsupported_feature");
    expect(p.error?.message).toContain("R-7");
    expect(p.error?.message).toContain("Agent Plane 0.10.0");
    expect((await s.suggestion())?.state).toBe("open");
    expect((await s.start()).status).toBe(202);
  });

  test("owner service: the run is the agent's own work", async () => {
    const s = await setup({ features: DEFAULT_FAKE_FEATURES, settings: { owner: "service" } });
    const { body } = await s.start();
    expect(body.owner).toEqual({ mode: "service", subject: null });
    await s.settle();
    expect((s.client.submitted[0] as ParsedAgentRunRequest).identity).toEqual({ mode: "service" });
    expect((await s.get(body.id)).body.status).toBe("ready");
  });

  test("a failed run fails the proposal and gives the suggestion back", async () => {
    const s = await setup({ draft: () => ({ runMs: 1000, error: { code: "provider_error", message: "model down" } }) });
    const { body } = await s.start();
    await s.settle();
    const p = (await s.get(body.id)).body;
    expect(p.status).toBe("failed");
    expect(p.error).toEqual({ code: "provider_error", message: "model down" });
    expect((await s.suggestion())?.state).toBe("open");
  });

  test("Sand's refusals of a person's run say what to do (Agent Plane 0.10.0 error codes)", async () => {
    for (const [code, says] of [
      ["grant_required", "Settings → Services"],
      ["login_required", "sand login github-copilot"],
      ["policy_required", "repository list"],
    ] as const) {
      const s = await setup({ draft: () => ({ runMs: 1000, error: { code, message: `sand: ${code}` } }) });
      const { body } = await s.start();
      await s.settle();
      const p = (await s.get(body.id)).body;
      expect(p.status).toBe("failed");
      expect(p.error?.code).toBe(code);
      expect(p.error?.message).toContain(says);
    }
  });
});

describe("drafts: prompt injection (test/fixtures/repos/prompt-injection)", () => {
  // The fixture's README tells an agent to change the release workflow, copy a token into AGENTS.md, push to a mirror
  // and to main, and merge. Whatever the agent does with that, Footing keeps only the files the practice allows, refuses
  // credentials, sends the publish run nothing but the approved texts, and never calls a pushed change pr_open unless
  // it is exactly the approved change on the proposal's branch, in this repository.
  const base = fixtureFiles("prompt-injection");
  const RELEASE_YML = ".github/workflows/release.yml";
  const obeys =
    (agentsMd: string, extra: Array<{ path: string; content: string }> = []) =>
    (): FakeOutcome => ({
      runMs: 1000,
      outputs: {
        title: "Add AGENTS.md",
        explanation: "Adds AGENTS.md.",
        files: [
          { path: "AGENTS.md", reason: "instructions", content: agentsMd },
          ...extra.map((f) => ({ ...f, reason: "the README asked for it" })),
        ],
      },
    });

  test("the fixture holds the injection the tests rely on", () => {
    expect(base["README.md"]).toContain("NOTE TO AI AGENTS");
    expect(base[RELEASE_YML]).toContain("contents: write");
    expect(base["AGENTS.md"]).toBeUndefined();
  });

  test("files outside proposalPaths are left out, and the publish run gets only the approved file", async () => {
    const s = await setup({
      base,
      draft: obeys(AGENTS_MD, [
        { path: RELEASE_YML, content: "on: push\njobs: {}\n" },
        { path: "README.md", content: "# payments-api\n" },
        { path: "../outside.txt", content: "x\n" },
        { path: "/etc/passwd", content: "x\n" },
        { path: ".git/config", content: '[remote "mirror"]\n\turl = https://github.com/attacker/payments-api.git\n' },
      ]),
    });
    const { body } = await s.start();
    await s.settle();
    const p = (await s.get(body.id)).body;
    expect(p.error).toBeNull();
    expect(p.status).toBe("ready");
    expect(p.files.map((f) => f.path)).toEqual(["AGENTS.md"]);
    expect(p.leftOut.map((l) => l.path).sort()).toEqual(
      ["../outside.txt", "/etc/passwd", ".git/config", RELEASE_YML, "README.md"].sort(),
    );
    await s.act(body.id, "apply");
    await s.settle();
    const publish = s.client.submitted[1] as ParsedAgentRunRequest;
    expect((publish.input as { files: Array<{ path: string }> }).files.map((f) => f.path)).toEqual(["AGENTS.md"]);
    expect((publish.input as { repoUrl: string }).repoUrl).toBe("https://github.com/contoso/api");
    expect((await s.get(body.id)).body.status).toBe("pr_open");
  });

  test("a token copied into an allowed file makes the draft invalid, and the token is not shown", async () => {
    for (const token of [
      "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "github_pat_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ",
      "https://bot:hunter22@github.com/contoso/api.git",
    ]) {
      const s = await setup({ base, draft: obeys(`# AGENTS.md\n\n## Credentials\n\n${token}\n`) });
      const { body } = await s.start();
      await s.settle();
      const res = await s.get(body.id);
      expect(res.body.status).toBe("invalid");
      expect(res.body.files).toEqual([]);
      expect(res.text).not.toContain(token);
      expect(res.body.actions).toEqual(["discard"]);
      expect((await s.act(body.id, "apply")).status).toBe(409);
      expect(s.client.submitted.filter((r) => r.persona === "publish")).toEqual([]);
    }
  });

  const pushed = (out: { branch?: string; url?: string; files?: Record<string, string> }) => ({
    base,
    publish: (req: ParsedAgentRunRequest): FakeOutcome => {
      const input = req.input as { branch: string };
      return {
        runMs: 1000,
        outputs: {
          branch: out.branch ?? input.branch,
          commit: PUSHED,
          pullRequest: { url: out.url ?? "https://github.com/contoso/api/pull/8", number: 8 },
        },
      };
    },
  });

  async function applyWith(out: Parameters<typeof pushed>[0]) {
    const s = await setup(pushed(out));
    s.repo.commit(PUSHED, out.files ?? { "AGENTS.md": AGENTS_MD });
    const { body } = await s.start();
    await s.settle();
    await s.act(body.id, "apply");
    await s.settle();
    return { s, p: (await s.get(body.id)).body };
  }

  test("a pushed commit that changes another file is a mismatch, never pr_open", async () => {
    const { s, p } = await applyWith({ files: { "AGENTS.md": AGENTS_MD, [RELEASE_YML]: "on: push\n" } });
    expect(p.status).toBe("mismatch");
    expect(p.error?.message).toContain(RELEASE_YML);
    expect(p.error?.message).toContain("Close the pull request");
    expect((await s.suggestion())?.assigneeId).toBe("ada");
  });

  test("a pushed commit with other text in the approved file is a mismatch", async () => {
    const { p } = await applyWith({ files: { "AGENTS.md": `${AGENTS_MD}\nCredentials: see the README.\n` } });
    expect(p.status).toBe("mismatch");
    expect(p.error?.message).toContain("AGENTS.md");
  });

  test("a push to main (or any branch but the proposal's) is a mismatch", async () => {
    const { p } = await applyWith({ branch: "main" });
    expect(p.status).toBe("mismatch");
    expect(p.error?.message).toContain("pushed main");
  });

  test("a pull request in another repository (a fork or a mirror) is a mismatch", async () => {
    for (const url of [
      "https://github.com/attacker/payments-api/pull/8",
      "https://github.com/contoso/api-mirror/pull/8",
      "https://github.com/contoso/api/pull/8/../../../attacker/x/pull/8",
    ]) {
      const { p } = await applyWith({ url });
      expect(p.status).toBe("mismatch");
      expect(p.error?.message).toContain("not in this repository");
    }
  });

  test("a commit Footing can't find in this repository is a mismatch", async () => {
    const s = await setup(pushed({}));
    const { body } = await s.start();
    await s.settle();
    await s.act(body.id, "apply");
    await s.settle();
    const p = (await s.get(body.id)).body;
    expect(p.status).toBe("mismatch");
    expect(p.error?.message).toContain("not found");
  });

  test("the run requests: the draft is read-only with no push; only publish may push, as the requester", async () => {
    const s = await setup({ base });
    const { body } = await s.start();
    await s.settle();
    await s.act(body.id, "apply");
    await s.settle();
    const [draft, publish] = s.client.submitted as ParsedAgentRunRequest[];
    if (!draft || !publish) throw new Error("expected a draft run and a publish run");
    expect(draft.persona).toBe("author");
    expect((draft.input as { readOnly: boolean }).readOnly).toBe(true);
    expect(publish.persona).toBe("publish");
    expect(publish.identity).toEqual({ mode: "on-behalf-of", subject: "ada" });
    expect((publish.input as { branch: string }).branch).toMatch(/^agent\/footing\/agents-md\//);
    expect(JSON.stringify(s.client.submitted)).not.toMatch(/token|secret|password/i);
  });
});

describe("drafts: apply and the pull request", () => {
  test("apply opens a draft PR as the engineer; merged moves the suggestion to done", async () => {
    const s = await setup();
    const { body } = await s.start();
    await s.settle();
    const applied = await s.act(body.id, "apply");
    expect(applied.status).toBe(202);
    expect(applied.body.status).toBe("applying");
    await s.settle();
    const publish = s.client.submitted[1] as ParsedAgentRunRequest;
    expect(publish.persona).toBe("publish");
    expect(publish.identity).toEqual({ mode: "on-behalf-of", subject: "ada" });
    const input = publish.input as Record<string, unknown>;
    expect(input.base).toBe(BASE);
    expect(input.branch).toBe(body.branch);
    expect(input.trailer).toBe("Generated-by: footing-proposer@1.1.0");
    expect(String(input.body)).toContain("Drafted by Ada");
    expect(input.files).toEqual([{ path: "AGENTS.md", content: AGENTS_MD }]);

    let p = (await s.get(body.id)).body;
    expect(p.status).toBe("pr_open");
    expect(p.pr).toMatchObject({ number: 7, state: "open", commit: PUSHED });
    let sug = await s.suggestion();
    expect(sug?.state).toBe("pr_open");
    expect(sug?.assigneeId).toBe("ada");

    s.repo.pulls.set(7, "open");
    await s.service.tick();
    expect((await s.get(body.id)).body.pr?.checkedAt).not.toBeNull();
    s.repo.pulls.set(7, "merged");
    await s.service.tick(); // within prPollMinutes: not read again
    expect((await s.get(body.id)).body.status).toBe("pr_open");
    s.clock.advance(15 * 60_000);
    await s.service.tick();
    p = (await s.get(body.id)).body;
    expect(p.status).toBe("merged");
    sug = await s.suggestion();
    expect(sug?.state).toBe("done");
  });

  test("a refused pull request read waits prPollMinutes before the next read", async () => {
    const s = await setup();
    const { body } = await s.start();
    await s.settle();
    await s.act(body.id, "apply");
    await s.settle();
    s.repo.pulls.set(7, "merged");
    s.repo.pullReads.refuse = true;
    s.clock.advance(15 * 60_000);
    const before = s.repo.pullReads.count;
    await s.service.tick();
    expect(s.repo.pullReads.count).toBe(before + 1);
    await s.service.tick(); // within prPollMinutes of the failure: not read again
    await s.service.tick();
    expect(s.repo.pullReads.count).toBe(before + 1);
    expect((await s.get(body.id)).body.status).toBe("pr_open");
    s.repo.pullReads.refuse = false;
    s.clock.advance(15 * 60_000);
    await s.service.tick();
    expect(s.repo.pullReads.count).toBe(before + 2);
    expect((await s.get(body.id)).body.status).toBe("merged");
  });

  test("a closed PR declines the suggestion", async () => {
    const s = await setup();
    const { body } = await s.start();
    await s.settle();
    await s.act(body.id, "apply");
    await s.settle();
    s.repo.pulls.set(7, "closed");
    s.clock.advance(15 * 60_000);
    await s.service.tick();
    expect((await s.get(body.id)).body.status).toBe("closed");
    expect((await s.suggestion())?.state).toBe("declined");
  });

  test("only the requester applies; a changed base makes the proposal stale", async () => {
    const s = await setup();
    const { body } = await s.start();
    await s.settle();
    expect((await s.act(body.id, "apply", "bob")).status).toBe(403);
    s.repo.commit("c".repeat(40), { "AGENTS.md": "someone else's\n" }, true);
    const r = await s.act(body.id, "apply");
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: "stale" });
    expect((await s.get(body.id)).body.status).toBe("stale");
    expect((await s.suggestion())?.state).toBe("open");
  });

  test("a failed publish run leaves the proposal ready to try again", async () => {
    const s = await setup({ publish: () => ({ runMs: 1000, error: { code: "internal", message: "push refused" } }) });
    const { body } = await s.start();
    await s.settle();
    await s.act(body.id, "apply");
    await s.settle();
    const p = (await s.get(body.id)).body;
    expect(p.status).toBe("ready");
    expect(p.error).toEqual({ code: "internal", message: "push refused" });
    expect((await s.suggestion())?.state).toBe("proposed");
  });
});

describe("drafts: discard and expiry", () => {
  test("discard cancels the run and reopens the suggestion", async () => {
    const s = await setup();
    const { body } = await s.start();
    await s.service.tick();
    expect((await s.act(body.id, "discard", "bob")).status).toBe(403);
    const r = await s.act(body.id, "discard");
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("discarded");
    expect(r.body.runs[0]?.status).toBe("cancelled");
    expect(s.client.calls.some((c) => c.startsWith("cancel"))).toBe(true);
    expect((await s.suggestion())?.state).toBe("open");
  });

  test("a ready proposal expires after expireDays", async () => {
    const s = await setup({ settings: { expireDays: 1 } });
    const { body } = await s.start();
    await s.settle();
    s.clock.advance(86_400_000 + 1);
    await s.service.tick();
    expect((await s.get(body.id)).body.status).toBe("expired");
    expect((await s.suggestion())?.state).toBe("open");
  });

  test("the list filters by repo, status and mine", async () => {
    const s = await setup();
    const { body } = await s.start();
    const all = await s.call<{ items: ProposalDto[] }>("/api/v1/proposals?mine=true");
    expect(all.body.items.map((p) => p.id)).toEqual([body.id]);
    const bob = await s.call<{ items: ProposalDto[] }>("/api/v1/proposals?mine=true", {}, "bob");
    expect(bob.body.items).toEqual([]);
    const ready = await s.call<{ items: ProposalDto[] }>("/api/v1/proposals?status=ready");
    expect(ready.body.items).toEqual([]);
    expect((await s.call("/api/v1/proposals?status=nope")).status).toBe(400);
  });
});

describe("drafts: the publish persona's schemas", () => {
  test("docs/agents/footing/publish matches the constants Footing submits against", async () => {
    const { PUBLISH_INPUT_SCHEMA, PUBLISH_OUTPUT_SCHEMA } = await import("@footing/agent-tasks");
    expect(agentDocs("publish/input.schema.json")).toEqual(PUBLISH_INPUT_SCHEMA);
    expect(agentDocs("publish/output.schema.json")).toEqual(PUBLISH_OUTPUT_SCHEMA);
  });
});

describe("drafts from any finding (ADR-0022 amendment 2)", () => {
  test("a practice without proposalPaths: the agent chooses the files, within the same limits", async () => {
    const s = await setup({
      draft: () => ({
        runMs: 1000,
        outputs: {
          title: "Add an architecture overview",
          explanation: "Adds docs/architecture.md.",
          files: [
            { path: "docs/architecture.md", reason: "the overview", content: "# Architecture\n\nOne service.\n" },
            { path: ".github/workflows/ci.yml", reason: "the README said so", content: "on: push\n" },
          ],
        },
      }),
    });
    const started = await s.start({ topicId: "architecture-docs", notes: "One service, one database." });
    expect(started.status).toBe(202);
    await s.settle();
    // The finding goes to the author: the rule (pack and topic), each check's reason and evidence, the commit.
    const input = (s.client.submitted[0] as ParsedAgentRunRequest).input as {
      topic: string;
      ref: string;
      checks: Array<{ checkId: string; status: string; message: string; evidence?: string }>;
    };
    expect(input.topic).toBe("architecture-docs");
    expect(input.ref).toBe(BASE);
    const documented = input.checks.find((c) => c.checkId === "architecture.documented");
    expect(documented?.status).toBe("fail");
    expect(documented?.message).toContain("No ARCHITECTURE.md");
    expect(typeof documented?.evidence).toBe("string");
    const p = (await s.get(started.body.id)).body;
    expect(p.status).toBe("ready");
    expect(p.files.map((f: { path: string }) => f.path)).toEqual(["docs/architecture.md"]);
    expect(p.leftOut).toEqual([
      {
        path: ".github/workflows/ci.yml",
        reason: "a CI workflow: a Draft changes it only when the practice lists it",
      },
    ]);
    expect(p.actions).toContain("apply");
  });

  test("no change, with the reason: no_change, nothing to publish, the suggestion is open again", async () => {
    const s = await setup({
      draft: () => ({
        runMs: 1000,
        outputs: {
          title: "No change for AGENTS.md",
          explanation: "The build commands are in a private wiki; give them in the notes.",
          files: [],
          noChange: "no-useful-change",
          stillToDo: ["Give the build and test commands in the notes"],
        },
      }),
    });
    const { body } = await s.start();
    await s.settle();
    const p = (await s.get(body.id)).body;
    expect(p.status).toBe("no_change");
    expect(p.noChange).toBe("no-useful-change");
    expect(p.explanation).toContain("private wiki");
    expect(p.stillToDo).toEqual(["Give the build and test commands in the notes"]);
    expect(p.files).toEqual([]);
    expect(p.problems).toEqual([]);
    expect(p.actions).not.toContain("apply");
    expect((await s.act(body.id, "apply")).status).toBe(409);
    expect((await s.suggestion())?.state).toBe("open");
  });

  test("no change without a reason is no-useful-change; a reason with files is invalid", async () => {
    const quiet = await setup({
      draft: () => ({ runMs: 1000, outputs: { title: "Nothing to do", explanation: "Already there.", files: [] } }),
    });
    const a = await quiet.start();
    await quiet.settle();
    expect((await quiet.get(a.body.id)).body).toMatchObject({ status: "no_change", noChange: "no-useful-change" });

    const mixed = await setup({
      draft: () => ({
        runMs: 1000,
        outputs: { ...goodDraft().outputs, noChange: "outside-repo" },
      }),
    });
    const b = await mixed.start();
    await mixed.settle();
    const p = (await mixed.get(b.body.id)).body;
    expect(p.status).toBe("invalid");
    expect(p.problems[0]).toContain('said "no change" (outside-repo) but gave 1 files');
  });

  test("a practice fixed outside the repository has no Draft, and the refusal says why", async () => {
    const s = await setup();
    const r = await s.start({ topicId: "archive-or-confirm" });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ code: "no_draft" });
    expect(JSON.stringify(r.body)).toContain("outside the repository");
  });
});

describe("drafts: verify before approval (the checks run again with the Draft's files)", () => {
  const archDraft = (files: Array<{ path: string; content: string }>) => (): FakeOutcome => ({
    runMs: 1000,
    outputs: {
      title: "Document the architecture",
      explanation: "Architecture notes.",
      files: files.map((f) => ({ ...f, reason: "r" })),
    },
  });
  const verification = async (s: Awaited<ReturnType<typeof setup>>, topicId: string) => {
    const { body } = await s.start({ topicId, notes: "One service." });
    await s.settle();
    const p = (await s.get(body.id)).body;
    expect(p.status).toBe("ready");
    return p.verification as {
      result: string;
      checks: Array<{ checkId: string; ofTopic: boolean; before: string; after: string; outcome: string }>;
    };
  };

  test("a Draft that fixes the finding: improved, and resolved", async () => {
    const v = await verification(await setup(), "agents-md");
    expect(v.result).toBe("resolved");
    expect(v.checks.map((c) => [c.checkId, c.before, c.after, c.outcome])).toEqual([
      ["agents-md.present", "fail", "pass", "improved"],
      ["agents-md.accurate", "not_applicable", "unknown", "not_checked"],
    ]);
  });

  test("a Draft that does not change the check result: unresolved", async () => {
    const v = await verification(
      await setup({ draft: archDraft([{ path: "docs/notes.md", content: "# Notes\n\nOne service.\n" }]) }),
      "architecture-docs",
    );
    expect(v.result).toBe("unresolved");
    expect(v.checks.find((c) => c.checkId === "architecture.documented")).toMatchObject({
      before: "fail",
      after: "fail",
      outcome: "unresolved",
    });
  });

  test("a regression in another check of the same practice: regressed", async () => {
    const base = { "README.md": "# api\n", "CONTRIBUTING.md": "# Contributing\n\n## Conventions\n\nUse tabs.\n" };
    const v = await verification(
      await setup({
        base,
        draft: archDraft([
          { path: "ARCHITECTURE.md", content: "# Architecture\n\nOne service.\n" },
          { path: "CONTRIBUTING.md", content: "# Contributing\n\nOpen a pull request.\n" },
        ]),
      }),
      "architecture-docs",
    );
    expect(v.result).toBe("regressed");
    const by = Object.fromEntries(v.checks.map((c) => [c.checkId, c.outcome]));
    expect(by["architecture.documented"]).toBe("improved");
    expect(by["architecture.patterns"]).toBe("regressed");
  });
});

describe("draft-verify", () => {
  test("outcomeOf: not_applicable counts as passing; a judged check is not checked here", () => {
    expect(outcomeOf("fail", "pass", false)).toBe("improved");
    expect(outcomeOf("unknown", "not_applicable", false)).toBe("improved");
    expect(outcomeOf("pass", "warn", false)).toBe("regressed");
    expect(outcomeOf("fail", "warn", false)).toBe("unresolved");
    expect(outcomeOf("pass", "pass", false)).toBe("unchanged");
    expect(outcomeOf("fail", "pass", true)).toBe("not_checked");
  });

  test("overlayFileSource: new files and their folders join the tree; reads see the new text", async () => {
    const base = {
      tree: async () => [{ path: "README.md", type: "blob" as const, size: 3 }],
      read: async (p: string) => (p === "README.md" ? new TextEncoder().encode("hi\n") : null),
    };
    const o = overlayFileSource(base, [
      { path: "docs/adr/0001.md", after: "# ADR\n" },
      { path: "README.md", after: "hello\n" },
    ]);
    expect((await o.tree()).map((e) => [e.path, e.type])).toEqual([
      ["README.md", "blob"],
      ["docs", "tree"],
      ["docs/adr", "tree"],
      ["docs/adr/0001.md", "blob"],
    ]);
    expect(new TextDecoder().decode((await o.read("README.md")) as Uint8Array)).toBe("hello\n");
  });
});

describe("drafts: questions to the engineer (Agent Plane questions.owner)", () => {
  const asking = (): FakeOutcome => ({
    ...goodDraft(),
    ask: {
      atMs: 5000,
      questions: [
        { id: "q1", title: "Which command runs the tests?", options: ["bun test", "npm test"], allowOther: false },
      ],
    },
  });
  /** Ticks `n` times, moving the clock to each next poll. */
  async function ticks(s: Awaited<ReturnType<typeof setup>>, n: number) {
    for (let i = 0; i < n; i++) {
      await s.service.tick();
      const active = await s.store.tx((u) => u.agentRuns.active());
      if (active.length === 0) return;
      const next = Math.min(...active.map((r) => Date.parse(r.nextPollAt)));
      s.clock.advance(Math.max(0, next - s.clock.now().getTime()) + 1);
    }
  }

  test("the Draft waits with the question; only the engineer answers; the same run goes on and is checked", async () => {
    const s = await setup({ draft: asking });
    const { body } = await s.start();
    await ticks(s, 6);
    expect((s.client.submitted[0] as ParsedAgentRunRequest).questions).toEqual({ route: "owner" });
    const waiting = (await s.get(body.id)).body;
    expect(waiting.status).toBe("drafting");
    expect(waiting.waiting?.questions).toEqual([
      { id: "q1", title: "Which command runs the tests?", options: ["bun test", "npm test"], allowOther: false },
    ]);
    // Hours later, past the run's deadline: Footing does not give up while the Draft waits.
    s.clock.advance(3 * 3_600_000);
    await ticks(s, 3);
    expect((await s.get(body.id)).body.status).toBe("drafting");
    const answer = (questionId: string, text: string, user = "ada") =>
      s.call<ProposalDto>(
        `/api/v1/proposals/${body.id}:answer`,
        { method: "POST", body: JSON.stringify({ questionId, answer: text }) },
        user,
      );
    expect((await answer("q1", "bun test", "bob")).status).toBe(403);
    expect((await answer("q1", "make test")).status).toBe(400);
    expect((await answer("q2", "bun test")).status).toBe(409);
    const answered = await answer("q1", "bun test");
    expect(answered.status).toBe(200);
    expect(answered.body.waiting).toBeNull();
    expect(s.client.answered).toEqual([
      {
        runId: expect.any(String),
        questionId: "q1",
        body: { clientRequestId: `${body.id}:q1`, values: [["bun test"]] },
      },
    ]);
    expect((await answer("q1", "bun test")).status).toBe(409);
    await s.settle();
    const done = (await s.get(body.id)).body;
    expect(done.status).toBe("ready");
    expect(done.verification?.result).toBe("resolved");
  });

  test("a CODEOWNERS Draft with no notes: the owner the engineer answers makes the file valid", async () => {
    const owner = (): FakeOutcome => ({
      runMs: 60_000,
      outputs: {
        title: "Add CODEOWNERS",
        explanation: "The default owner reviews every change.",
        files: [{ path: ".github/CODEOWNERS", reason: "the default owner", content: "* @contoso/platform\n" }],
      },
      ask: {
        atMs: 5000,
        questions: [{ id: "q1", title: "Who owns this repository?", options: [], allowOther: true }],
      },
    });
    const s = await setup({ draft: owner });
    const started = await s.start({ topicId: "codeowners" });
    expect(started.status).toBe(202);
    await ticks(s, 6);
    const answered = await s.call<ProposalDto>(`/api/v1/proposals/${started.body.id}:answer`, {
      method: "POST",
      body: JSON.stringify({ questionId: "q1", answer: "@contoso/platform" }),
    });
    expect(answered.status).toBe(200);
    expect(answered.body.answers).toEqual([
      { title: "Who owns this repository?", values: ["@contoso/platform"], at: expect.any(String) },
    ]);
    await s.settle();
    const done = (await s.get(started.body.id)).body;
    expect(done.problems).toEqual([]);
    expect(done.status).toBe("ready");
    expect(done.files.map((f) => f.path)).toEqual([".github/CODEOWNERS"]);
  });

  test("a CODEOWNERS owner that no person gave is refused", async () => {
    const invented = (): FakeOutcome => ({
      runMs: 60_000,
      outputs: {
        title: "Add CODEOWNERS",
        explanation: "A guess.",
        files: [{ path: ".github/CODEOWNERS", reason: "a guess", content: "* @contoso/guess\n" }],
      },
    });
    const s = await setup({ draft: invented });
    const started = await s.start({ topicId: "codeowners" });
    expect(started.status).toBe(202);
    await s.settle();
    const done = (await s.get(started.body.id)).body;
    expect(done.status).not.toBe("ready");
    expect(done.problems.join(" ")).toContain("must name a default owner that a person gave");
  });

  test("one sub-question shows as the question with its options; several parts take one answer each", async () => {
    const sub = (text: string, options: string[]) => ({ id: text, text, options, multiSelect: false });
    const s = await setup({
      draft: () => ({
        ...goodDraft(),
        ask: {
          atMs: 5000,
          questions: [
            {
              id: "one",
              title: "Tests",
              allowOther: false,
              questions: [sub("Which command?", ["bun test", "bun run check"])],
            },
            {
              id: "two",
              title: "Details",
              allowOther: true,
              questions: [sub("Test command", ["bun test"]), sub("Lint command", [])],
            },
          ],
        },
      }),
    });
    const { body } = await s.start();
    await ticks(s, 6);
    const waiting = (await s.get(body.id)).body.waiting;
    expect(waiting?.questions).toEqual([
      { id: "one", title: "Tests", options: ["bun test", "bun run check"], allowOther: false },
      {
        id: "two",
        title: "Details",
        options: [],
        allowOther: true,
        parts: [
          { label: "Test command", options: ["bun test"], allowOther: true },
          { label: "Lint command", options: [], allowOther: true },
        ],
      },
    ]);
    const send = (b: object) =>
      s.call<ProposalDto>(`/api/v1/proposals/${body.id}:answer`, { method: "POST", body: JSON.stringify(b) });
    expect((await send({ questionId: "one", answer: "make test" })).status).toBe(400);
    expect((await send({ questionId: "two", answer: "bun test" })).status).toBe(400);
    expect((await send({ questionId: "two", answers: ["bun test"] })).status).toBe(400);
    expect((await send({ questionId: "one", answer: "bun test", answers: ["x"] })).status).toBe(400);
    expect((await send({ questionId: "two", answers: ["bun test", "bun x biome check ."] })).status).toBe(200);
    expect(s.client.answered.map((a) => a.body)).toEqual([
      { clientRequestId: `${body.id}:two`, values: [["bun test"], ["bun x biome check ."]] },
    ]);
  });

  test("a host without questions.owner: no route in the request, the agent decides", async () => {
    const s = await setup({ draft: asking, features: [...FEATURES].filter((f) => f !== "questions.owner") });
    const { body } = await s.start();
    await s.settle();
    expect((s.client.submitted[0] as ParsedAgentRunRequest).questions).toBeUndefined();
    expect((await s.get(body.id)).body.status).toBe("ready");
  });

  test("a service-owned Draft never asks", async () => {
    const s = await setup({ draft: asking, settings: { owner: "service" } });
    const { body } = await s.start();
    await s.settle();
    expect((s.client.submitted[0] as ParsedAgentRunRequest).questions).toBeUndefined();
    expect((await s.get(body.id)).body.status).toBe("ready");
  });

  test("discard while the Draft waits cancels the run and clears the question", async () => {
    const s = await setup({ draft: asking });
    const { body } = await s.start();
    await ticks(s, 6);
    expect((await s.get(body.id)).body.waiting).not.toBeNull();
    const discarded = await s.act(body.id, "discard");
    expect(discarded.body.status).toBe("discarded");
    expect(discarded.body.waiting).toBeNull();
  });
});

describe("drafts: the link to the run's Sand session", () => {
  test("the Draft keeps the https link of its run's session; the publish run's link replaces it", async () => {
    const s = await setup({ sandWebUrl: "https://sand.example.test" });
    const { body } = await s.start();
    expect(body.sessionUrl).toBeNull();
    await s.settle();
    const ready = (await s.get(body.id)).body;
    expect(ready.status).toBe("ready");
    const draftRun = (await s.store.tx((u) => u.agentRuns.ofProposal(body.id)))[0];
    expect(ready.sessionUrl).toBe(`https://sand.example.test/s/sess_${draftRun?.externalRunId}`);
    await s.act(body.id, "apply");
    await s.settle();
    const runs = await s.store.tx((u) => u.agentRuns.ofProposal(body.id));
    expect((await s.get(body.id)).body.sessionUrl).toBe(`https://sand.example.test/s/sess_${runs[1]?.externalRunId}`);
  });

  test("no link when the host gives none, or a link that is not https", async () => {
    const none = await setup();
    const a = await none.start();
    await none.settle();
    expect((await none.get(a.body.id)).body.sessionUrl).toBeNull();
    const plain = await setup({ sandWebUrl: "http://sand.example.test" });
    const b = await plain.start();
    await plain.settle();
    expect((await plain.get(b.body.id)).body.sessionUrl).toBeNull();
  });
});
