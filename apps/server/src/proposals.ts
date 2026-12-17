import {
  DraftAnswerBody,
  type DraftAvailability,
  type ProposalDto,
  ProposalListQuery,
  type ProposalListResponse,
  StartProposalBody,
} from "@footing/api-contract";
import type { AgentRunRecord, Proposal, ProposalStatus, Repository } from "@footing/domain";
import type { Principal, Store } from "@footing/ports";
import type { Hono } from "hono";
import type { Failure, ProposalService } from "./proposal-service.ts";

// Proposals (Drafts) over HTTP, docs/specs/api.md#proposals. Read by viewers; started, applied and discarded by
// contributors (apply and discard by the person who started it). The poller in main.ts moves them along.

type Env = { Variables: { principal: Principal } };

function problem(status: number, title: string, detail?: string, code?: string) {
  return new Response(JSON.stringify({ type: "about:blank", title, status, detail, ...(code ? { code } : {}) }), {
    status,
    headers: { "content-type": "application/problem+json" },
  });
}

const issues = (e: { issues: Array<{ path: PropertyKey[]; message: string }> }) =>
  e.issues.map((i) => `${i.path.map(String).join(".") || "body"}: ${i.message}`).join("; ");

const TITLES: Record<number, string> = {
  400: "Invalid request",
  403: "Forbidden",
  404: "Not found",
  409: "Conflict",
  429: "Too many drafts",
  503: "Drafts are off",
};
const fromFailure = (f: Failure) => problem(f.status, TITLES[f.status] ?? "Error", f.detail, f.code);

export function toProposalDto(
  p: Proposal,
  runs: AgentRunRecord[],
  repo: Pick<Repository, "key" | "name" | "url">,
  svc: ProposalService,
  principal: Principal,
): ProposalDto {
  return {
    id: p.id,
    repoId: p.repoId,
    repoKey: repo.key,
    repoName: repo.name,
    repoUrl: repo.url,
    topicId: p.topicId,
    topicTitle: svc.topicTitle(p.topicId),
    suggestionId: p.suggestionId,
    status: p.status,
    owner: p.owner,
    requestedBy: p.requestedBy,
    requestedByName: p.requestedByName,
    notes: p.notes,
    baseBranch: p.baseBranch,
    baseRef: p.baseRef,
    definition: p.definition,
    title: p.title,
    explanation: p.explanation,
    noChange: p.noChange ?? null,
    verification: p.verification ?? null,
    waiting: p.waiting ?? null,
    answers: (p.answers ?? []).map((a) => ({ title: a.title, values: a.values, at: a.at })),
    sessionUrl: p.sessionUrl ?? null,
    stillToDo: p.stillToDo,
    files: p.files.map((f) => ({
      path: f.path,
      reason: f.reason,
      created: f.before === null,
      diff: f.diff,
      added: f.added,
      removed: f.removed,
    })),
    leftOut: p.leftOut,
    problems: p.problems,
    error: p.error,
    pr: p.pr,
    branch: p.pr?.branch ?? svc.branchOf(p),
    runs: runs.map((r) => ({
      purpose: r.purpose,
      status: r.status,
      externalRunId: r.externalRunId,
      error: r.errorCode ? { code: r.errorCode, message: r.errorMessage ?? r.errorCode } : null,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    })),
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    expiresAt: p.expiresAt,
    actions: svc.actionsFor(p, principal),
  };
}

