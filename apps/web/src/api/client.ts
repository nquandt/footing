import type {
  ClaimActionName,
  ClaimAndDraftBody,
  ClaimAndDraftResponse,
  CliInfoDto,
  CliTicketDto,
  CollectJobDto,
  ConnectionDto,
  DraftAvailability,
  MeResponse,
  MigrationDto,
  OwnershipDto,
  ProposalActionName,
  ProposalDto,
  ProposalListResponse,
  RepoDetail,
  RepoListResponse,
  RollupDto,
  RulePackDto,
  StartProposalBody,
  SuggestionActionName,
  SuggestionDto,
  SuggestionListResponse,
  TeamDto,
  TopicDto,
  UsageDto,
} from "@footing/api-contract";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { pollInterval } from "../ui/drafts.ts";

// Typed calls to apps/server (docs/specs/api.md) and the TanStack Query hooks the lenses use.
// The contract package is shared with the server, so these types match what it returns.

/** A failed call: `message` is the server's own words (problem+json `detail`), `code` its machine-readable reason. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string | null = null,
  ) {
    super(message);
  }
}

/** What a failed response says, in words for a person: the problem's detail, else its title, else the status. */
export function problemMessage(
  status: number,
  statusText: string,
  body: unknown,
): { message: string; code: string | null } {
  const p = (body && typeof body === "object" ? body : {}) as { title?: unknown; detail?: unknown; code?: unknown };
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const fallback =
    status === 404
      ? "Not found."
      : status === 403
        ? "You don't have access to this."
        : status >= 500
          ? `The server had a problem (${status}${statusText ? ` ${statusText}` : ""}). Try again in a moment.`
          : `The request failed (${status}${statusText ? ` ${statusText}` : ""}).`;
  return { message: text(p.detail) ?? text(p.title) ?? fallback, code: text(p.code) };
}

async function failure(res: Response): Promise<ApiError> {
  const body = await res.json().catch(() => null);
  const { message, code } = problemMessage(res.status, res.statusText, body);
  return new ApiError(res.status, message, code);
}

async function get<T>(path: string, params: Record<string, string | undefined> = {}): Promise<T> {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") qs.set(k, v);
  const res = await fetch(`${path}${qs.size ? `?${qs}` : ""}`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await failure(res);
  return (await res.json()) as T;
}

async function post<T>(path: string, body: object = {}): Promise<T> {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await failure(res);
  return (await res.json()) as T;
}

/** All repos: the API pages at 200, so follow the cursor (the POC holds hundreds, not tens of thousands). */
export async function fetchAllRepos(): Promise<RepoListResponse["items"]> {
  const items: RepoListResponse["items"] = [];
  let cursor: string | undefined;
  do {
    const page = await get<RepoListResponse>("/api/v1/repos", { limit: "200", cursor });
    items.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return items;
}

export const useMe = () => useQuery({ queryKey: ["me"], queryFn: () => get<MeResponse>("/api/v1/me") });
export const useTeams = () =>
  useQuery({ queryKey: ["teams"], queryFn: () => get<{ items: TeamDto[] }>("/api/v1/teams") });

/** Pin or unpin a repo for the signed-in person; the star updates at once and rolls back on an error. */
export function usePinToggle() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ repoId, pinned }: { repoId: string; pinned: boolean }) => {
      const res = await fetch(`/api/v1/me/pins/${encodeURIComponent(repoId)}`, { method: pinned ? "PUT" : "DELETE" });
      if (!res.ok) throw await failure(res);
    },
    onMutate: async ({ repoId, pinned }) => {
      await qc.cancelQueries({ queryKey: ["me"] });
      const before = qc.getQueryData<MeResponse>(["me"]);
      if (before)
        qc.setQueryData<MeResponse>(["me"], {
          ...before,
          pins: pinned ? [...new Set([...before.pins, repoId])] : before.pins.filter((p) => p !== repoId),
        });
      return { before };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.before) qc.setQueryData(["me"], ctx.before);
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ["me"] }),
  });
}

/** Local dev: act as another mock user (a cookie the dev identity reads), then refetch everything. */
export function switchDevUser(userId: string, qc: ReturnType<typeof useQueryClient>) {
  // biome-ignore lint/suspicious/noDocumentCookie: one fixed, encoded value; Cookie Store API isn't in every browser
  document.cookie = `footing_dev_user=${encodeURIComponent(userId)}; path=/; SameSite=Lax`;
  qc.clear();
}
export const useRepos = () => useQuery({ queryKey: ["repos"], queryFn: fetchAllRepos });
export const useRepo = (id: string) =>
  useQuery({ queryKey: ["repo", id], queryFn: () => get<RepoDetail>(`/api/v1/repos/${encodeURIComponent(id)}`) });
