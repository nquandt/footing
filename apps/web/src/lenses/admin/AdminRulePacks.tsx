import { Link } from "@tanstack/react-router";
import { useRulePacks } from "../../api/client.ts";
import { ScrollTable } from "../../ui/ScrollTable.tsx";
import { Empty, ErrorNote, Loading } from "../../ui/states.tsx";

export function AdminRulePacks() {
  const q = useRulePacks();
  if (q.isPending) return <Loading what="rule packs" />;
  if (q.isError) return <ErrorNote error={q.error} />;
  if (q.data.items.length === 0) return <Empty>No rule packs loaded.</Empty>;
  return (
    <>
      {q.data.items.map((p) => (
        <div className="card" key={p.id}>
          <div className="page-head" style={{ marginBottom: "0.5rem" }}>
            <h2 style={{ margin: 0 }}>{p.title}</h2>
            <span className="sub">
              {p.id} {p.version} · digest <code>{p.digest.slice(0, 12)}</code>
              {p.owners.length > 0 && ` · owners ${p.owners.join(", ")}`}
            </span>
          </div>
          <h3>Levels</h3>
          <ul className="small">
            {p.levels.map((l) => (
              <li key={l.id}>
                <strong>
                  Level {l.id} · {l.name}
                </strong>
                {l.summary && <span className="muted"> · {l.summary}</span>}
              </li>
            ))}
          </ul>
          <h3>Checks</h3>
          <ScrollTable label="Checks" bare>
            <table>
              <thead>
                <tr>
                  <th scope="col">Check</th>
                  <th scope="col">Category</th>
                  <th scope="col">Level</th>
                  <th scope="col">Type</th>
                  <th scope="col">Severity</th>
                  <th scope="col">Topic</th>
                </tr>
              </thead>
              <tbody>
                {p.checks.map((c) => (
                  <tr key={c.id}>
                    <th scope="row">
                      {c.title}
                      <div className="small muted">
                        {c.id}
                        {c.required && " · required"}
                      </div>
                    </th>
                    <td>{c.category}</td>
                    <td>{c.level ?? "–"}</td>
                    <td>
                      <code>{c.type}</code>
                    </td>
                    <td>{c.severity}</td>
                    <td>
                      {c.topic ? (
                        <Link to="/improve" search={{ topic: c.topic }}>
                          {c.topic}
                        </Link>
                      ) : (
                        "–"
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollTable>
        </div>
      ))}
    </>
  );
}
