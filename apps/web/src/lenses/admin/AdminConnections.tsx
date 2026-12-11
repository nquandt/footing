import { Link } from "@tanstack/react-router";
import { useConnections } from "../../api/client.ts";
import { fmtDateTime } from "../../ui/format.ts";
import { ScrollTable } from "../../ui/ScrollTable.tsx";
import { Empty, ErrorNote, Loading } from "../../ui/states.tsx";

export function AdminConnections() {
  const q = useConnections();
  if (q.isPending) return <Loading what="connections" />;
  if (q.isError) return <ErrorNote error={q.error} />;
  if (q.data.items.length === 0)
    return (
      <Empty>
        No connections. Add one under <code>connections:</code> in <code>footing.config.yaml</code>, then run{" "}
        <code>bun run footing discover</code>.
      </Empty>
    );
  return (
    <>
      <p className="small muted">
        Connections are set in <code>footing.config.yaml</code>. The credential column shows where the secret is read
        from, never the secret.
      </p>
      <ScrollTable label="Connections">
        <table>
          <thead>
            <tr>
              <th scope="col">Connection</th>
              <th scope="col">Kind</th>
              <th scope="col">Host</th>
              <th scope="col">Scope</th>
              <th scope="col">Role</th>
              <th scope="col">Credential</th>
              <th scope="col" className="num">
                Repos
              </th>
              <th scope="col" className="num">
                Archived
              </th>
              <th scope="col">Last collected</th>
              <th scope="col">Enabled</th>
            </tr>
          </thead>
          <tbody>
            {q.data.items.map((c) => (
              <tr key={c.id}>
                <th scope="row">
                  {c.displayName}
                  <div className="small muted">{c.id}</div>
                </th>
                <td>{c.kind}</td>
                <td>{c.host}</td>
                <td>{c.scope}</td>
                <td>{c.role}</td>
                <td>
                  <code>{c.credentialRef ?? "default"}</code>
                </td>
                <td className="num">
                  <Link to="/inventory" search={{ connection: c.id }}>
                    {c.repos}
                  </Link>
                </td>
                <td className="num">{c.archived}</td>
                <td>{fmtDateTime(c.lastCollectedAt)}</td>
                <td>{c.enabled ? "yes" : "no"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollTable>
    </>
  );
}
