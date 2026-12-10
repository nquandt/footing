import type { IdentityProvider, Principal, ServiceCaller } from "@footing/ports";

// ADR-0010, deployed: Azure Container Apps authentication (Entra) signs people in before a request reaches the
// server, and passes who they are in X-MS-CLIENT-PRINCIPAL (base64 JSON of the token's claims). The header is
// only trustworthy behind that front door, with every API path behind sign-in (infra/main.bicep excludes only
// /healthz): this provider must not run where the app is reachable without it. Check on the first deploy that a
// header sent by a client doesn't reach the app.
//
// Easy Auth lets in anyone of the tenant with a token for the sign-in app, people and apps alike. Being signed in
// gives no role: a person gets roles from the sign-in app's app roles (Footing.Viewer, Footing.Contributor,
// Footing.Admin) or from the config's allow lists; an app-only token (a service, not a person) gets none on the person
// API (docs/specs/security.md).

const PRINCIPAL = "x-ms-client-principal";

interface ClientPrincipal {
  auth_typ?: string;
  name_typ?: string;
  role_typ?: string;
  claims?: Array<{ typ: string; val: string }>;
}

/** The app roles of the sign-in app that give Footing roles. */
export const APP_ROLES = {
  viewer: "Footing.Viewer",
  contributor: "Footing.Contributor",
  admin: "Footing.Admin",
} as const;

export interface EasyAuthOptions {
  /**
   * People who get the admin role, by Entra object id (`oid`). Deprecated: an entry with `@` is a UPN, matched to the
   * `preferred_username` or `upn` claim (case-insensitive); it still works in this release, with a startup warning.
   */
  admins?: string[];
  /** Entra group ids whose members get the admin role (the token must carry the `groups` claim). */
  adminGroups?: string[];
  /** People who get viewer and contributor, by Entra object id. */
  allowedPrincipals?: string[];
  /** Entra group ids whose members get viewer and contributor. */
  allowedGroups?: string[];
  /**
   * Every person signed in to the tenant gets viewer and contributor (the behaviour of 0.2.0 and earlier). Off by default:
   * then only app roles and the allow lists give roles. App-only tokens never get a role, even with this on.
   */
  allowAnyTenantUser?: boolean;
}

const OID = "http://schemas.microsoft.com/identity/claims/objectidentifier";
const NAME = "name";
const UPN = ["preferred_username", "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/upn", "upn"];
const DISPLAY_UPN = [...UPN, "email"];
const ROLE = "http://schemas.microsoft.com/ws/2008/06/identity/claims/role";
const SCOPE = "http://schemas.microsoft.com/identity/claims/scope";
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Headerish = { get(name: string): string | null };

/** The decoded `X-MS-CLIENT-PRINCIPAL`, or null when there is none or it can't be read. */
function readClientPrincipal(headers: Headerish): ClientPrincipal | null {
  const raw = headers.get(PRINCIPAL);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64").toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const claims = (parsed as ClientPrincipal).claims;
    if (claims !== undefined && !Array.isArray(claims)) return null;
    return parsed as ClientPrincipal;
  } catch {
    return null;
  }
}

function claimReader(parsed: ClientPrincipal) {
  const claims = (parsed.claims ?? []).filter(
    (c): c is { typ: string; val: string } => !!c && typeof c.typ === "string" && typeof c.val === "string",
  );
  return (typ: string) => claims.filter((c) => c.typ === typ).map((c) => c.val);
}

function appRolesOf(parsed: ClientPrincipal, all: (typ: string) => string[]): Set<string> {
  return new Set([...all(parsed.role_typ ?? "roles"), ...all("roles"), ...all(ROLE)]);
}

/**
 * True for an app-only token (a service, not a person). Entra marks one with `idtyp: app` when the optional claim is
 * on; without it, an access token that names its client (`azp` in v2, `appid` in v1) but has no delegated scope
 * (`scp`) is app-only: a person's access token always has `scp`, and a person's ID token (a browser sign-in) names
 * no client.
 */
export function isAppOnly(all: (typ: string) => string[]): boolean {
  const idtyp = all("idtyp")[0]?.toLowerCase();
  if (idtyp === "app") return true;
  if (idtyp === "user") return false;
  const hasScope = all("scp").length > 0 || all(SCOPE).length > 0;
  const hasClient = all("azp").length > 0 || all("appid").length > 0;
  return hasClient && !hasScope;
}

/**
 * Reads the principal from the headers; null when there is none (not signed in) or it can't be read. A principal
 * with no role (an app-only token, or a person no app role or allow list names) has `roles: []`: the server refuses
 * it on the person API.
 */
