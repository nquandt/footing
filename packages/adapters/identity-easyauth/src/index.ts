import type { IdentityProvider, Principal, ServiceCaller } from "@footing/ports";

// ADR-0010, deployed: Azure Container Apps authentication (Entra) signs people in before a request reaches the
// server, and passes who they are in X-MS-CLIENT-PRINCIPAL (base64 JSON of the token's claims). The header is
// only trustworthy behind that front door, with every API path behind sign-in (infra/main.bicep excludes only
// /healthz): this provider must not run where the app is reachable without it. Check on the first deploy that a
// header sent by a client doesn't reach the app.

const PRINCIPAL = "x-ms-client-principal";

interface ClientPrincipal {
  auth_typ?: string;
  name_typ?: string;
  role_typ?: string;
  claims?: Array<{ typ: string; val: string }>;
}

export interface EasyAuthOptions {
  /** People who get the admin role, by UPN (case-insensitive). */
  admins?: string[];
  /** Entra group ids whose members get the admin role. */
  adminGroups?: string[];
}

const OID = "http://schemas.microsoft.com/identity/claims/objectidentifier";
const NAME = "name";
const UPN = ["preferred_username", "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/upn", "upn", "email"];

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

/** Reads the principal from the headers; null when there is none (not signed in) or it can't be read. */
export function principalFromHeaders(headers: Headers, opts: EasyAuthOptions = {}): Principal | null {
  const parsed = readClientPrincipal(headers);
  if (!parsed) return null;
  const all = claimReader(parsed);
  const first = (...typs: string[]) => typs.map((t) => all(t)[0]).find((v) => v !== undefined);
  const userId = first(OID, "oid") ?? headers.get("x-ms-client-principal-id");
  if (!userId) return null;
  const upn = first(...UPN) ?? headers.get("x-ms-client-principal-name") ?? userId;
  const groups = all("groups");
  const appRoles = all(parsed.role_typ ?? "roles");
  const admins = new Set((opts.admins ?? []).map((a) => a.toLowerCase()));
  const isAdmin =
    admins.has(upn.toLowerCase()) ||
    (opts.adminGroups ?? []).some((g) => groups.includes(g)) ||
    appRoles.includes("Footing.Admin");
  return {
    userId,
    upn,
    displayName: first(NAME, parsed.name_typ ?? NAME) ?? upn,
    groups,
    roles: isAdmin ? ["viewer", "contributor", "admin"] : ["viewer", "contributor"],
  };
}

export function easyAuthIdentityProvider(opts: EasyAuthOptions = {}): IdentityProvider {
  return {
    kind: "easyauth",
    async authenticate(req) {
      return principalFromHeaders(req.headers, opts);
    },
  };
}

const ROLE = "http://schemas.microsoft.com/ws/2008/06/identity/claims/role";
const SCOPE = "http://schemas.microsoft.com/identity/claims/scope";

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
  const roles = new Set([...all(parsed.role_typ ?? "roles"), ...all("roles"), ...all(ROLE)]);
  if (!roles.has(opts.role)) return { ok: false, status: 403, reason: "missing_role" };
  return { ok: true, appId };
}

/** The service-caller check for `identity.kind: easyauth`. Refuses to start with no allowed caller. */
export function easyAuthServiceCaller(opts: ServiceCallerOptions): (headers: Headerish) => ServiceCaller {
  if (opts.allowedCallers.length === 0) throw new Error("easyAuthServiceCaller: no allowed caller (client ids)");
  if (!opts.role) throw new Error("easyAuthServiceCaller: no app role");
  return (headers) => serviceCallerFromHeaders(headers, opts);
}