export function proposalRoutes(app: Hono<Env>, deps: { store: Store; service: ProposalService }) {
  const svc = deps.service;

  async function dto(p: Proposal, principal: Principal): Promise<ProposalDto | null> {
    const { repo, runs } = await deps.store.tx(async (u) => ({
      repo: await u.repos.get(p.repoId),
      runs: await u.agentRuns.ofProposal(p.id),
    }));
    return repo ? toProposalDto(p, runs, repo, svc, principal) : null;
  }

  async function readBody(text: string): Promise<{ ok: true; value: unknown } | { ok: false }> {
    if (!text.trim()) return { ok: true, value: {} };
    try {
      return { ok: true, value: JSON.parse(text) };
    } catch {
      return { ok: false };
    }
  }

  app.get("/api/v1/repos/:id/drafts", async (c) => {
    const id = c.req.param("id");
    if (!(await deps.store.tx((u) => u.repos.get(id)))) return problem(404, "Not found", `no repository ${id}`);
    const body: DraftAvailability = await svc.availability(c.get("principal"), id);
    return c.json(body);
  });

  app.post("/api/v1/repos/:id/proposals", async (c) => {
    const principal = c.get("principal");
    if (!principal.roles.includes("contributor"))
      return problem(403, "Forbidden", "drafting needs the contributor role", "not_contributor");
    const raw = await readBody(await c.req.text());
    if (!raw.ok) return problem(400, "Invalid body", "the body is not JSON");
    const body = StartProposalBody.safeParse(raw.value);
    if (!body.success) return problem(400, "Invalid body", issues(body.error));
    const out = await svc.start(principal, c.req.param("id"), body.data);
    if (!out.ok) return fromFailure(out);
    return c.json(await dto(out.value, principal), 202);
  });

  app.get("/api/v1/proposals", async (c) => {
    const q = ProposalListQuery.safeParse(c.req.query());
    if (!q.success) return problem(400, "Invalid query", issues(q.error));
    const principal = c.get("principal");
    const { proposals, repos, runs } = await deps.store.tx(async (u) => {
      const proposals = await u.proposals.list({
        repoId: q.data.repo,
        topicId: q.data.topic,
        requestedBy: q.data.mine === "true" ? principal.userId : undefined,
        statuses: q.data.status ? (q.data.status.split(",") as ProposalStatus[]) : undefined,
        limit: 200,
      });
      // One query for the runs of the page, not one per proposal (each query is a round trip on sqliteless).
      const runs = new Map<string, AgentRunRecord[]>();
      for (const r of await u.agentRuns.ofProposals(proposals.map((p) => p.id))) {
        const list = runs.get(r.proposalId);
        if (list) list.push(r);
        else runs.set(r.proposalId, [r]);
      }
      return { proposals, repos: new Map((await u.repos.list()).map((r) => [r.id, r])), runs };
    });
    const items: ProposalDto[] = [];
    for (const p of proposals) {
      const repo = repos.get(p.repoId);
      if (repo) items.push(toProposalDto(p, runs.get(p.id) ?? [], repo, svc, principal));
    }
    const body: ProposalListResponse = { items };
    return c.json(body);
  });

  app.get("/api/v1/proposals/:id/patch", async (c) => {
    const found = await svc.get(c.req.param("id"));
    if (!found) return problem(404, "Not found", `no proposal ${c.req.param("id")}`);
    if (!found.proposal.files.length) return problem(409, "Conflict", "this proposal has no checked change");
    return new Response(svc.patch(found.proposal), {
      headers: {
        "content-type": "text/x-diff; charset=utf-8",
        "content-disposition": `attachment; filename="${found.proposal.topicId}-${found.proposal.id}.patch"`,
      },
    });
  });

  app.get("/api/v1/proposals/:id", async (c) => {
    const found = await svc.get(c.req.param("id"));
    const out = found ? await dto(found.proposal, c.get("principal")) : null;
    if (!out) return problem(404, "Not found", `no proposal ${c.req.param("id")}`);
    return c.json(out);
  });

  // Google-style custom methods: POST /api/v1/proposals/{id}:apply · :discard · :answer.
  app.post("/api/v1/proposals/:target", async (c) => {
    const target = c.req.param("target");
    const sep = target.lastIndexOf(":");
    const id = sep > 0 ? target.slice(0, sep) : "";
    const name = target.slice(sep + 1);
    if (!id || (name !== "apply" && name !== "discard" && name !== "answer"))
      return problem(404, "Not found", `no proposal method ${target}`);
    const principal = c.get("principal");
    if (!principal.roles.includes("contributor"))
      return problem(403, "Forbidden", "changing a proposal needs the contributor role", "not_contributor");
    if (name === "answer") {
      const parsed = DraftAnswerBody.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success)
        return problem(
          400,
          "Bad request",
          parsed.error.issues.map((i) => `${i.path.join(".") || "(body)"}: ${i.message}`).join("; "),
          "invalid_body",
        );
      const answered = await svc.answer(principal, id, parsed.data);
      if (!answered.ok) return fromFailure(answered);
      return c.json(await dto(answered.value, principal), 200);
    }
    const out = name === "apply" ? await svc.apply(principal, id) : await svc.discard(principal, id);
    if (!out.ok) return fromFailure(out);
    return c.json(await dto(out.value, principal), name === "apply" ? 202 : 200);
  });
}
