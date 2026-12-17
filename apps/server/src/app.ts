import {
  type CheckDetailDto,
  type CollectJobDto,
  type ConnectionDto,
  JobsQuery,
  type MeResponse,
  type MigrationDto,
  RepoDetail,
  type RepoListItem,
  RepoListQuery,
  type RepoListResponse,
  RollupQuery,
  type RulePackDto,
  type TeamDto,
  type TeamViewDto,
  type TopicDto,
  type TopicSummaryDto,
  type UsageDto,
} from "@footing/api-contract";
import type { TeamConfig } from "@footing/config";
import type { Assessment, CheckResult, RepoClaim } from "@footing/domain";
import { UnavailableError } from "@footing/handoff";
import type { CollectJobRecord, IdentityProvider, InventoryRow, Principal, Store } from "@footing/ports";
import type { RulePack, Topic } from "@footing/rules";
import { StoreUnavailableError } from "@footing/store-libsql";
import { Hono } from "hono";
import { type CliStore, type CliTickets, cliRoutes, cliTickets } from "./cli-release.ts";
import type { OwnershipService } from "./ownership.ts";
import { ownershipRoutes } from "./ownership.ts";
import type { ProposalService } from "./proposal-service.ts";
import { proposalRoutes } from "./proposals.ts";
import { rollup } from "./rollups.ts";
import { suggestionRoutes } from "./suggestions.ts";
import { teamMatcher, teamsOf } from "./teams.ts";
import type { VersionInfo } from "./version.ts";

// HTTP API, docs/specs/api.md. Read endpoints for every lens of the web app: inventory, repo detail,
// rollups, rule packs and topics, migration list, and the admin views (connections, jobs, usage).
// Suggestions (read, and the state people set) are in suggestions.ts. Other mutating endpoints (proposals,
// connection edits) come with their phases.

type Env = { Variables: { principal: Principal } };

function problem(status: number, title: string, detail?: string, extra: Record<string, string> = {}) {
  return new Response(JSON.stringify({ type: "about:blank", title, status, detail, ...extra }), {
    status,
    headers: {
      "content-type": "application/problem+json",
      ...("requestId" in extra ? { "x-request-id": extra.requestId } : {}),
    },
  });
}

/**
 * The request body as text, or null when it is larger than `max` bytes. A larger Content-Length is refused before
 * any read; otherwise the read stops (and cancels the stream) as soon as it passes `max`.
 */
export async function readTextWithin(req: Request, max: number): Promise<string | null> {
  const length = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(length) && length > max) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

export function toRepoListItem(
  row: InventoryRow,
  teamsFor: (i: RepoListItem) => string[] = () => [],
  claim: RepoClaim | null = null,
): RepoListItem {
  const f = row.facts;
  const languages = Array.isArray(f["tech.languages"])
    ? (f["tech.languages"] as Array<{ name: string }>).map((l) => l.name)
    : [];
  const frameworks = Array.isArray(f["tech.frameworks"]) ? (f["tech.frameworks"] as string[]) : [];
  const codeownersPath = f["codeowners.path"];
  const a = row.assessment;
  const item: RepoListItem = {
    id: row.repo.id,
    key: row.repo.key,
    name: row.repo.name,
    url: row.repo.url,
    platform: row.connection.kind,
    connection: { id: row.connection.id, displayName: row.connection.displayName },
    namespace: row.namespacePath,
    archived: row.repo.archived,
    disabled: row.repo.disabled,
    visibility: row.repo.visibility,
    defaultBranch: row.repo.defaultBranch,
    lastChangedAt:
      typeof f["git.default_branch.last_commit_at"] === "string"
        ? (f["git.default_branch.last_commit_at"] as string)
        : row.repo.pushedAt,
    tech: [...languages.slice(0, 3), ...frameworks],
    codeowners:
      "codeowners.path" in f
        ? {
            path: typeof codeownersPath === "string" ? codeownersPath : null,
            defaultOwners: (f["codeowners.default_owners"] as string[] | null) ?? [],
          }
        : null,
    assessment: a
      ? {
          id: a.id,
          packId: a.packId,
          packVersion: a.packVersion,
          createdAt: a.createdAt,
          level: a.level,
          levelState: a.levelState,
          checks: a.results.map((r) => ({ checkId: r.checkId, status: r.status, reason: r.reason })),
        }
      : null,
    teams: [],
    claim: claim ? { owner: claim.owner, claimedAt: claim.claimedAt, claimedByName: claim.claimedByName } : null,
  };
  item.teams = teamsFor(item);
  if (!item.codeowners?.defaultOwners.length && claim?.owner.kind === "team" && !item.teams.includes(claim.owner.id))
    item.teams.push(claim.owner.id);
  return item;
}