export const useRollup = (scope: { connection?: string; namespace?: string; team?: string }) =>
  useQuery({ queryKey: ["rollup", scope], queryFn: () => get<RollupDto>("/api/v1/rollups/company", scope) });
export const useRulePacks = () =>
  useQuery({
    queryKey: ["rulepacks"],
    queryFn: () => get<{ items: RulePackDto[] }>("/api/v1/rulepacks"),
    staleTime: 5 * 60_000,
  });
export const useTopic = (id: string | null) =>
  useQuery({
    queryKey: ["topic", id],
    queryFn: () => get<TopicDto>(`/api/v1/topics/${encodeURIComponent(id ?? "")}`),
    enabled: id !== null,
    staleTime: 5 * 60_000,
  });
export const useMigration = () =>
  useQuery({ queryKey: ["migration"], queryFn: () => get<MigrationDto>("/api/v1/migration") });
export const useConnections = () =>
  useQuery({ queryKey: ["connections"], queryFn: () => get<{ items: ConnectionDto[] }>("/api/v1/admin/connections") });
export const useJobs = (filter: { status?: string; connection?: string }) =>
  useQuery({
    queryKey: ["jobs", filter],
    queryFn: () => get<{ items: CollectJobDto[] }>("/api/v1/admin/jobs", { ...filter, limit: "500" }),
  });
export const useUsage = () => useQuery({ queryKey: ["usage"], queryFn: () => get<UsageDto>("/api/v1/admin/usage") });

/** Suggestions (opportunities) across repos; `state` is a comma list, default everything not done or resolved. */
export const useSuggestions = (filter: { state?: string; topic?: string; repo?: string } = {}) =>
  useQuery({
    queryKey: ["suggestions", filter],
    queryFn: () => get<SuggestionListResponse>("/api/v1/suggestions", filter),
  });

/** Snooze, won't adopt, reopen, assign or unassign a suggestion; refetches the lists after. */
export function useSuggestionAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, action, body }: { id: string; action: SuggestionActionName; body?: object }) =>
      post<SuggestionDto>(`/api/v1/suggestions/${encodeURIComponent(id)}:${action}`, body),
    onSettled: () => qc.invalidateQueries({ queryKey: ["suggestions"] }),
  });
}

// ---- Drafts (proposals, Phase 3) ----

/** Can the signed-in person start a Draft on this repo, and if not, why. */
export const useDraftAvailability = (repoId: string, enabled = true) =>
  useQuery({
    queryKey: ["drafts", repoId],
    queryFn: () => get<DraftAvailability>(`/api/v1/repos/${encodeURIComponent(repoId)}/drafts`),
    enabled,
    staleTime: 30_000,
  });

/** Proposals, newest first. `status` is a comma list; `mine` only the caller's. */
export const useProposals = (filter: { repo?: string; topic?: string; status?: string; mine?: boolean } = {}) =>
  useQuery({
    queryKey: ["proposals", filter],
    queryFn: () =>
      get<ProposalListResponse>("/api/v1/proposals", {
        repo: filter.repo,
        topic: filter.topic,
        status: filter.status,
        mine: filter.mine ? "true" : undefined,
      }),
  });

/** One proposal; refetched every few seconds while its run drafts or applies, not at all otherwise. */
export const useProposal = (id: string) =>
  useQuery({
    queryKey: ["proposal", id],
    queryFn: () => get<ProposalDto>(`/api/v1/proposals/${encodeURIComponent(id)}`),
    refetchInterval: (q) => pollInterval(q.state.data?.status),
  });

export const patchUrl = (id: string) => `/api/v1/proposals/${encodeURIComponent(id)}/patch`;

function useProposalRefresh() {
  const qc = useQueryClient();
  return (p: ProposalDto) => {
    qc.setQueryData(["proposal", p.id], p);
    void qc.invalidateQueries({ queryKey: ["proposals"] });
    void qc.invalidateQueries({ queryKey: ["suggestions"] });
    void qc.invalidateQueries({ queryKey: ["drafts", p.repoId] });
  };
}

/** Start a Draft for one practice on one repo (202 with the proposal). */
export function useStartProposal() {
  const refresh = useProposalRefresh();
  return useMutation({
    mutationFn: ({ repoId, body }: { repoId: string; body: StartProposalBody }) =>
      post<ProposalDto>(`/api/v1/repos/${encodeURIComponent(repoId)}/proposals`, body),
    onSuccess: refresh,
  });
}

