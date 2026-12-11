import { useUsage } from "../../api/client.ts";
import { fmtBytes, fmtMs, fmtNum } from "../../ui/format.ts";
import { ScrollTable } from "../../ui/ScrollTable.tsx";
import { Empty, ErrorNote, Loading, Tile } from "../../ui/states.tsx";

// Usage: platform API calls and git traffic from the collect jobs (ADR-0019 decision 7). Model calls and
// agent runs join this page with Phase 2 and 3.

export function AdminUsage() {
  const u = useUsage();
  if (u.isPending) return <Loading what="usage" />;
  if (u.isError) return <ErrorNote error={u.error} />;
  const t = u.data.totals;
  if (t.jobs === 0) return <Empty>No collect jobs yet.</Empty>;
  return (
    <>
      <div className="tiles">
        <Tile value={fmtNum(t.jobs)} label="Collect jobs" />
        <Tile value={fmtNum(t.apiCalls)} label="API calls" hint={`${fmtNum(t.apiNotModified)} answered 304 (free)`} />
        <Tile value={fmtNum(t.gitRequests)} label="Git requests" />
        <Tile value={fmtBytes(t.bytesFetched)} label="Data fetched" />
        <Tile value={fmtMs(t.durationMs)} label="Collect time" hint="sum over jobs" />
      </div>
      <ScrollTable label="Usage by day">
        <table>
          <thead>
            <tr>
              <th scope="col">Day</th>
              <th scope="col">Connection</th>
              <th scope="col" className="num">
                Jobs
              </th>
              <th scope="col" className="num">
                Collected
              </th>
              <th scope="col" className="num">
                Skipped
              </th>
              <th scope="col" className="num">
                Deferred
              </th>
              <th scope="col" className="num">
                Failed
              </th>
              <th scope="col" className="num">
                API calls
              </th>
              <th scope="col" className="num">
                Git requests
              </th>
              <th scope="col" className="num">
                Data
              </th>
            </tr>
          </thead>
          <tbody>
            {u.data.byDay.map((d) => (
              <tr key={`${d.date}-${d.connection}`}>
                <td>{d.date}</td>
                <td>{d.connection}</td>
                <td className="num">{d.jobs}</td>
                <td className="num">{d.collected}</td>
                <td className="num">{d.skipped}</td>
                <td className="num">{d.deferred}</td>
                <td className="num">{d.failed}</td>
                <td className="num">{d.apiCalls}</td>
                <td className="num">{d.gitRequests}</td>
                <td className="num">{fmtBytes(d.bytesFetched)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollTable>
    </>
  );
}
