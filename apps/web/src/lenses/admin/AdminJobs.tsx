import { getRouteApi, Link, useNavigate } from "@tanstack/react-router";
import { useConnections, useJobs } from "../../api/client.ts";
import { fmtBytes, fmtDateTime, fmtMs } from "../../ui/format.ts";
import { ScrollTable } from "../../ui/ScrollTable.tsx";
import { Empty, ErrorNote, Loading } from "../../ui/states.tsx";

const route = getRouteApi("/admin/jobs");
const STATUS = ["collected", "skipped", "deferred", "failed"] as const;

export function AdminJobs() {
  const search = route.useSearch();
  const navigate = useNavigate({ from: "/admin/jobs" });
  const jobs = useJobs({ status: search.status, connection: search.connection });
  const conns = useConnections();
  const set = (patch: Record<string, string | undefined>) =>
    navigate({ search: (p) => ({ ...p, ...patch }), replace: true });

  return (
    <>
      <div className="filters">
        <label>
          Status
          <select value={search.status ?? ""} onChange={(e) => set({ status: e.target.value || undefined })}>
            <option value="">All</option>
            {STATUS.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
        <label>
          Connection
          <select value={search.connection ?? ""} onChange={(e) => set({ connection: e.target.value || undefined })}>
            <option value="">All</option>
            {(conns.data?.items ?? []).map((c) => (
              <option key={c.id} value={c.id}>
                {c.displayName}
              </option>
            ))}
          </select>
        </label>
        <span className="small muted">
          Latest 500. Jobs are written by <code>footing assess</code>.
        </span>
      </div>
      {jobs.isPending && <Loading what="jobs" />}
      {jobs.isError && <ErrorNote error={jobs.error} />}
      {jobs.data && jobs.data.items.length === 0 && <Empty>No collect jobs match.</Empty>}
      {jobs.data && jobs.data.items.length > 0 && (
        <ScrollTable label="Collect jobs">
          <table>
            <thead>
              <tr>
                <th scope="col">Started</th>
                <th scope="col">Repository</th>
                <th scope="col">Status</th>
                <th scope="col">Reason</th>
                <th scope="col">Mode</th>
                <th scope="col" className="num">
                  API calls
                </th>
                <th scope="col" className="num">
                  304s
                </th>
                <th scope="col" className="num">
                  Git requests
                </th>
                <th scope="col" className="num">
                  Data
                </th>
                <th scope="col" className="num">
                  Time
                </th>
                <th scope="col" className="wrap">
                  Note
                </th>
              </tr>
            </thead>
            <tbody>
              {jobs.data.items.map((j) => (
                <tr key={j.id}>
                  <td>{fmtDateTime(j.startedAt)}</td>
                  <th scope="row">
                    <Link to="/repos/$repoId" params={{ repoId: j.repoId }}>
                      {j.repoKey ?? j.repoId}
                    </Link>
                  </th>
                  <td>{j.status}</td>
                  <td>{j.reason}</td>
                  <td>{j.mode}</td>
                  <td className="num">{j.apiCalls}</td>
                  <td className="num">{j.apiNotModified}</td>
                  <td className="num">{j.gitRequests}</td>
                  <td className="num">{fmtBytes(j.bytesFetched)}</td>
                  <td className="num">{fmtMs(j.durationMs)}</td>
                  <td className="wrap small" style={{ maxWidth: 360 }}>
                    {j.error ?? (j.notBefore ? `deferred until ${fmtDateTime(j.notBefore)}` : "")}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </ScrollTable>
      )}
    </>
  );
}
