import type {
  CliInfoDto,
  CliTicketDto,
  CollectJobDto,
  ConnectionDto,
  MeResponse,
  MigrationDto,
  RepoDetail,
  RepoListResponse,
  RollupDto,
  RulePackDto,
  SuggestionActionName,
  SuggestionDto,
  SuggestionListResponse,
  TeamDto,
  TopicDto,
  UsageDto,
} from "@footing/api-contract";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

// Typed calls to apps/server (docs/specs/api.md) and the TanStack Query hooks the lenses use.
// The contract package is shared with the server, so these types match what it returns.

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function get<T>(path: string, params: Record<string, string | undefined> = {}): Promise<T> {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") qs.set(k, v);
  const res = await fetch(`${path}${qs.size ? `?${qs}` : ""}`, { headers: { accept: "application/json" } });
  if (!res.ok) {
    let detail = `${res.status} ${res.statusText}`;
    try {
      const p = (await res.json()) as { title?: string; detail?: string };
      detail = [p.title, p.detail].filter(Boolean).join(": ") || detail;
    } catch {
      // not problem+json
    }
    throw new ApiError(res.status, `GET ${path} failed: ${detail}`);
  }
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
      if (!res.ok) throw new ApiError(res.status, `pin failed: ${res.status}`);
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
    mutationFn: async ({ id, action, body }: { id: string; action: SuggestionActionName; body?: object }) => {
      const res = await fetch(`/api/v1/suggestions/${encodeURIComponent(id)}:${action}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body ?? {}),
      });
      if (!res.ok) {
        const p = (await res.json().catch(() => ({}))) as { title?: string; detail?: string };
        throw new ApiError(res.status, p.detail ?? p.title ?? `${action} failed: ${res.status}`);
      }
      return (await res.json()) as SuggestionDto;
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ["suggestions"] }),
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
  if (!res.ok) throw new ApiError(res.status, `could not get a download ticket: ${res.status} ${res.statusText}`);
  return (await res.json()) as CliTicketDto;
}
