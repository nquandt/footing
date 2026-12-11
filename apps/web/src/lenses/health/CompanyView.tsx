import { getRouteApi, Link, useNavigate } from "@tanstack/react-router";
import { useConnections, usePackInfo, useRollup } from "../../api/client.ts";
import { pct } from "../../ui/format.ts";
import { LevelBar } from "../../ui/Level.tsx";
import { ScrollTable } from "../../ui/ScrollTable.tsx";
import { STATUS_LOOK, type Status } from "../../ui/StatusChip.tsx";
import { ErrorNote, Loading, NoData, Tile } from "../../ui/states.tsx";
import { TrendChart } from "../../ui/TrendChart.tsx";

// Health lens, company and namespace views (web-ui.md#health-phase-2). Namespaces (GitHub orgs, ADO
// projects) stand in for teams until team mapping lands. Lists are alphabetical: no rankings (ADR-0015).

const route = getRouteApi("/health");

export function CompanyView() {
  const search = route.useSearch();
  const navigate = useNavigate({ from: "/health" });
  const rollup = useRollup({ connection: search.connection, namespace: search.namespace });
  const conns = useConnections();
  const { levelNames, checks: checkDefs, topics, liveLevels, packs } = usePackInfo();

  if (rollup.isPending) return <Loading what="health" />;
  if (rollup.isError) return <ErrorNote error={rollup.error} />;
  const r = rollup.data;
  if (r.repos === 0 && r.archived === 0 && !search.connection && !search.namespace) return <NoData />;

  const atLevel1 = r.levels.filter((l) => l.level >= 1).reduce((n, l) => n + l.confirmed + l.unconfirmed, 0);
  const unconfirmed = r.levels.reduce((n, l) => n + l.unconfirmed, 0);
  const trend = r.trend.map((t) => {
    const up = Object.entries(t.levels).reduce((n, [lvl, c]) => n + (Number(lvl) >= 1 ? c : 0), 0);
    return { date: t.date, value: pct(up, t.assessed), note: `· ${up} of ${t.assessed} repos at Level 1+` };
  });
  const scopeName =
    search.namespace ??
    (search.connection ? conns.data?.items.find((c) => c.id === search.connection)?.displayName : null);
  const toInventory = (s: Record<string, string | undefined>) => ({
    connection: search.connection,
    namespace: search.namespace,
    ...s,
  });

  return (
    <section aria-labelledby="health-title">
      <div className="page-head">
        <h1 id="health-title">{scopeName ?? "Organization"}</h1>
        <span className="sub">
          {r.repos} active repos{r.archived > 0 ? ` · ${r.archived} archived (not counted)` : ""}
        </span>
        <div className="actions filters" style={{ marginBottom: 0 }}>
          <label>
            Connection
            <select
              value={search.connection ?? ""}
              onChange={(e) => navigate({ search: { connection: e.target.value || undefined }, replace: true })}
            >
              <option value="">All</option>
              {(conns.data?.items ?? []).map((c) => (
                <option key={c.id} value={c.id}>
                  {c.displayName}
                </option>
              ))}
            </select>
          </label>
          <label>
            Namespace
            <select
              value={search.namespace ?? ""}
              onChange={(e) =>
                navigate({ search: (p) => ({ ...p, namespace: e.target.value || undefined }), replace: true })
              }
            >
              <option value="">All</option>
              {[...new Set(r.namespaces.map((n) => n.namespace))].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      <div className="tiles">
        <Tile value={r.assessed} label="Repos assessed" hint={`of ${r.repos} active`} />
        <Tile value={`${pct(atLevel1, r.assessed)}%`} label="At Level 1 or above" hint={`${atLevel1} repos`} />
        <SignalTile
          value={r.signals.noCodeowners + r.signals.noDefaultOwner}
          label="Without an owner"
          hint="no CODEOWNERS, or no default owner"
          search={toInventory({ owner: "unowned" })}
        />
        <SignalTile
          value={r.signals.noAgentsMd}
          label="No AGENTS.md"
          search={toInventory({ check: "agents-md.present", status: "fail" })}
        />
        <SignalTile
          value={r.signals.quiet}
          label="Quiet repos"
          hint="no change in the quiet period"
          search={toInventory({ check: "activity.recent-change", status: "fail" })}
        />
        {r.signals.notAssessed > 0 && (
          <SignalTile value={r.signals.notAssessed} label="Not assessed yet" search={toInventory({ level: "none" })} />
        )}
      </div>

      <div className="grid grid-2">
        <div className="card">
          <h2>Repos per level</h2>
          <LevelBar
            counts={r.levels
              .filter((l) => l.level === 0 || liveLevels.includes(l.level))
              .map((l) => ({ level: l.level, count: l.confirmed + l.unconfirmed }))}
            names={levelNames}
          />
          {packs[0] && liveLevels.length < packs[0].levels.length && (
            <p className="small muted">
              Levels {liveLevels.length + 1}–{packs[0].levels.length} have no checks yet in {packs[0].id}{" "}
              {packs[0].version}. <Link to="/guide">What the levels mean</Link>
            </p>
          )}
          {unconfirmed > 0 && (
            <p className="small muted">
              {unconfirmed} level{unconfirmed === 1 ? " is" : "s are"} unconfirmed: a check couldn't run.
            </p>
          )}
        </div>
        <div className="card">
          <h2>Share of repos at Level 1 or above</h2>
          <TrendChart
            points={trend}
            markers={r.packMarkers.map((m) => ({ date: m.date, label: `${m.packId} ${m.version}` }))}
            label="Repos at Level 1+"
          />
        </div>
      </div>

      <div className="card">
        <h2>Checks</h2>
        <div className="table-wrap" style={{ border: "none" }}>
          <table>
            <thead>
              <tr>
                <th scope="col">Check</th>
                <th scope="col">Passing</th>
                <th scope="col" className="num">
                  Opportunities
                </th>
                <th scope="col" className="num">
                  Other
                </th>
                <th scope="col" className="wrap">
                  Why it matters
                </th>
              </tr>
            </thead>
            <tbody>
              {[...r.checks]
                // In level order, then repo health: the ladder reads top to bottom.
                .sort(
                  (a, b) =>
                    (checkDefs.find((d) => d.id === a.checkId)?.level ?? 99) -
                    (checkDefs.find((d) => d.id === b.checkId)?.level ?? 99),
                )
                .map((c) => {
                  const total = Object.values(c.counts).reduce((n, v) => n + v, 0);
                  const pass = c.counts.pass ?? 0;
                  const fail = c.counts.fail ?? 0;
                  const def = checkDefs.find((d) => d.id === c.checkId);
                  const topic = def?.topic ? topics.get(def.topic) : undefined;
                  const other = Object.entries(c.counts)
                    .filter(([s]) => s !== "pass" && s !== "fail")
                    .map(([s, n]) => `${n} ${STATUS_LOOK[s as Status]?.label ?? s}`)
                    .join(", ");
                  return (
                    <tr key={c.checkId}>
                      <th scope="row" className="wrap">
                        {c.title}
                        <div className="small muted">{c.checkId}</div>
                      </th>
                      <td>
                        <span className="meter" aria-hidden="true">
                          <div style={{ width: `${pct(pass, total)}%` }} />
                        </span>
                        {pct(pass, total)}%{" "}
                        <span className="muted small">
                          ({pass} of {total})
                        </span>
                      </td>
                      <td className="num">
                        {fail > 0 ? (
                          <Link to="/inventory" search={toInventory({ check: c.checkId, status: "fail" })}>
                            {fail}
                          </Link>
                        ) : (
                          0
                        )}
                      </td>
                      <td className="num small muted">{other || "–"}</td>
                      <td className="wrap small" style={{ minWidth: 260 }}>
                        {topic?.why || <span className="muted">–</span>}
                        {topic && fail > 0 && (
                          <>
                            {" "}
                            <Link to="/improve" search={{ topic: topic.id }}>
                              Learn more
                            </Link>
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })}
            </tbody>
          </table>
        </div>
      </div>

      {!search.namespace && r.teams.length > 0 && (
        <div className="card">
          <h2>Teams</h2>
          <p className="small muted">
            Each team against the level it chose, in name order. A team's goal is its own setting; scores are the same
            for everyone.
          </p>
          <ScrollTable label="Teams" bare>
            <table>
              <thead>
                <tr>
                  <th scope="col">Team</th>
                  <th scope="col">Goal</th>
                  <th scope="col" className="num">
                    Repos
                  </th>
                  <th scope="col">At their goal</th>
                </tr>
              </thead>
              <tbody>
                {r.teams.map((t) => (
                  <tr key={t.id}>
                    <th scope="row">
                      <Link to="/teams/$teamId" params={{ teamId: t.id }}>
                        {t.name}
                      </Link>
                    </th>
                    <td>Level {t.targetLevel}</td>
                    <td className="num">{t.repos}</td>
                    <td>
                      <span className="meter" aria-hidden="true">
                        <div style={{ width: `${pct(t.atTarget, t.repos)}%` }} />
                      </span>
                      {t.atTarget} of {t.repos}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollTable>
        </div>
      )}

      {!search.namespace && r.namespaces.length > 0 && (
        <details className="card">
          <summary>
            <h2 style={{ display: "inline" }}>Namespaces</h2>
          </summary>
          <p className="small muted">GitHub organizations and Azure DevOps projects, in name order.</p>
          <ScrollTable label="Namespaces" bare>
            <table>
              <thead>
                <tr>
                  <th scope="col">Namespace</th>
                  <th scope="col">Connection</th>
                  <th scope="col" className="num">
                    Repos
                  </th>
                  <th scope="col">At Level 1+</th>
                  <th scope="col" className="num">
                    Opportunities
                  </th>
                </tr>
              </thead>
              <tbody>
                {r.namespaces.map((n) => (
                  <tr key={`${n.connection}/${n.namespace}`}>
                    <th scope="row">
                      <Link to="/health" search={{ connection: n.connection, namespace: n.namespace }}>
                        {n.namespace}
                      </Link>
                    </th>
                    <td>{n.connection}</td>
                    <td className="num">{n.repos}</td>
                    <td>
                      <span className="meter" aria-hidden="true">
                        <div style={{ width: `${pct(n.atLevel1, n.assessed)}%` }} />
                      </span>
                      {pct(n.atLevel1, n.assessed)}%{" "}
                      <span className="muted small">
                        ({n.atLevel1} of {n.assessed})
                      </span>
                    </td>
                    <td className="num">{n.opportunities}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollTable>
        </details>
      )}
    </section>
  );
}

function SignalTile({
  value,
  label,
  hint,
  search,
}: {
  value: number;
  label: string;
  hint?: string;
  search: Record<string, string | undefined>;
}) {
  return (
    <Link className="tile" to="/inventory" search={search}>
      <div className="value">{value}</div>
      <div className="label">{label}</div>
      <div className="hint">{hint ?? "show in inventory →"}</div>
    </Link>
  );
}