/** The "Why it helps" section of a topic, as plain text for an inline hint. */
export function topicWhy(body: string): string {
  const m = /(?:^|\n)##\s+Why it helps\s*\n([\s\S]*?)(?=\n##\s|$)/.exec(body);
  return (m?.[1] ?? "").trim().replace(/\s*\n\s*/g, " ");
}

function topicSummary(t: Topic): TopicSummaryDto {
  return {
    id: t.id,
    title: t.title,
    why: topicWhy(t.body),
    effort: t.effort ?? null,
    riskAdopt: t.risk?.adopt?.text ?? null,
    riskNotAdopt: t.risk?.notAdopt?.text ?? null,
    remedy: t.remedy,
    draftable: Boolean(t.proposalPaths?.length) && (t.remedy === "draft" || t.remedy === "draft-with-input"),
  };
}

function packDto(p: RulePack): RulePackDto {
  return {
    id: p.manifest.metadata.id,
    version: p.manifest.metadata.version,
    title: p.manifest.metadata.title,
    digest: p.digest,
    owners: p.manifest.metadata.owners,
    levels: p.manifest.levels.map((l) => ({ id: l.id, name: l.name, summary: l.summary ?? null })),
    categories: p.manifest.categories,
    checks: p.checks.map((c) => ({
      id: c.id,
      title: c.title ?? c.id,
      action: c.action ?? null,
      category: c.category,
      level: c.level ?? null,
      required: c.required,
      topic: c.topic ?? null,
      severity: c.severity,
      type: c.type,
    })),
    topics: Object.values(p.topics)
      .map(topicSummary)
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
}

function jobDto(j: CollectJobRecord, keys: Map<string, string>): CollectJobDto {
  return {
    id: j.id,
    repoId: j.repoId,
    repoKey: keys.get(j.repoId) ?? null,
    connectionId: j.connectionId,
    startedAt: j.startedAt,
    finishedAt: j.finishedAt,
    status: j.status,
    reason: j.reason,
    mode: j.mode,
    apiCalls: j.apiCalls,
    apiNotModified: j.apiNotModified,
    gitRequests: j.gitRequests,
    bytesFetched: j.bytesFetched,
    durationMs: j.durationMs,
    headSha: j.headSha,
    notBefore: j.notBefore,
    error: j.error,
  };
}

export interface AppDeps {
  store: Store;
  identity: IdentityProvider;
  /** Loaded rule packs: check titles, levels and topic content. */
  packs?: RulePack[];
  /** Configured teams: repo ownership and membership for the web app. */
  teams?: TeamConfig[];
  now?: () => Date;
  /**
   * Run webhooks from Agent Plane (`agent.judge.callback`; docs/specs/agent-tasks.md#webhooks): checks the caller
   * (Easy Auth's principal: app id and app role), the Standard Webhooks signature when a secret is set, drops a repeat,
   * reads the run and keeps a signal. Absent: `/hooks/agent-runs` is 404.
   */
  runWebhook?:
    | ((headers: Headers, body: string) => Promise<{ status: 204 | 400 | 401 | 403 | 503; reason?: string }>)
    | null;
  /** Where unexpected errors go, with the request id the client sees. Default: console.error. */
  logError?: (message: string, data: Record<string, unknown>) => void;
  /** Request ids for errors. Default: a random UUID. */
  requestId?: () => string;
  /**
   * `GET /v1/version` (no sign-in): the version, the API version and what this version needs from other products, as
   * the platform's other products give it. Default: version "dev", API 1, needs nothing.
   */
  version?: VersionInfo;
  /**
   * The CLI release store (cli-release.ts; docs/specs/api.md#the-cli-release): `GET /api/v1/cli*` and the ticket
   * download `/cli/download`. Absent or null: this deployment serves no CLI.
   */
  cli?: CliStore | null;
  /** The CLI download tickets. Default: a random key of this process. */
  cliTickets?: CliTickets;
  /**
   * Drafts (proposal-service.ts; docs/specs/api.md#proposals). Absent: the proposal endpoints are 404 and the web app
   * hides Draft.
   */
  proposals?: ProposalService | null;
  /** Manual ownership source: claims, audit history and claim-and-draft routes. */
  ownership?: OwnershipService | null;
}

/** A run webhook body is `{ id, status, updatedAt }`: anything much larger is not one. */
const MAX_WEBHOOK_BYTES = 64 * 1024;

export function createApp(deps: AppDeps) {
  const packs = deps.packs ?? [];
  const now = deps.now ?? (() => new Date());
  const checkDefs = new Map(packs.flatMap((p) => p.checks.map((c) => [c.id, c] as const)));
  const topics = new Map(packs.flatMap((p) => Object.values(p.topics).map((t) => [t.id, t] as const)));
  const titles = new Map([...checkDefs.values()].map((c) => [c.id, c.title ?? c.id]));
  const teams = deps.teams ?? [];
  const matchTeams = teamMatcher(teams);
  const item = (row: InventoryRow, claim?: RepoClaim) => toRepoListItem(row, matchTeams, claim ?? null);
  const itemsWithClaims = async (rows: InventoryRow[]) => {
    const activeClaims = new Map((await deps.store.tx((u) => u.claims.listActive())).map((c) => [c.repoId, c]));
    return rows.map((row) => item(row, activeClaims.get(row.repo.id)));
  };
  const teamDtos = async (): Promise<TeamDto[]> => {
    const items = await itemsWithClaims(await deps.store.read.inventory());
    return teams.map((t) => ({
      id: t.id,
      name: t.name,
      owners: t.owners,
      repoPatterns: t.repos,
      targetLevel: t.targetLevel,
      contacts: t.contacts,
      repos: items.filter((i) => !i.archived && i.teams.includes(t.id)).length,
    }));
  };

  const app = new Hono<Env>();

  app.get("/healthz", (c) => c.json({ status: "ok", version: process.env.FOOTING_VERSION ?? "dev" }));

  // Open like /healthz (Easy Auth excludes it): the platform dashboard and its register step read it.
  const version: VersionInfo = deps.version ?? { version: "dev", api: 1, requires: {} };
  app.get("/v1/version", (c) => c.json(version));

  // Outside /api: Agent Plane is a service, not a person. Behind Easy Auth like every path but /healthz: Agent Plane
  // sends an app-only Entra token from its managed identity, and the handler checks the caller's app id and app role
  // in Easy Auth's principal (docs/specs/agent-tasks.md#webhooks).
  app.post("/hooks/agent-runs", async (c) => {
    if (!deps.runWebhook) return problem(404, "Not found");
    const body = await readTextWithin(c.req.raw, MAX_WEBHOOK_BYTES);
    if (body === null) return problem(413, "Payload too large");
    const answer = await deps.runWebhook(c.req.raw.headers, body);
    if (answer.status === 204) return c.body(null, 204);
    return problem(answer.status, answer.reason ?? "Refused");
  });

  app.use("/api/*", async (c, next) => {
    const principal = await deps.identity.authenticate(c.req.raw);
    if (!principal) return problem(401, "Unauthorized");
    // Signed in is not enough: a person needs a role (an app role or an allow list), and an app-only token (a
    // service) gets none on the person API (identity-easyauth).
    if (principal.roles.length === 0) return problem(403, "Forbidden", "no Footing role: ask an admin for access");
    c.set("principal", principal);
    await next();
  });

  app.use("/api/v1/admin/*", async (c, next) => {
    if (!c.get("principal").roles.includes("admin")) return problem(403, "Forbidden", "admins only");
    await next();
  });

  app.get("/api/v1/me", async (c) => {
    const p = c.get("principal");
    const mine = new Set(teamsOf(p, teams).map((t) => t.id));
    const body: MeResponse = {
      userId: p.userId,
      upn: p.upn,
      displayName: p.displayName,
      roles: p.roles,
      isAdmin: p.roles.includes("admin"),
      teams: (await teamDtos()).filter((t) => mine.has(t.id)),
      pins: await deps.store.tx((u) => u.pins.list(p.userId)),
      devUsers:
        deps.identity.devUsers?.().map((u) => ({
          userId: u.userId,
          displayName: u.displayName,
          roles: u.roles,
          teams: u.groups.filter((g) => g.startsWith("team:")).map((g) => g.slice(5)),
        })) ?? [],
    };
    return c.json(body);
  });

  app.put("/api/v1/me/pins/:repoId", async (c) => {
    const repoId = c.req.param("repoId");
    const userId = c.get("principal").userId;
    const ok = await deps.store.tx(async (u) => {
      if (!(await u.repos.get(repoId))) return false;
      await u.pins.add(userId, repoId, now().toISOString());
      return true;
    });
    if (!ok) return problem(404, "Not found", `no repository ${repoId}`);
    return c.body(null, 204);
  });

  app.delete("/api/v1/me/pins/:repoId", async (c) => {
    await deps.store.tx((u) => u.pins.remove(c.get("principal").userId, c.req.param("repoId")));
    return c.body(null, 204);
  });

  app.get("/api/v1/teams", async (c) => c.json({ items: await teamDtos() }));

  app.get("/api/v1/repos", async (c) => {
    const q = RepoListQuery.safeParse(c.req.query());
    if (!q.success)
      return problem(400, "Invalid query", q.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    const rows = await deps.store.read.inventory({
      connectionId: q.data.connection,
      q: q.data.q,
      archived: q.data.archived === undefined ? undefined : q.data.archived === "true",
    });
    // Opaque cursor: an offset for now (stable because rows are ordered by key).
    const offset = q.data.cursor ? Number.parseInt(atob(q.data.cursor), 10) || 0 : 0;
    const page = rows.slice(offset, offset + q.data.limit);
    const next = offset + q.data.limit < rows.length ? btoa(String(offset + q.data.limit)) : null;
    const body: RepoListResponse = { items: await itemsWithClaims(page), nextCursor: next };
    return c.json(body);
  });

  const checkDetail = (r: CheckResult): CheckDetailDto => {
    const d = checkDefs.get(r.checkId);
    return {
      checkId: r.checkId,
      status: r.status,
      reason: r.reason,
      evidence: r.evidence ?? null,
      title: d?.title ?? r.checkId,
      category: d?.category ?? "unknown",
      level: d?.level ?? null,
      required: d?.required ?? false,
      topic: d?.topic ?? null,
    };
  };

  // The team view of a repo: the newest assessment of each team pack that a team which owns the repo still names.
  const teamViews = async (assessments: Assessment[], owning: string[]): Promise<TeamViewDto[]> => {
    const views: TeamViewDto[] = [];
    for (const a of assessments) {
      const teamIds = teams.filter((t) => owning.includes(t.id) && t.packs.includes(a.packId)).map((t) => t.id);
      if (teamIds.length === 0) continue;
      const detail = await deps.store.read.assessmentDetail(a.id);
      views.push({
        teamIds,
        assessmentId: a.id,
        packId: a.packId,
        packVersion: a.packVersion,
        level: a.level,
        levelState: a.levelState,
        createdAt: a.createdAt,
        checks: (detail?.results ?? []).map(checkDetail),
      });
    }
    return views;
  };

  app.get("/api/v1/repos/:id", async (c) => {
    const id = c.req.param("id");
    const rows = await deps.store.read.inventory();
    const row = rows.find((r) => r.repo.id === id);
    if (!row) return problem(404, "Not found", `no repository ${id}`);
    const { snap, facts, jobs, team } = await deps.store.tx(async (u) => {
      const snap = await u.snapshots.latestForRepo(id);
      return {
        snap,
        facts: snap ? await u.snapshots.facts(snap.id) : [],
        jobs: await u.collectJobs.list({ repoId: id, limit: 20 }),
        team: await u.assessments.latestByPack(id, "policy"),
      };
    });
    const detail = row.assessment ? await deps.store.read.assessmentDetail(row.assessment.id) : null;
    const history = await deps.store.read.assessmentHistory({ repoId: id });
    const [repoItem] = await itemsWithClaims([row]);
    if (!repoItem) return problem(404, "Not found", `no repository ${id}`);
    const body: RepoDetail = {
      ...repoItem,
      fork: row.repo.fork,
      sizeKb: row.repo.sizeKb ?? null,
      firstSeenAt: row.repo.firstSeenAt,
      snapshot: snap ? { id: snap.id, commitSha: snap.commitSha, collectedAt: snap.collectedAt } : null,
      checks: (detail?.results ?? []).map(checkDetail),
      facts: facts.map((f) => ({
        key: f.key,
        value: f.value ?? null,
        source: f.source,
        observedAt: f.observedAt,
        confidence: f.confidence ?? null,
      })),
      history: history.map(({ repoId: _r, ...p }) => p).reverse(),
      jobs: jobs.map((j) => jobDto(j, new Map([[id, row.repo.key]]))),
      teamViews: await teamViews(team, repoItem.teams),
    };
    return c.json(RepoDetail.parse(body));
  });

  app.get("/api/v1/rollups/company", async (c) => {
    const q = RollupQuery.safeParse(c.req.query());
    if (!q.success) return problem(400, "Invalid query");
    const rows = await deps.store.read.inventory({ connectionId: q.data.connection });
    if (q.data.team && !teams.some((t) => t.id === q.data.team))
      return problem(404, "Not found", `no team ${q.data.team}`);
    const items = await itemsWithClaims(
      rows.filter((r) => !q.data.namespace || r.namespacePath === q.data.namespace),
    ).then((items) => items.filter((i) => !q.data.team || i.teams.includes(q.data.team)));
    const history = await deps.store.read.assessmentHistory();
    return c.json(
      rollup(
        items,
        history,
        titles,
        { connection: q.data.connection ?? null, namespace: q.data.namespace ?? null, team: q.data.team ?? null },
        now().toISOString().slice(0, 10),
        [...teams].sort((a, b) => a.name.localeCompare(b.name)),
      ),
    );
  });

  app.get("/api/v1/rulepacks", (c) => c.json({ items: packs.map(packDto) }));

  app.get("/api/v1/topics/:id", (c) => {
    const t = topics.get(c.req.param("id"));
    if (!t) return problem(404, "Not found", `no topic ${c.req.param("id")}`);
    const body: TopicDto = {
      ...topicSummary(t),
      body: t.body,
      blastRadius: t.blastRadius ?? null,
      links: t.links,
    };
    return c.json(body);
  });

  app.get("/api/v1/migration", async (c) => {
    const rows = (await deps.store.read.inventory()).filter((r) => r.connection.kind === "azure-devops");
    const repoItems = await itemsWithClaims(rows);
    const items: MigrationDto["items"] = repoItems.map((i) => ({
      id: i.id,
      key: i.key,
      name: i.name,
      url: i.url,
      project: i.namespace,
      archived: i.archived,
      lastChangedAt: i.lastChangedAt,
      owners: i.codeowners?.defaultOwners ?? [],
      status: "untracked",
      level: i.assessment?.level ?? null,
    }));
    const projects = new Map<string, MigrationDto["projects"][number]>();
    for (const r of rows) {
      const p = projects.get(r.namespacePath) ?? { project: r.namespacePath, repos: 0, archived: 0, quiet: 0 };
      p.repos++;
      if (r.repo.archived) p.archived++;
      if (r.assessment?.results.some((x) => x.checkId === "activity.recent-change" && x.status === "fail")) p.quiet++;
      projects.set(r.namespacePath, p);
    }
    const body: MigrationDto = { items, projects: [...projects.values()] };
    return c.json(body);
  });

  app.get("/api/v1/admin/connections", async (c) => {
    const [conns, rows, jobs] = await Promise.all([
      deps.store.tx((u) => u.connections.list()),
      deps.store.read.inventory(),
      deps.store.tx((u) => u.collectJobs.list({ limit: 5000 })),
    ]);
    const items: ConnectionDto[] = conns.map((k) => {
      const mine = rows.filter((r) => r.connection.id === k.id);
      const last = jobs.find((j) => j.connectionId === k.id && j.status === "collected");
      return {
        id: k.id,
        kind: k.kind,
        displayName: k.displayName,
        host: k.host,
        scope: k.scope,
        role: k.role,
        enabled: k.enabled,
        credentialRef: k.credentialRef,
        repos: mine.length,
        archived: mine.filter((r) => r.repo.archived).length,
        lastCollectedAt: last?.finishedAt ?? null,
      };
    });
    return c.json({ items });
  });

  app.get("/api/v1/admin/jobs", async (c) => {
    const q = JobsQuery.safeParse(c.req.query());
    if (!q.success) return problem(400, "Invalid query");
    const [jobs, rows] = await Promise.all([
      deps.store.tx((u) => u.collectJobs.list({ limit: 5000 })),
      deps.store.read.inventory(),
    ]);
    const keys = new Map(rows.map((r) => [r.repo.id, r.repo.key]));
    const items = jobs
      .filter(
        (j) =>
          (!q.data.status || j.status === q.data.status) &&
          (!q.data.connection || j.connectionId === q.data.connection),
      )
      .slice(0, q.data.limit)
      .map((j) => jobDto(j, keys));
    return c.json({ items });
  });

  app.get("/api/v1/admin/usage", async (c) => {
    const jobs = await deps.store.tx((u) => u.collectJobs.list({ limit: 100_000 }));
    const totals: UsageDto["totals"] = {
      jobs: jobs.length,
      apiCalls: 0,
      apiNotModified: 0,
      gitRequests: 0,
      bytesFetched: 0,
      durationMs: 0,
    };
    const byDay = new Map<string, UsageDto["byDay"][number]>();
    for (const j of jobs) {
      totals.apiCalls += j.apiCalls;
      totals.apiNotModified += j.apiNotModified;
      totals.gitRequests += j.gitRequests;
      totals.bytesFetched += j.bytesFetched;
      totals.durationMs += j.durationMs;
      const date = j.startedAt.slice(0, 10);
      const k = `${date}\u0000${j.connectionId}`;
      const d = byDay.get(k) ?? {
        date,
        connection: j.connectionId,
        jobs: 0,
        collected: 0,
        skipped: 0,
        deferred: 0,
        failed: 0,
        apiCalls: 0,
        gitRequests: 0,
        bytesFetched: 0,
      };
      d.jobs++;
      d[j.status]++;
      d.apiCalls += j.apiCalls;
      d.gitRequests += j.gitRequests;
      d.bytesFetched += j.bytesFetched;
      byDay.set(k, d);
    }
    const body: UsageDto = {
      totals,
      byDay: [...byDay.values()].sort(
        (a, b) => b.date.localeCompare(a.date) || a.connection.localeCompare(b.connection),
      ),
    };
    return c.json(body);
  });

  suggestionRoutes(app, { store: deps.store, now });
  if (deps.ownership) ownershipRoutes(app, { service: deps.ownership });
  if (deps.proposals) proposalRoutes(app, { store: deps.store, service: deps.proposals });
  // After the /api/* sign-in: /api/v1/cli* needs a Footing role; /cli/download needs a ticket only.
  cliRoutes(app, { store: deps.cli ?? null, tickets: deps.cliTickets ?? cliTickets(), now });

  app.notFound((c) => (c.req.path.startsWith("/api/") ? problem(404, "Not found") : c.text("Not found", 404)));
  // The client gets a request id, never the error: the message and stack go to the log under that id.
  const logError = deps.logError ?? ((m: string, d: Record<string, unknown>) => console.error(m, d));
  const requestId = deps.requestId ?? (() => crypto.randomUUID());
  app.onError((err, c) => {
    const id = requestId();
    if (err instanceof UnavailableError || err instanceof StoreUnavailableError) {
      return new Response(
        JSON.stringify({ type: "about:blank", title: "Service Unavailable", status: 503, detail: err.message }),
        {
          status: 503,
          headers: {
            "content-type": "application/problem+json",
            "retry-after": String(err.retryAfterSeconds),
          },
        },
      );
    }
    logError("unhandled error", {
      requestId: id,
      method: c.req.method,
      path: c.req.path,
      error: err instanceof Error ? (err.stack ?? err.message) : String(err),
    });
    return problem(500, "Internal error", `request id ${id}`, { requestId: id });
  });
  return app;
}
