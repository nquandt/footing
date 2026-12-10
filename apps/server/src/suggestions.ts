import {
  AssignBody,
  ReopenBody,
  SnoozeBody,
  type SuggestionActionName,
  type SuggestionDto,
  SuggestionListQuery,
  type SuggestionListResponse,
  WontAdoptBody,
} from "@footing/api-contract";
import {
  allowedActions,
  newId,
  type Repository,
  type Suggestion,
  type SuggestionAction,
  type SuggestionState,
  transition,
  wake,
} from "@footing/domain";
import type { Principal, Store } from "@footing/ports";
import type { Hono } from "hono";

// Suggestions (opportunities) over HTTP, docs/specs/api.md: read by viewers; snooze, won't adopt, reopen, assign
// and unassign by contributors. Every change writes an audit event. The service derives them from assessments
// (@footing/rules recordSuggestions); Propose and Apply move them through proposed and pr_open (F3.3, F3.4).

type Env = { Variables: { principal: Principal } };

const PEOPLE_ACTIONS: Record<SuggestionActionName, SuggestionAction["type"]> = {
  snooze: "snooze",
  "wont-adopt": "wont_adopt",
  reopen: "reopen",
  assign: "assign",
  unassign: "unassign",
};
const DEFAULT_STATES: SuggestionState[] = ["open", "snoozed", "wont_adopt", "proposed", "pr_open", "declined"];

function problem(status: number, title: string, detail?: string) {
  return new Response(JSON.stringify({ type: "about:blank", title, status, detail }), {
    status,
    headers: { "content-type": "application/problem+json" },
  });
}

const issues = (e: { issues: Array<{ path: PropertyKey[]; message: string }> }) =>
  e.issues.map((i) => `${i.path.map(String).join(".") || "body"}: ${i.message}`).join("; ");

export function toSuggestionDto(s: Suggestion, repo: Pick<Repository, "key" | "name">): SuggestionDto {
  const can = new Set(allowedActions(s));
  return {
    id: s.id,
    repoId: s.repoId,
    repoKey: repo.key,
    repoName: repo.name,
    topicId: s.topicId,
    checkIds: s.checkIds,
    state: s.state,
    stateReason: s.stateReason,
    snoozedUntil: s.snoozedUntil,
    assigneeId: s.assigneeId,
    firstSeenAssessmentId: s.firstSeenAssessmentId,
    lastSeenAssessmentId: s.lastSeenAssessmentId,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    actions: (Object.keys(PEOPLE_ACTIONS) as SuggestionActionName[]).filter((a) => can.has(PEOPLE_ACTIONS[a])),
  };
}

function statesOf(q: SuggestionListQuery): Set<SuggestionState> | null {
  if (q.state === "all") return null;
  return new Set(q.state ? (q.state.split(",") as SuggestionState[]) : DEFAULT_STATES);
}

