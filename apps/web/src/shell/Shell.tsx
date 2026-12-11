import { useQueryClient } from "@tanstack/react-query";
import { Link, Outlet, useNavigate, useRouter } from "@tanstack/react-router";
import { switchDevUser, useMe } from "../api/client.ts";

// Layout: header with the lens navigation, the signed-in person, and the routed page. Admin appears for
// admins only; every other page is open to everyone (ADR-0015). In local dev, a picker switches between
// the configured mock users to see each person's view. The header's items and the page sit in the same centred
// `.container`, so the brand and the user line up with the content's edges on wide screens.

const LENSES = [
  { to: "/home", label: "Home" },
  { to: "/health", label: "Organization" },
  { to: "/inventory", label: "Repos" },
  { to: "/improve", label: "Improve" },
  { to: "/migration", label: "Migration" },
  { to: "/guide", label: "Guide" },
  { to: "/cli", label: "CLI" },
] as const;

export function Shell() {
  const me = useMe();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const dev = me.data?.devUsers ?? [];
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="shell-header">
        <div className="container shell-header-inner">
          <Link to="/home" className="brand">
            Footing
          </Link>
          <nav aria-label="Lenses">
            {LENSES.map((l) => (
              <Link key={l.to} to={l.to}>
                {l.label}
              </Link>
            ))}
            {me.data?.isAdmin && <Link to="/admin">Admin</Link>}
          </nav>
          <span className="shell-user">
            {dev.length > 1 ? (
              <label className="dev-switch">
                <span className="sr-only">View as (local dev)</span>
                <span aria-hidden="true" className="small muted">
                  view as{" "}
                </span>
                <select
                  value={me.data?.userId ?? ""}
                  onChange={(e) => {
                    switchDevUser(e.target.value, qc);
                    navigate({ to: "/home" });
                  }}
                >
                  {dev.map((u) => (
                    <option key={u.userId} value={u.userId}>
                      {u.displayName}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              (me.data?.displayName ?? "")
            )}
          </span>
        </div>
      </header>
      <main id="main" className="container">
        <Outlet />
      </main>
    </>
  );
}

export function NotFound() {
  return (
    <div className="empty">
      <p>There's nothing at this address.</p>
      <Link to="/home">Go home</Link>
    </div>
  );
}

export function RouteError({ error }: { error: unknown }) {
  const router = useRouter();
  return (
    <div role="alert" className="notice">
      <p>Something went wrong showing this page: {error instanceof Error ? error.message : String(error)}</p>
      <button type="button" onClick={() => router.invalidate()}>
        Try again
      </button>
    </div>
  );
}