export function principalFromHeaders(headers: Headers, opts: EasyAuthOptions = {}): Principal | null {
  const parsed = readClientPrincipal(headers);
  if (!parsed) return null;
  const all = claimReader(parsed);
  const first = (...typs: string[]) => typs.map((t) => all(t)[0]).find((v) => v !== undefined);
  const userId = first(OID, "oid") ?? headers.get("x-ms-client-principal-id");
  if (!userId) return null;
  const upn = first(...DISPLAY_UPN) ?? headers.get("x-ms-client-principal-name") ?? userId;
  const groups = all("groups");
  const displayName = first(NAME, parsed.name_typ ?? NAME) ?? upn;
  if (isAppOnly(all)) return { userId, upn, displayName, groups: [], roles: [] };

  const appRoles = appRolesOf(parsed, all);
  const inGroup = (list: string[] | undefined) => (list ?? []).some((g) => groups.includes(g));
  const oid = userId.toLowerCase();
  const adminIds = (opts.admins ?? []).filter((a) => !a.includes("@")).map((a) => a.toLowerCase());
  // Deprecated: admin by UPN. Only the tenant's sign-in name claims, never `email` (not verified) or the header name.
  const adminUpns = new Set((opts.admins ?? []).filter((a) => a.includes("@")).map((a) => a.toLowerCase()));
  const signInNames = UPN.flatMap((t) => all(t)).map((v) => v.toLowerCase());
  const isAdmin =
    appRoles.has(APP_ROLES.admin) ||
    adminIds.includes(oid) ||
    signInNames.some((n) => adminUpns.has(n)) ||
    inGroup(opts.adminGroups);
  const isContributor =
    isAdmin ||
    appRoles.has(APP_ROLES.contributor) ||
    (opts.allowedPrincipals ?? []).some((p) => p.toLowerCase() === oid) ||
    inGroup(opts.allowedGroups) ||
    opts.allowAnyTenantUser === true;
  const isViewer = isContributor || appRoles.has(APP_ROLES.viewer);
  const roles: Principal["roles"] = isAdmin
    ? ["viewer", "contributor", "admin"]
    : isContributor
      ? ["viewer", "contributor"]
      : isViewer
        ? ["viewer"]
        : [];
  return { userId, upn, displayName, groups, roles };
}

/**
 * Startup warnings for the Easy Auth options: admins by UPN (deprecated), entries that are neither an object id nor
 * a UPN, and the tenant-wide opt-in.
 */
export function easyAuthWarnings(opts: EasyAuthOptions): string[] {
  const warnings: string[] = [];
  const upns = (opts.admins ?? []).filter((a) => a.includes("@"));
  if (upns.length > 0) {
    warnings.push(
      `identity.admins: ${upns.length} entr${upns.length === 1 ? "y is a UPN" : "ies are UPNs"}; admin by UPN is deprecated and goes in the next release. Use the person's Entra object id, or the app role ${APP_ROLES.admin} (docs/deploy.md#who-can-use-footing).`,
    );
  }
  const odd = [...(opts.admins ?? []), ...(opts.allowedPrincipals ?? [])].filter(
    (a) => !a.includes("@") && !GUID.test(a),
  );
  if (odd.length > 0) {
    warnings.push(
      `identity.admins / identity.allowedPrincipals: ${odd.length} entr${odd.length === 1 ? "y is" : "ies are"} not an object id (GUID) and match${odd.length === 1 ? "es" : ""} no one.`,
    );
  }
  const lists = [opts.admins, opts.adminGroups, opts.allowedPrincipals, opts.allowedGroups];
  if (!opts.allowAnyTenantUser && lists.every((l) => (l ?? []).length === 0)) {
    warnings.push(
      `identity: no allow list is set: only people with an app role of the sign-in app (${Object.values(APP_ROLES).join(", ")}) can use Footing (docs/deploy.md#who-can-use-footing).`,
    );
  }
  if (opts.allowAnyTenantUser) {
    warnings.push(
      "identity.allowAnyTenantUser is on: every person signed in to the tenant is a contributor. Prefer app roles or identity.allowedGroups (docs/deploy.md#who-can-use-footing).",
    );
  }
  return warnings;
}

export function easyAuthIdentityProvider(opts: EasyAuthOptions = {}): IdentityProvider {
  return {
    kind: "easyauth",
    async authenticate(req) {
      return principalFromHeaders(req.headers, opts);
    },
  };
}

export interface ServiceCallerOptions {
  /** Client ids (app ids) of the services that may call; Agent Plane's managed identity for run webhooks. */
  allowedCallers: string[];
  /** The app role the caller must hold on Footing's app registration (`Footing.Webhook`). */
  role: string;
}

/**
 * A service calling a hook (`/hooks/*`) behind Easy Auth: Easy Auth validated its app-only Entra token (issuer,
 * audience, `allowedApplications`) and put the claims in `X-MS-CLIENT-PRINCIPAL`; this checks them again. The caller's
 * app id (`azp`, or `appid` in a v1 token) must be in `allowedCallers` and the token must carry `role` in `roles`. A
 * delegated token (a person's, with `scp`) is refused. Only for `identity.kind: easyauth`: the header is trusted only
 * where Easy Auth is in front of every path but `/healthz`.
 */
export function serviceCallerFromHeaders(headers: Headerish, opts: ServiceCallerOptions): ServiceCaller {
  const parsed = readClientPrincipal(headers);
  if (!parsed) return { ok: false, status: 401, reason: "no_principal" };
  const all = claimReader(parsed);
  if (all("scp").length > 0 || all(SCOPE).length > 0) return { ok: false, status: 403, reason: "not_app_only" };
  const appId = all("azp")[0] ?? all("appid")[0];
  if (!appId) return { ok: false, status: 401, reason: "no_principal" };
  const allowed = new Set(opts.allowedCallers.map((c) => c.toLowerCase()));
  if (!allowed.has(appId.toLowerCase())) return { ok: false, status: 403, reason: "caller_not_allowed" };
  if (!appRolesOf(parsed, all).has(opts.role)) return { ok: false, status: 403, reason: "missing_role" };
  return { ok: true, appId };
}

/** The service-caller check for `identity.kind: easyauth`. Refuses to start with no allowed caller. */
export function easyAuthServiceCaller(opts: ServiceCallerOptions): (headers: Headerish) => ServiceCaller {
  if (opts.allowedCallers.length === 0) throw new Error("easyAuthServiceCaller: no allowed caller (client ids)");
  if (!opts.role) throw new Error("easyAuthServiceCaller: no app role");
  return (headers) => serviceCallerFromHeaders(headers, opts);
}