export function suggestionRoutes(app: Hono<Env>, deps: { store: Store; now: () => Date }) {
  async function list(filter: { repoId?: string; topicId?: string }, q: SuggestionListQuery) {
    const now = deps.now();
    const states = statesOf(q);
    const { suggestions, repos } = await deps.store.tx(async (u) => ({
      suggestions: await u.suggestions.list(filter),
      repos: new Map((await u.repos.list()).map((r) => [r.id, r])),
    }));
    const items: SuggestionDto[] = [];
    for (const stored of suggestions) {
      const s = wake(stored, now);
      const repo = repos.get(s.repoId);
      if (repo && (!states || states.has(s.state))) items.push(toSuggestionDto(s, repo));
    }
    const body: SuggestionListResponse = { items };
    return body;
  }

  app.get("/api/v1/suggestions", async (c) => {
    const q = SuggestionListQuery.safeParse(c.req.query());
    if (!q.success) return problem(400, "Invalid query", issues(q.error));
    return c.json(await list({ repoId: q.data.repo, topicId: q.data.topic }, q.data));
  });

  app.get("/api/v1/repos/:id/suggestions", async (c) => {
    const id = c.req.param("id");
    const q = SuggestionListQuery.safeParse(c.req.query());
    if (!q.success) return problem(400, "Invalid query", issues(q.error));
    if (!(await deps.store.tx((u) => u.repos.get(id)))) return problem(404, "Not found", `no repository ${id}`);
    return c.json(await list({ repoId: id, topicId: q.data.topic }, q.data));
  });

  // Google-style custom methods: POST /api/v1/suggestions/{id}:{action}.
  app.post("/api/v1/suggestions/:target", async (c) => {
    const target = c.req.param("target");
    const sep = target.lastIndexOf(":");
    const id = sep > 0 ? target.slice(0, sep) : "";
    const name = target.slice(sep + 1) as SuggestionActionName;
    if (!id || !(name in PEOPLE_ACTIONS)) return problem(404, "Not found", `no suggestion method ${target}`);
    const principal = c.get("principal");
    if (!principal.roles.includes("contributor"))
      return problem(403, "Forbidden", "changing a suggestion needs the contributor role");

    let raw: unknown = {};
    const text = await c.req.text();
    if (text.trim()) {
      try {
        raw = JSON.parse(text);
      } catch {
        return problem(400, "Invalid body", "the body is not JSON");
      }
    }
    const parsed = parseAction(name, raw, principal.userId);
    if (!parsed.ok) return problem(400, "Invalid body", parsed.error);

    const now = deps.now();
    const out = await deps.store.tx(async (u) => {
      const stored = await u.suggestions.get(id);
      const repo = stored ? await u.repos.get(stored.repoId) : null;
      if (!stored || !repo) return { status: 404 as const, detail: `no suggestion ${id}` };
      const r = transition(stored, parsed.action, now);
      if (!r.ok) return { status: 409 as const, detail: r.error };
      await u.suggestions.put(r.suggestion);
      await u.audit.record({
        id: newId("audit", now.getTime()),
        actor: principal.userId,
        action: `suggestion.${name}`,
        target: id,
        data: {
          repoId: stored.repoId,
          topicId: stored.topicId,
          from: wake(stored, now).state,
          to: r.suggestion.state,
          ...parsed.data,
        },
        at: now.toISOString(),
      });
      return { status: 200 as const, dto: toSuggestionDto(r.suggestion, repo) };
    });
    if (out.status === 404) return problem(404, "Not found", out.detail);
    if (out.status === 409) return problem(409, "Conflict", out.detail);
    return c.json(out.dto);
  });
}

type Parsed = { ok: true; action: SuggestionAction; data: Record<string, unknown> } | { ok: false; error: string };

function parseAction(name: SuggestionActionName, raw: unknown, self: string): Parsed {
  switch (name) {
    case "snooze": {
      const b = SnoozeBody.safeParse(raw);
      if (!b.success) return { ok: false, error: issues(b.error) };
      const until = b.data.until.length === 10 ? `${b.data.until}T00:00:00.000Z` : b.data.until;
      return {
        ok: true,
        action: { type: "snooze", until, reason: b.data.reason },
        data: { until, reason: b.data.reason },
      };
    }
    case "wont-adopt": {
      const b = WontAdoptBody.safeParse(raw);
      if (!b.success) return { ok: false, error: issues(b.error) };
      return { ok: true, action: { type: "wont_adopt", reason: b.data.reason }, data: { reason: b.data.reason } };
    }
    case "reopen": {
      const b = ReopenBody.safeParse(raw);
      if (!b.success) return { ok: false, error: issues(b.error) };
      return { ok: true, action: { type: "reopen", reason: b.data.reason }, data: { reason: b.data.reason } };
    }
    case "assign": {
      const b = AssignBody.safeParse(raw);
      if (!b.success) return { ok: false, error: issues(b.error) };
      const userId = b.data.userId ?? self;
      return { ok: true, action: { type: "assign", userId }, data: { userId } };
    }
    case "unassign":
      return { ok: true, action: { type: "unassign" }, data: {} };
  }
}