/** Ownership claims for a repo, including the caller's claim actions and remembered CODEOWNERS handle. */
export const useOwnership = (repoId: string) =>
  useQuery({
    queryKey: ["ownership", repoId],
    queryFn: () => get<OwnershipDto>(`/api/v1/repos/${encodeURIComponent(repoId)}/ownership`),
  });

function useOwnershipRefresh() {
  const qc = useQueryClient();
  return (repoId: string, dto?: OwnershipDto) => {
    if (dto) qc.setQueryData(["ownership", repoId], dto);
    void qc.invalidateQueries({ queryKey: ["ownership", repoId] });
    void qc.invalidateQueries({ queryKey: ["repo", repoId] });
    void qc.invalidateQueries({ queryKey: ["repos"] });
    void qc.invalidateQueries({ queryKey: ["teams"] });
    void qc.invalidateQueries({ queryKey: ["rollup"] });
    void qc.invalidateQueries({ queryKey: ["proposals"] });
    void qc.invalidateQueries({ queryKey: ["suggestions"] });
    void qc.invalidateQueries({ queryKey: ["drafts", repoId] });
  };
}

export function useClaimAction() {
  const refresh = useOwnershipRefresh();
  return useMutation({
    mutationFn: ({ repoId, action, body }: { repoId: string; action: ClaimActionName; body?: object }) =>
      post<OwnershipDto>(`/api/v1/repos/${encodeURIComponent(repoId)}:${action}`, body),
    onSuccess: (dto, variables) => refresh(variables.repoId, dto),
  });
}

export function useClaimAndDraft() {
  const refreshOwnership = useOwnershipRefresh();
  const refreshProposal = useProposalRefresh();
  return useMutation({
    mutationFn: ({ repoId, body }: { repoId: string; body: ClaimAndDraftBody }) =>
      post<ClaimAndDraftResponse>(`/api/v1/repos/${encodeURIComponent(repoId)}:claim-and-draft`, body),
    onSuccess: (result, variables) => {
      refreshOwnership(variables.repoId, result.ownership);
      refreshProposal(result.proposal);
    },
  });
}

/** Apply (open the draft pull request) or discard a proposal. */
export function useProposalAction() {
  const refresh = useProposalRefresh();
  return useMutation({
    mutationFn: ({ id, action }: { id: string; action: ProposalActionName }) =>
      post<ProposalDto>(`/api/v1/proposals/${encodeURIComponent(id)}:${action}`),
    onSuccess: refresh,
  });
}

/** Answer the author agent's open question; the same Draft run goes on. */
export function useProposalAnswer() {
  const refresh = useProposalRefresh();
  return useMutation({
    mutationFn: ({ id, questionId, answer }: { id: string; questionId: string; answer: string }) =>
      post<ProposalDto>(`/api/v1/proposals/${encodeURIComponent(id)}:answer`, { questionId, answer }),
    onSuccess: refresh,
  });
}

/** Check titles and level names from the loaded rule packs. */
export function usePackInfo() {
  const q = useRulePacks();
  const packs = q.data?.items ?? [];
  const checks = packs.flatMap((p) => p.checks);
  // A level is "live" when the pack has a required check for it and for every level below it.
  const live: number[] = [];
  for (const l of packs[0]?.levels ?? []) {
    if (!checks.some((c) => c.required && c.level === l.id)) break;
    live.push(l.id);
  }
  return {
    liveLevels: live,
    checkTitles: new Map(packs.flatMap((p) => p.checks.map((c) => [c.id, c.title] as const))),
    checks: packs.flatMap((p) => p.checks),
    levelNames: new Map(packs[0]?.levels.map((l) => [l.id, l.name] as const) ?? []),
    topics: new Map(packs.flatMap((p) => p.topics.map((t) => [t.id, t] as const))),
    packs,
  };
}

/** The CLI release of this Footing (the "Install the CLI" page). */
export const useCliInfo = () => useQuery({ queryKey: ["cli"], queryFn: () => get<CliInfoDto>("/api/v1/cli") });

/** A download address for one file that needs no sign-in for 10 minutes (for a terminal command). */
export async function cliTicket(version: string, file: string): Promise<CliTicketDto> {
  const res = await fetch(`/api/v1/cli/${encodeURIComponent(version)}/${encodeURIComponent(file)}/ticket`, {
    method: "POST",
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw await failure(res);
  return (await res.json()) as CliTicketDto;
}
