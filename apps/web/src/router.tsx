import { createRootRoute, createRoute, createRouter, redirect } from "@tanstack/react-router";
import { AdminConnections } from "./lenses/admin/AdminConnections.tsx";
import { AdminJobs } from "./lenses/admin/AdminJobs.tsx";
import { AdminLens } from "./lenses/admin/AdminLens.tsx";
import { AdminRulePacks } from "./lenses/admin/AdminRulePacks.tsx";
import { AdminUsage } from "./lenses/admin/AdminUsage.tsx";
import { CliLens } from "./lenses/cli/CliLens.tsx";
import { GuideLens } from "./lenses/guide/GuideLens.tsx";
import { CompanyView } from "./lenses/health/CompanyView.tsx";
import { RepoView } from "./lenses/health/RepoView.tsx";
import { HomeLens } from "./lenses/home/HomeLens.tsx";
import { ImproveLens } from "./lenses/improve/ImproveLens.tsx";
import { LegacyDraftRedirect } from "./lenses/improve/LegacyDraftRedirect.tsx";
import { ProposalView } from "./lenses/improve/ProposalView.tsx";
import { InventoryLens } from "./lenses/inventory/InventoryLens.tsx";
import { MigrationLens } from "./lenses/migration/MigrationLens.tsx";
import { TeamView } from "./lenses/teams/TeamView.tsx";
import { NotFound, RouteError, Shell } from "./shell/Shell.tsx";

// Typed routes (TanStack Router). One route module per lens (ADR-0014); search params hold filters, so
// every view is a shareable URL. Lenses read their params with getRouteApi("<path>"), not by importing
// this file, which keeps lens → router imports out of the graph.

type Search = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);
function pick<K extends string>(s: Search, keys: readonly K[]): Partial<Record<K, string>> {
  const out: Partial<Record<K, string>> = {};
  for (const k of keys) {
    const v = str(s[k]);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export const INVENTORY_KEYS = [
  "q",
  "team",
  "pinned",
  "platform",
  "connection",
  "namespace",
  "level",
  "owner",
  "check",
  "status",
  "archived",
  "sort",
  "dir",
] as const;

const rootRoute = createRootRoute({ component: Shell, notFoundComponent: NotFound, errorComponent: RouteError });

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  beforeLoad: () => {
    throw redirect({ to: "/home" });
  },
});

const homeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/home",
  validateSearch: (s: Search) => pick(s, ["pinned", "q", "sort"] as const),
  component: HomeLens,
});

const teamRoute = createRoute({ getParentRoute: () => rootRoute, path: "/teams/$teamId", component: TeamView });

const guideRoute = createRoute({ getParentRoute: () => rootRoute, path: "/guide", component: GuideLens });

// "Install the CLI" (the CLI release of this Footing). /cli/download is the server's ticket download, not a page.
const cliRoute = createRoute({ getParentRoute: () => rootRoute, path: "/cli", component: CliLens });

const inventoryRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/inventory",
  validateSearch: (s: Search) => pick(s, INVENTORY_KEYS),
  component: InventoryLens,
});

const healthRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/health",
  validateSearch: (s: Search) => pick(s, ["connection", "namespace"] as const),
  component: CompanyView,
});

const repoRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/repos/$repoId",
  component: RepoView,
});

const draftRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/repos/$repoId/draft/$topic",
  component: LegacyDraftRedirect,
});

const proposalRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/proposals/$proposalId",
  component: ProposalView,
});

const improveRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/improve",
  validateSearch: (s: Search) => pick(s, ["topic", "scope", "q", "sort"] as const),
  component: ImproveLens,
});

const migrationRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/migration",
  validateSearch: (s: Search) => pick(s, ["project", "q"] as const),
  component: MigrationLens,
});

const adminRoute = createRoute({ getParentRoute: () => rootRoute, path: "/admin", component: AdminLens });
const adminIndexRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "/",
  beforeLoad: () => {
    throw redirect({ to: "/admin/connections" });
  },
});
const adminConnectionsRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "/connections",
  component: AdminConnections,
});
const adminJobsRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "/jobs",
  validateSearch: (s: Search) => pick(s, ["status", "connection"] as const),
  component: AdminJobs,
});
const adminRulePacksRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "/rulepacks",
  component: AdminRulePacks,
});
const adminUsageRoute = createRoute({ getParentRoute: () => adminRoute, path: "/usage", component: AdminUsage });

const routeTree = rootRoute.addChildren([
  indexRoute,
  homeRoute,
  teamRoute,
  guideRoute,
  cliRoute,
  inventoryRoute,
  healthRoute,
  repoRoute,
  draftRoute,
  proposalRoute,
  improveRoute,
  migrationRoute,
  adminRoute.addChildren([
    adminIndexRoute,
    adminConnectionsRoute,
    adminJobsRoute,
    adminRulePacksRoute,
    adminUsageRoute,
  ]),
]);

export const router = createRouter({ routeTree, defaultPreload: "intent", scrollRestoration: true });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
