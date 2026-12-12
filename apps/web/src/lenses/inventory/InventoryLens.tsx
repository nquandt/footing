import type { RepoListItem } from "@footing/api-contract";
import { getRouteApi, Link, useNavigate } from "@tanstack/react-router";
import { useMemo } from "react";
import { useMe, usePackInfo, useRepos, useTeams } from "../../api/client.ts";
import { download, fmtAgo, fmtDate, toCsv } from "../../ui/format.ts";
import { LevelBadge } from "../../ui/Level.tsx";
import { PinButton } from "../../ui/PinButton.tsx";
import { ScrollTable } from "../../ui/ScrollTable.tsx";
import { STATUS_LOOK, STATUSES, type Status, StatusChip } from "../../ui/StatusChip.tsx";
import { Empty, ErrorNote, Loading, NoData } from "../../ui/states.tsx";

// Inventory lens (web-ui.md#inventory-phase-1): every repo, facets on the main columns, quick filters for
// ownership gaps, sort, CSV export. All filters live in the URL, so a view can be shared as a link.

const route = getRouteApi("/inventory");
type Search = ReturnType<typeof route.useSearch>;

export type OwnerState = "declared" | "claimed" | "no-default" | "none" | "unknown";
export const OWNER_LABEL: Record<OwnerState, string> = {
  declared: "Declared (CODEOWNERS *)",
  claimed: "Claimed in Footing",
  "no-default": "CODEOWNERS, no default owner",
  none: "No CODEOWNERS",
  unknown: "Not collected",
};

export function ownerState(r: RepoListItem): OwnerState {
  if (r.codeowners?.defaultOwners.length) return "declared";
  if (r.claim) return "claimed";
  if (!r.codeowners) return "unknown";
  if (!r.codeowners.path) return "none";
  return "no-default";
}

export function filterRepos(
  items: RepoListItem[],
  s: Search,
  me: { pins: ReadonlySet<string>; teams: ReadonlySet<string>; userId?: string } = {
    pins: new Set(),
    teams: new Set(),
  },
): RepoListItem[] {
  const q = s.q?.toLowerCase();
  return items.filter((r) => {
    if (s.pinned && !me.pins.has(r.id)) return false;
    if (
      s.team === "mine" &&
      !r.teams.some((t) => me.teams.has(t)) &&
      !(r.claim?.owner.kind === "person" && r.claim.owner.id === me.userId)
    )
      return false;
    if (s.team === "none" && (r.teams.length > 0 || r.claim !== null)) return false;
    if (s.archived === "only" ? !r.archived : s.archived !== "include" && r.archived) return false;
    if (q && !`${r.key} ${r.name} ${r.tech.join(" ")}`.toLowerCase().includes(q)) return false;
    if (s.platform && r.platform !== s.platform) return false;
    if (s.connection && r.connection.id !== s.connection) return false;
    if (s.namespace && r.namespace !== s.namespace) return false;
    if (s.level !== undefined) {
      if (s.level === "none" ? r.assessment !== null : String(r.assessment?.level ?? "") !== s.level) return false;
    }
    if (s.owner === "unowned" ? !["none", "no-default"].includes(ownerState(r)) : s.owner && ownerState(r) !== s.owner)
      return false;
    if (s.status) {
      const checks = r.assessment?.checks ?? [];
      const match = s.check
        ? checks.some((c) => c.checkId === s.check && c.status === s.status)
        : checks.some((c) => c.status === s.status);
      if (!match) return false;
    } else if (s.check && !(r.assessment?.checks ?? []).some((c) => c.checkId === s.check)) return false;
    return true;
  });
}

type SortKey = "name" | "platform" | "namespace" | "owner" | "changed" | "level" | "opps";
const sortValue: Record<SortKey, (r: RepoListItem) => string | number> = {
  name: (r) => r.name.toLowerCase(),
  platform: (r) => r.platform,
  namespace: (r) => r.namespace.toLowerCase(),
  owner: (r) => ownerState(r),
  changed: (r) => r.lastChangedAt ?? "",
  level: (r) => r.assessment?.level ?? -1,
  opps: (r) => r.assessment?.checks.filter((c) => c.status === "fail").length ?? -1,
};

const uniq = (xs: string[]) => [...new Set(xs)].sort((a, b) => a.localeCompare(b));

