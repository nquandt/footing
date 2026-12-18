import { useQueryClient } from "@tanstack/react-query";
import { Link, Outlet, useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { switchDevUser, useMe } from "../api/client.ts";
import { SiteSearch } from "../ui/SiteSearch.tsx";
import { isUnderstandPath } from "../ui/siteSearch.ts";
import { Empty } from "../ui/states.tsx";
import {
  readThemePreference,
  resolveTheme,
  THEME_STORAGE_KEY,
  type ThemePreference,
  themePreference,
} from "../ui/theme.ts";

// Layout: header with the lens navigation, the signed-in person, and the routed page. Admin appears for
// admins only; every other page is open to everyone (ADR-0015). In local dev, a picker switches between
// the configured mock users to see each person's view. The header's items and the page sit in the same centred
// `.container`, so the brand and the user line up with the content's edges on wide screens.

// Two paths, then the help pages (agreed draft 2026-12-17). Understand starts at Home and goes to the organization, a
// team and a repository; those pages keep their routes, so old links still work.
const LENSES = [
  { to: "/improve", label: "Improve" },
  { to: "/guide", label: "Guide" },
  { to: "/cli", label: "CLI" },
] as const;

export function Shell() {
  const me = useMe();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [theme, setTheme] = useState<ThemePreference>(() => {
    try {
      return readThemePreference(window.localStorage);
    } catch {
      return "system";
    }
  });
  useEffect(() => {
    const root = document.documentElement;
    const systemTheme = window.matchMedia("(prefers-color-scheme: dark)");
    root.dataset.theme = theme;
    const updateColorScheme = () => {
      root.style.colorScheme = resolveTheme(theme, systemTheme.matches);
    };
    updateColorScheme();
    systemTheme.addEventListener("change", updateColorScheme);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Storage can be disabled; the current page still honors the selected theme.
    }
    return () => systemTheme.removeEventListener("change", updateColorScheme);
  }, [theme]);
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const understand = isUnderstandPath(pathname);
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
          <nav aria-label="Paths">
            <Link
              to="/home"
              data-status={understand ? "active" : undefined}
              aria-current={understand ? "page" : undefined}
            >
              Understand
            </Link>
            {LENSES.map((l) => (
              <Link key={l.to} to={l.to}>
                {l.label}
              </Link>
            ))}
            {me.data?.isAdmin && <Link to="/admin">Admin</Link>}
          </nav>
          <SiteSearch />
          <span className="shell-user">
            <label className="theme-switch">
              <span>Theme</span>
              <select
                aria-label="Color theme"
                value={theme}
                onChange={(event) => setTheme(themePreference(event.target.value))}
              >
                <option value="system">System</option>
                <option value="light">Light</option>
                <option value="dark">Dark</option>
              </select>
            </label>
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
    <Empty>
      <p>There's nothing at this address.</p>
      <Link to="/home">Go home</Link>
    </Empty>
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
