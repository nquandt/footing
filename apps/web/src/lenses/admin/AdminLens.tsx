import { Link, Outlet } from "@tanstack/react-router";

// Admin lens (web-ui.md#admin): read-only views for the POC. Connections come from footing.config.yaml and
// jobs from the CLI, so there is nothing to edit here yet.

export function AdminLens() {
  return (
    <section aria-labelledby="admin-title">
      <div className="page-head">
        <h1 id="admin-title">Admin</h1>
      </div>
      <nav className="tabs" aria-label="Admin sections">
        <Link to="/admin/connections">Connections</Link>
        <Link to="/admin/jobs">Collect jobs</Link>
        <Link to="/admin/usage">Usage</Link>
        <Link to="/admin/rulepacks">Rule packs</Link>
      </nav>
      <Outlet />
    </section>
  );
}