export function InventoryLens() {
  const search = route.useSearch();
  const navigate = useNavigate({ from: "/inventory" });
  const repos = useRepos();
  const { checkTitles } = usePackInfo();
  const me = useMe();
  const teams = useTeams();
  const teamName = new Map((teams.data?.items ?? []).map((t) => [t.id, t.name]));
  const mine = useMemo(
    () => ({
      pins: new Set(me.data?.pins ?? []),
      teams: new Set(me.data?.teams.map((t) => t.id) ?? []),
      userId: me.data?.userId,
    }),
    [me.data],
  );
  const items = repos.data ?? [];
  const set = (patch: Partial<Search>) => navigate({ search: (prev) => ({ ...prev, ...patch }), replace: true });

  const facets = useMemo(
    () => ({
      platforms: uniq(items.map((r) => r.platform)),
      connections: uniq(items.map((r) => r.connection.id)),
      namespaces: uniq(
        items.filter((r) => !search.connection || r.connection.id === search.connection).map((r) => r.namespace),
      ),
      levels: uniq(items.flatMap((r) => (r.assessment ? [String(r.assessment.level)] : []))),
      checks: uniq(items.flatMap((r) => r.assessment?.checks.map((c) => c.checkId) ?? [])),
    }),
    [items, search.connection],
  );

  const shown = useMemo(() => {
    const rows = filterRepos(items, search, mine);
    const key = (search.sort as SortKey | undefined) ?? "name";
    const f = sortValue[key] ?? sortValue.name;
    const dir = search.dir === "desc" ? -1 : 1;
    return [...rows].sort((a, b) => {
      const x = f(a);
      const y = f(b);
      return (x < y ? -1 : x > y ? 1 : 0) * dir || a.key.localeCompare(b.key);
    });
  }, [items, search, mine]);

  if (repos.isPending) return <Loading what="repositories" />;
  if (repos.isError) return <ErrorNote error={repos.error} />;
  if (items.length === 0) return <NoData />;

  const opportunities = shown.reduce(
    (n, r) => n + (r.assessment?.checks.filter((c) => c.status === "fail").length ?? 0),
    0,
  );
  const active = Object.values(search).some((v) => v !== undefined);

  function sortBy(k: SortKey) {
    const same = (search.sort ?? "name") === k;
    set({ sort: k, dir: same && search.dir !== "desc" ? "desc" : undefined });
  }
  const sortMark = (k: SortKey) => ((search.sort ?? "name") === k ? (search.dir === "desc" ? " ↓" : " ↑") : "");
  const ariaSort = (k: SortKey) =>
    (search.sort ?? "name") === k ? (search.dir === "desc" ? "descending" : "ascending") : undefined;

  function exportCsv() {
    const rows = shown.map((r) => {
      const row: Record<string, string | number | null> = {
        key: r.key,
        name: r.name,
        url: r.url,
        platform: r.platform,
        connection: r.connection.id,
        namespace: r.namespace,
        archived: r.archived ? "yes" : "no",
        visibility: r.visibility,
        default_branch: r.defaultBranch,
        teams: r.teams.join(" "),
        tech: r.tech.join(" "),
        owners: r.codeowners?.defaultOwners.join(" ") ?? null,
        owner_state: ownerState(r),
        last_changed: r.lastChangedAt,
        level: r.assessment?.level ?? null,
        level_state: r.assessment?.levelState ?? null,
      };
      for (const id of facets.checks) row[id] = r.assessment?.checks.find((c) => c.checkId === id)?.status ?? null;
      return row;
    });
    download(`footing-inventory-${new Date().toISOString().slice(0, 10)}.csv`, toCsv(rows));
  }

  const quick: Array<{ label: string; patch: Partial<Search>; on: boolean }> = [
    { label: "★ Pinned", patch: { pinned: search.pinned ? undefined : "1" }, on: Boolean(search.pinned) },
    ...(mine.teams.size > 0
      ? [
          {
            label: "My teams",
            patch: { team: search.team === "mine" ? undefined : "mine" },
            on: search.team === "mine",
          },
        ]
      : []),
    {
      label: "No owner",
      patch: { owner: search.owner === "unowned" ? undefined : "unowned" },
      on: search.owner === "unowned",
    },
    {
      label: "Has opportunities",
      patch: { status: search.status === "fail" && !search.check ? undefined : "fail", check: undefined },
      on: search.status === "fail" && !search.check,
    },
    {
      label: "Not assessed",
      patch: { level: search.level === "none" ? undefined : "none" },
      on: search.level === "none",
    },
    {
      label: "Archived only",
      patch: { archived: search.archived === "only" ? undefined : "only" },
      on: search.archived === "only",
    },
  ];

  return (
    <section aria-labelledby="inventory-title">
      <div className="page-head">
        <h1 id="inventory-title">Repos</h1>
        <span className="sub">
          {shown.length} of {items.length} repos · {opportunities} opportunities
        </span>
        <div className="actions">
          {active && (
            <button type="button" onClick={() => navigate({ search: {}, replace: true })}>
              Clear filters
            </button>
          )}
          <button type="button" onClick={exportCsv} disabled={shown.length === 0}>
            Export CSV
          </button>
        </div>
      </div>

      <fieldset className="quick">
        <legend className="sr-only">Quick filters</legend>
        {quick.map((b) => (
          <button key={b.label} type="button" aria-pressed={b.on} onClick={() => set(b.patch)}>
            {b.label}
          </button>
        ))}
      </fieldset>

      <div className="filters">
        <label>
          Search
          <input
            type="search"
            value={search.q ?? ""}
            onChange={(e) => set({ q: e.target.value || undefined })}
            placeholder="name, key or tech"
          />
        </label>
        <Facet
          label="Platform"
          value={search.platform}
          options={facets.platforms}
          onChange={(platform) => set({ platform })}
        />
        <Facet
          label="Connection"
          value={search.connection}
          options={facets.connections}
          onChange={(connection) => set({ connection, namespace: undefined })}
        />
        <Facet
          label="Namespace"
          value={search.namespace}
          options={facets.namespaces}
          onChange={(namespace) => set({ namespace })}
        />
        <Facet
          label="Team"
          value={search.team}
          options={[...(mine.teams.size > 0 ? ["mine"] : []), ...[...teamName.keys()], "none"]}
          display={(v) => (v === "mine" ? "My teams" : v === "none" ? "No team" : (teamName.get(v) ?? v))}
          onChange={(team) => set({ team })}
        />
        <Facet
          label="Level"
          value={search.level}
          options={[...facets.levels, "none"]}
          display={(v) => (v === "none" ? "Not assessed" : `Level ${v}`)}
          onChange={(level) => set({ level })}
        />
        <Facet
          label="Owner"
          value={search.owner}
          options={[...Object.keys(OWNER_LABEL), "unowned"]}
          display={(v) => (v === "unowned" ? "No owner (none or no default)" : OWNER_LABEL[v as OwnerState])}
          onChange={(owner) => set({ owner })}
        />
        <Facet
          label="Check"
          value={search.check}
          options={facets.checks}
          display={(v) => checkTitles.get(v) ?? v}
          onChange={(check) => set({ check })}
        />
        <Facet
          label="Status"
          value={search.status}
          options={STATUSES}
          display={(v) => STATUS_LOOK[v as Status].label}
          onChange={(status) => set({ status })}
        />
        <Facet
          label="Archived"
          value={search.archived}
          options={["include", "only"]}
          display={(v) => (v === "include" ? "Include archived" : "Archived only")}
          emptyLabel="Hide archived"
          onChange={(archived) => set({ archived })}
        />
      </div>

      {shown.length === 0 ? (
        <Empty>No repos match these filters.</Empty>
      ) : (
        <ScrollTable label="Repos" sticky={2}>
          <table>
            <thead>
              <tr>
                <th scope="col">
                  <span className="sr-only">Pinned</span>
                </th>
                <SortTh k="name" label="Repository" on={sortBy} mark={sortMark} aria={ariaSort} />
                <SortTh k="platform" label="Platform" on={sortBy} mark={sortMark} aria={ariaSort} />
                <SortTh k="namespace" label="Namespace" on={sortBy} mark={sortMark} aria={ariaSort} />
                <th scope="col">Team</th>
                <th scope="col">Tech</th>
                <SortTh k="owner" label="Owner" on={sortBy} mark={sortMark} aria={ariaSort} />
                <SortTh k="changed" label="Last changed" on={sortBy} mark={sortMark} aria={ariaSort} />
                <SortTh k="level" label="Level" on={sortBy} mark={sortMark} aria={ariaSort} />
                <SortTh k="opps" label="Opportunities" on={sortBy} mark={sortMark} aria={ariaSort} num />
                {facets.checks.map((id) => (
                  <th scope="col" key={id} title={id}>
                    {checkTitles.get(id) ?? id}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => {
                const checks = new Map(r.assessment?.checks.map((c) => [c.checkId, c]) ?? []);
                const os = ownerState(r);
                return (
                  <tr key={r.id}>
                    <td>
                      <PinButton repoId={r.id} name={r.name} />
                    </td>
                    <th scope="row" className="cell-name">
                      <Link className="truncate" title={r.name} to="/repos/$repoId" params={{ repoId: r.id }}>
                        {r.name}
                      </Link>
                      {r.archived && <span className="tag">archived</span>}
                      {r.visibility === "public" && <span className="tag">public</span>}
                    </th>
                    <td>{r.platform}</td>
                    <td>{r.namespace}</td>
                    <td>
                      {r.teams.length > 0 ? (
                        <span className="chips">
                          {r.teams.map((t) => (
                            <Link key={t} className="team-chip" to="/teams/$teamId" params={{ teamId: t }}>
                              {teamName.get(t) ?? t}
                            </Link>
                          ))}
                        </span>
                      ) : r.claim && !r.codeowners?.defaultOwners.length ? (
                        <span>Claimed by {r.claim.owner.name}</span>
                      ) : (
                        <span className="muted">–</span>
                      )}
                      {r.teams.length === 0 && !r.claim && me.data?.roles.includes("contributor") && (
                        <Link className="small" to="/repos/$repoId" params={{ repoId: r.id }}>
                          Claim and draft
                        </Link>
                      )}
                    </td>
                    <td className="wrap" style={{ minWidth: 140 }}>
                      {r.tech.join(", ") || <span className="muted">–</span>}
                    </td>
                    <td title={OWNER_LABEL[os]}>
                      {os === "declared" ? (
                        r.codeowners?.defaultOwners.join(" ")
                      ) : os === "claimed" ? (
                        <span>Claimed by {r.claim?.owner.name}</span>
                      ) : (
                        <span className="muted">{os === "unknown" ? "–" : os === "none" ? "none" : "no default"}</span>
                      )}
                    </td>
                    <td title={fmtDate(r.lastChangedAt)}>{fmtAgo(r.lastChangedAt)}</td>
                    <td>
                      <LevelBadge level={r.assessment?.level} state={r.assessment?.levelState} />
                    </td>
                    <td className="num">
                      {r.assessment ? r.assessment.checks.filter((c) => c.status === "fail").length : "–"}
                    </td>
                    {facets.checks.map((id) => {
                      const c = checks.get(id);
                      return (
                        <td key={id}>
                          {c ? <StatusChip status={c.status} reason={c.reason} /> : <span className="muted">–</span>}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </ScrollTable>
      )}
      <p className="small muted">* unconfirmed level: a check couldn't run, so the level may be higher.</p>
    </section>
  );
}

function SortTh({
  k,
  label,
  on,
  mark,
  aria,
  num,
}: {
  k: SortKey;
  label: string;
  on: (k: SortKey) => void;
  mark: (k: SortKey) => string;
  aria: (k: SortKey) => "ascending" | "descending" | undefined;
  num?: boolean;
}) {
  return (
    <th scope="col" aria-sort={aria(k)} className={num ? "num" : undefined}>
      <button type="button" onClick={() => on(k)}>
        {label}
        {mark(k)}
      </button>
    </th>
  );
}

function Facet({
  label,
  value,
  options,
  onChange,
  display = (v) => v,
  emptyLabel = "All",
}: {
  label: string;
  value: string | undefined;
  options: readonly string[];
  onChange: (v: string | undefined) => void;
  display?: (v: string) => string;
  emptyLabel?: string;
}) {
  return (
    <label>
      {label}
      <select value={value ?? ""} onChange={(e) => onChange(e.target.value || undefined)}>
        <option value="">{emptyLabel}</option>
        {options.map((o) => (
          <option key={o} value={o}>
            {display(o)}
          </option>
        ))}
      </select>
    </label>
  );
}
