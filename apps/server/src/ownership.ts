import {
  ClaimAndDraftBody,
  ClaimBody,
  type ClaimDraftAvailability,
  OwnershipDto,
  type ProposalDto,
  ReassignClaimBody,
} from "@footing/api-contract";
import type { TeamConfig } from "@footing/config";
import { newId, type RepoClaim } from "@footing/domain";
import type { Principal, Store } from "@footing/ports";
import { ownersIn } from "@footing/rules";
import type { Context, Hono } from "hono";
import type { ProposalService } from "./proposal-service.ts";
import { toProposalDto } from "./proposals.ts";
import { teamMatcher, teamsOf } from "./teams.ts";

// Manual ownership claims and the claim-and-draft path. Claims are declared ownership, below CODEOWNERS and above
// configured repo patterns; every transition is audited and ended claims remain queryable history.

type Env = { Variables: { principal: Principal } };
type Failure = { ok: false; status: 400 | 403 | 404 | 409 | 429 | 503; code: string; detail: string };
type Result<T> = { ok: true; value: T } | Failure;

export interface OwnershipService {
  ownership(repoId: string, principal: Principal): Promise<OwnershipDto | null>;
  claim(principal: Principal, repoId: string, teamId?: string): Promise<Result<RepoClaim>>;
  release(principal: Principal, repoId: string): Promise<Result<RepoClaim>>;
  reassign(principal: Principal, repoId: string, to: ReassignClaimBody["to"]): Promise<Result<RepoClaim>>;
  claimAndDraft(
    principal: Principal,
    repoId: string,
    input: { team?: string; handle: string; notes?: string },
  ): Promise<Result<{ ownership: OwnershipDto; proposal: ProposalDto }>>;
}

const fail = (status: Failure["status"], code: string, detail: string): Failure => ({
  ok: false,
  status,
  code,
  detail,
});

export interface OwnershipServiceDeps {
  store: Store;
  teams: TeamConfig[];
  proposals: ProposalService;
  now: () => Date;
}

