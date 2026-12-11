import { getRouteApi, Link, useNavigate } from "@tanstack/react-router";
import { useMigration } from "../../api/client.ts";
import { download, fmtAgo, fmtDate, toCsv } from "../../ui/format.ts";
import { LevelBadge } from "../../ui/Level.tsx";
import { ScrollTable } from "../../ui/ScrollTable.tsx";
import { ErrorNote, Loading } from "../../ui/states.tsx";

// Migration lens (web-ui.md#migration-phase-4): Azure DevOps repos with their project, last change and
// owner, rolled up per project. Migration status and the linked GitHub repo are Phase 4; until then every
// repo shows as "not tracked", and the list is the starting inventory for planning.

const route = getRouteApi("/migration");

export function MigrationLens() {
  const search = route.useSearch();
  const navigate = useNavigate({ from: "/migration" });
  const m = useMigration();

  if (m.isPending) return <Loading what="Azure DevOps repos" />;
  if (m.isError) return <ErrorNote error={m.error} />;
  const q = search.q?.toLowerCase();
  const items = m.data.items.filter(
    (i) => (!search.project || i.project === search.project) && (!q || i.key.toLowerCase().includes(q)),
  );

  return (
    <section aria-labelledby="migration-title">
      <div className="page-head">
        <h1 id="migration-title">Migration</h1>
        <span className="sub">Azure DevOps → GitHub</span>
        <div className="actions">
          <button
            type="button"
            disabled={items.length === 0}
            onClick={() =>
              download(
                "footing-migration.csv",
                toCsv(
                  items.map((i) => ({
                    key: i.key,
                    project: i.project,
                    archived: i.archived ? "yes" : "no",
                    last_changed: i.lastChangedAt,
                    owners: i.owners.join(" "),
                    level: i.level,
                    status: i.status,
                  })),
                ),
              )
            }
          >
            Export CSV
          </button>
        </div>
      </div>
      <p className="notice">
        Migration status and the linked GitHub repo come in Phase 4. For now this is the list of Azure DevOps repos to
        plan from: what's active, what's quiet, and who owns it.
      </p>

      {m.data.items.length === 0 ? (
        <div className="empty">No Azure DevOps connection has been discovered yet.</div>
      ) : (
        <>
          <div className="card">
            <h2>Projects</h2>
            <div className="table-wrap" style={{ border: "none" }}>
              <table>
                <thead>
                  <tr>
                    <th scope="col">Project</th>
                    <th scope="col" className="num">
                      Repos
                    </th>
                    <th scope="col" className="num">
                      Quiet
                    </th>
                    <th scope="col" className="num">
                      Archived / disabled
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {m.data.projects.map((p) => (
                    <tr key={p.project}>
                      <th scope="row">
                        <Link to="/migration" search={{ project: p.project }}>
                          {p.project}
                        </Link>
                      </th>
                      <td className="num">{p.repos}</td>
                      <td className="num">{p.quiet}</td>
                      <td className="num">{p.archived}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="filters">
            <label>
              Search
              <input
                type="search"
                value={search.q ?? ""}
                onChange={(e) => navigate({ search: (p) => ({ ...p, q: e.target.value || undefined }), replace: true })}
              />
            </label>
            {search.project && (
              <button type="button" onClick={() => navigate({ search: (p) => ({ ...p, project: undefined }) })}>
                All projects
              </button>
            )}
          </div>
          <ScrollTable label="Repositories to move">
            <table>
              <thead>
                <tr>
                  <th scope="col">Repository</th>
                  <th scope="col">Project</th>
                  <th scope="col">Last changed</th>
                  <th scope="col">Owner</th>
                  <th scope="col">Level</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {items.map((i) => (
                  <tr key={i.id}>
                    <th scope="row" className="cell-name">
                      <Link className="truncate" title={i.name} to="/repos/$repoId" params={{ repoId: i.id }}>
                        {i.name}
                      </Link>
                      {i.archived && <span className="tag">disabled</span>}
                    </th>
                    <td>{i.project}</td>
                    <td title={fmtDate(i.lastChangedAt)}>{fmtAgo(i.lastChangedAt)}</td>
                    <td>{i.owners.join(" ") || <span className="muted">–</span>}</td>
                    <td>
                      <LevelBadge level={i.level} />
                    </td>
                    <td className="muted">not tracked</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollTable>
        </>
      )}
    </section>
  );
}