export function createOwnershipService(deps: OwnershipServiceDeps) {
  const teamById = new Map(deps.teams.map((t) => [t.id, t]));
  const iso = () => deps.now().toISOString();
  const canRelease = (claim: RepoClaim, principal: Principal) =>
    principal.roles.includes("admin") ||
    claim.claimedBy === principal.userId ||
    (claim.owner.kind === "person" && claim.owner.id === principal.userId) ||
    (claim.owner.kind === "team" && teamsOf(principal, deps.teams).some((t) => t.id === claim.owner.id));
  const matchTeams = teamMatcher(deps.teams);

  async function ownership(repoId: string, principal: Principal) {
    const [row, history, active] = await Promise.all([
      deps.store.read.inventory().then((rows) => rows.find((r) => r.repo.id === repoId) ?? null),
      deps.store.tx((u) => u.claims.history(repoId)),
      deps.store.tx((u) => u.claims.active(repoId)),
    ]);
    if (!row) return null;
    const hasOwners = Array.isArray(row.facts["codeowners.default_owners"]);
    const collected = hasOwners && Object.hasOwn(row.facts, "codeowners.path");
    const declaredOwners = hasOwners ? (row.facts["codeowners.default_owners"] as string[]) : [];
    const declared = declaredOwners.length > 0;
    const myTeams = teamsOf(principal, deps.teams);
    const memberOfClaimedTeam = active?.owner.kind === "team" && myTeams.some((t) => t.id === active.owner.id);
    const ownClaim = Boolean(
      active && ((active.owner.kind === "person" && active.owner.id === principal.userId) || memberOfClaimedTeam),
    );
    const availability = await deps.proposals.availability(principal, repoId, { waiveOptIn: true });
    let claimAndDraft: ClaimDraftAvailability;
    if (declared) {
      claimAndDraft = {
        ...availability,
        mode: "claim-and-draft",
        available: false,
        reason: "declared_owner",
        detail: "CODEOWNERS already names a default owner.",
      };
    } else if (!collected) {
      claimAndDraft = {
        ...availability,
        mode: "claim-and-draft",
        available: false,
        reason: "not_collected",
        detail: "Footing has not collected CODEOWNERS facts for this repository yet.",
      };
    } else if (active && !ownClaim) {
      claimAndDraft = {
        ...availability,
        mode: "claim-and-draft",
        available: false,
        reason: "claimed",
        detail: `This repository is claimed by ${active.owner.name}.`,
      };
    } else if (active) {
      claimAndDraft = { ...(await deps.proposals.availability(principal, repoId)), mode: "draft" };
    } else {
      claimAndDraft = { ...availability, mode: "claim-and-draft" };
    }
    const actions: OwnershipDto["actions"] = [];
    if (!declared && collected && principal.roles.includes("contributor") && !active) actions.push("claim");
    if (active && canRelease(active, principal)) actions.push("release");
    if (active && principal.roles.includes("admin")) actions.push("reassign");
    const handle = await deps.store.tx((u) => u.handles.get(principal.userId, row.connection.kind));
    const teams = myTeams.map((t) => ({ id: t.id, name: t.name, handle: t.owners[0] ?? null }));
    const source: OwnershipDto["source"] = declared
      ? "codeowners"
      : active
        ? "claim"
        : matchTeams({ key: row.repo.key, codeowners: { path: null, defaultOwners: declaredOwners } }).length > 0
          ? "pattern"
          : null;
    return OwnershipDto.parse({
      repoId,
      platform: row.connection.kind,
      source,
      declaredOwners,
      collected,
      claim: active ? { ...active, owner: active.owner } : null,
      history: history.map((entry) => ({ ...entry, owner: entry.owner })),
      actions,
      claimAndDraft,
      handle,
      teams,
      adminTeams: principal.roles.includes("admin") ? deps.teams.map(({ id, name }) => ({ id, name })) : [],
    });
  }

  async function repoInfo(repoId: string) {
    const row = (await deps.store.read.inventory()).find((r) => r.repo.id === repoId);
    if (!row) return null;
    const hasOwners = Array.isArray(row.facts["codeowners.default_owners"]);
    return {
      row,
      collected: hasOwners && Object.hasOwn(row.facts, "codeowners.path"),
      declared: hasOwners && (row.facts["codeowners.default_owners"] as string[]).length > 0,
    };
  }

  async function claim(principal: Principal, repoId: string, teamId?: string): Promise<Result<RepoClaim>> {
    if (!principal.roles.includes("contributor"))
      return fail(403, "not_contributor", "Claiming a repository needs the contributor role.");
    const info = await repoInfo(repoId);
    if (!info) return fail(404, "not_found", `no repository ${repoId}`);
    if (!info.collected)
      return fail(409, "not_collected", "Footing has not collected CODEOWNERS facts for this repository yet.");
    if (info.declared) return fail(409, "declared_owner", "CODEOWNERS already names a default owner.");
    if (teamId && !teamsOf(principal, deps.teams).some((t) => t.id === teamId))
      return fail(403, "not_team_member", "You can claim only for one of your teams.");
    const team = teamId ? teamById.get(teamId) : undefined;
    if (teamId && !team) return fail(400, "unknown_team", `no configured team ${teamId}`);
    const now = deps.now();
    const c: RepoClaim = {
      id: newId("claim", now.getTime()),
      repoId,
      owner: team
        ? { kind: "team", id: team.id, name: team.name }
        : { kind: "person", id: principal.userId, name: principal.displayName },
      claimedBy: principal.userId,
      claimedByName: principal.displayName,
      claimedAt: now.toISOString(),
      endedAt: null,
      endedBy: null,
      endReason: null,
    };
    try {
      await deps.store.tx(async (u) => {
        if (await u.claims.active(repoId)) throw new Error("claim_exists");
        await u.claims.put(c);
        await u.audit.record({
          id: newId("audit", now.getTime()),
          actor: principal.userId,
          action: "ownership.claim",
          target: repoId,
          data: { claimId: c.id, owner: c.owner },
          at: now.toISOString(),
        });
      });
    } catch (err) {
      if (err instanceof Error && (err.message === "claim_exists" || err.message.includes("repo_claims_active")))
        return fail(409, "claimed", "This repository already has an active claim.");
      throw err;
    }
    return { ok: true, value: c };
  }

  async function release(principal: Principal, repoId: string): Promise<Result<RepoClaim>> {
    const current = await deps.store.tx((u) => u.claims.active(repoId));
    if (!current) return fail(409, "not_claimed", "This repository has no active claim.");
    if (!canRelease(current, principal))
      return fail(403, "not_claimant", "Only the claimant or a member of its team can release this claim.");
    const at = iso();
    const ended = { ...current, endedAt: at, endedBy: principal.userId, endReason: "released" as const };
    await deps.store.tx(async (u) => {
      await u.claims.put(ended);
      await u.audit.record({
        id: newId("audit", Date.parse(at)),
        actor: principal.userId,
        action: "ownership.release",
        target: repoId,
        data: { claimId: current.id, owner: current.owner },
        at,
      });
    });
    return { ok: true, value: ended };
  }

  async function reassign(
    principal: Principal,
    repoId: string,
    to: ReassignClaimBody["to"],
  ): Promise<Result<RepoClaim>> {
    if (!principal.roles.includes("admin"))
      return fail(403, "admin_required", "Reassigning a claim needs the admin role.");
    const current = await deps.store.tx((u) => u.claims.active(repoId));
    if (!current) return fail(409, "not_claimed", "This repository has no active claim.");
    const team = to.kind === "team" ? teamById.get(to.id) : undefined;
    if (to.kind === "team" && !team) return fail(400, "unknown_team", `no configured team ${to.id}`);
    const now = deps.now();
    const at = now.toISOString();
    const ended: RepoClaim = { ...current, endedAt: at, endedBy: principal.userId, endReason: "reassigned" };
    const next: RepoClaim = {
      id: newId("claim", now.getTime()),
      repoId,
      owner:
        to.kind === "team"
          ? { kind: "team", id: team?.id as string, name: team?.name as string }
          : { kind: "person", id: to.id, name: to.name ?? to.id },
      claimedBy: principal.userId,
      claimedByName: principal.displayName,
      claimedAt: at,
      endedAt: null,
      endedBy: null,
      endReason: null,
    };
    await deps.store.tx(async (u) => {
      await u.claims.put(ended);
      await u.claims.put(next);
      await u.audit.record({
        id: newId("audit", now.getTime()),
        actor: principal.userId,
        action: "ownership.reassign",
        target: repoId,
        data: { previousClaimId: current.id, claimId: next.id, from: current.owner, to: next.owner },
        at,
      });
    });
    return { ok: true, value: next };
  }

  async function claimAndDraft(
    principal: Principal,
    repoId: string,
    input: { team?: string; handle: string; notes?: string },
  ): Promise<Result<{ ownership: OwnershipDto; proposal: ProposalDto }>> {
    const state = await ownership(repoId, principal);
    if (!state) return fail(404, "not_found", `no repository ${repoId}`);
    if (!state.claimAndDraft.available) {
      const reason = state.claimAndDraft.reason ?? "unavailable";
      const status =
        reason === "no_agent_host" ? 503 : reason === "limit_reached" ? 429 : reason === "not_contributor" ? 403 : 409;
      return fail(status, reason, state.claimAndDraft.detail ?? "Claim and draft is not available.");
    }
    const normalized = input.handle.trim().toLowerCase();
    const named = ownersIn(input.handle);
    if (/\s/.test(input.handle.trim()) || named.size !== 1 || !named.has(normalized))
      return fail(400, "invalid_handle", "Enter one CODEOWNERS owner: @user, @org/team, or an e-mail address.");
    const notes = input.notes?.trim() || `* ${input.handle.trim()}`;
    const noteOwners = ownersIn(notes);
    if (noteOwners.size !== 1 || !noteOwners.has(normalized))
      return fail(400, "handle_not_in_notes", "The notes must name only the selected CODEOWNERS handle.");
    const prepared = await deps.proposals.prepare(
      principal,
      repoId,
      { topicId: "codeowners", notes },
      { waiveOptIn: true },
    );
    if (!prepared.ok) return prepared;

    const active = await deps.store.tx((u) => u.claims.active(repoId));
    let claimResult: RepoClaim | null = active;
    if (!active) {
      const created = await claim(principal, repoId, input.team);
      if (!created.ok) return created;
      claimResult = created.value;
    } else if (input.team && !(active.owner.kind === "team" && active.owner.id === input.team)) {
      return fail(409, "claimed", "This repository is claimed by a different owner.");
    }
    if (claimResult?.owner.kind === "person" && claimResult.owner.id === principal.userId) {
      await deps.store.tx((u) => u.handles.set(principal.userId, state.platform, input.handle.trim(), iso()));
    }
    const proposal = await deps.proposals.start(principal, repoId, { topicId: "codeowners", notes });
    if (!proposal.ok) return proposal;
    const updated = await ownership(repoId, principal);
    if (!updated) return fail(404, "not_found", `no repository ${repoId}`);
    const repoAndRuns = await deps.store.tx(async (u) => ({
      repo: await u.repos.get(repoId),
      runs: await u.agentRuns.ofProposal(proposal.value.id),
    }));
    if (!repoAndRuns.repo) return fail(404, "not_found", `no repository ${repoId}`);
    const proposalDto = toProposalDto(proposal.value, repoAndRuns.runs, repoAndRuns.repo, deps.proposals, principal);
    return { ok: true, value: { ownership: updated, proposal: proposalDto } };
  }

  return { ownership, claim, release, reassign, claimAndDraft };
}

function problem(status: number, title: string, detail?: string, code?: string) {
  return new Response(JSON.stringify({ type: "about:blank", title, status, detail, ...(code ? { code } : {}) }), {
    status,
    headers: { "content-type": "application/problem+json" },
  });
}

export function ownershipRoutes(app: Hono<Env>, deps: { service: OwnershipService }) {
  const svc = deps.service;
  const fromFailure = (f: Failure) =>
    problem(
      f.status,
      f.status === 403
        ? "Forbidden"
        : f.status === 404
          ? "Not found"
          : f.status === 429
            ? "Too many drafts"
            : "Conflict",
      f.detail,
      f.code,
    );
  async function jsonBody(c: Context<Env>) {
    const text = await c.req.text();
    if (!text.trim()) return { ok: true as const, value: {} };
    try {
      return { ok: true as const, value: JSON.parse(text) as unknown };
    } catch {
      return { ok: false as const };
    }
  }
  app.get("/api/v1/repos/:id/ownership", async (c) => {
    const dto = await svc.ownership(c.req.param("id"), c.get("principal"));
    return dto ? c.json(dto) : problem(404, "Not found", `no repository ${c.req.param("id")}`);
  });
  app.post("/api/v1/repos/:target", async (c) => {
    const target = c.req.param("target");
    const split = target.lastIndexOf(":");
    if (split < 1) return problem(404, "Not found", `no repository method ${target}`);
    const repoId = target.slice(0, split);
    const action = target.slice(split + 1);
    const principal = c.get("principal");
    if (action === "claim") {
      const body = await jsonBody(c);
      if (!body.ok) return problem(400, "Invalid body", "the body is not JSON");
      const parsed = ClaimBody.safeParse(body.value);
      if (!parsed.success) return problem(400, "Invalid body", parsed.error.issues.map((i) => i.message).join("; "));
      const out = await svc.claim(principal, repoId, parsed.data.team);
      if (!out.ok) return fromFailure(out);
      const state = await svc.ownership(repoId, principal);
      return state ? c.json(state, 201) : problem(404, "Not found");
    }
    if (action === "release") {
      const out = await svc.release(principal, repoId);
      if (!out.ok) return fromFailure(out);
      const state = await svc.ownership(repoId, principal);
      return state ? c.json(state) : problem(404, "Not found");
    }
    if (action === "reassign") {
      const body = await jsonBody(c);
      if (!body.ok) return problem(400, "Invalid body", "the body is not JSON");
      const parsed = ReassignClaimBody.safeParse(body.value);
      if (!parsed.success) return problem(400, "Invalid body", parsed.error.issues.map((i) => i.message).join("; "));
      const out = await svc.reassign(principal, repoId, parsed.data.to);
      if (!out.ok) return fromFailure(out);
      const state = await svc.ownership(repoId, principal);
      return state ? c.json(state) : problem(404, "Not found");
    }
    if (action === "claim-and-draft") {
      if (!principal.roles.includes("contributor"))
        return problem(403, "Forbidden", "Claiming and drafting needs the contributor role.", "not_contributor");
      const body = await jsonBody(c);
      if (!body.ok) return problem(400, "Invalid body", "the body is not JSON");
      const parsed = ClaimAndDraftBody.safeParse(body.value);
      if (!parsed.success) return problem(400, "Invalid body", parsed.error.issues.map((i) => i.message).join("; "));
      const out = await svc.claimAndDraft(principal, repoId, parsed.data);
      if (!out.ok) return fromFailure(out);
      return c.json(out.value, 202);
    }
    return problem(404, "Not found", `no repository method ${target}`);
  });
}
