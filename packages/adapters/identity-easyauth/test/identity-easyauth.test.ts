import { expect, test } from "bun:test";
import type { Principal } from "@footing/ports";
import {
  easyAuthIdentityProvider,
  easyAuthServiceCaller,
  easyAuthWarnings,
  principalFromHeaders,
  serviceCallerFromHeaders,
} from "../src/index.ts";

const OID = "http://schemas.microsoft.com/identity/claims/objectidentifier";

function header(claims: Array<[string, string]>, extra: Record<string, string> = {}) {
  const body = {
    auth_typ: "aad",
    name_typ: "name",
    role_typ: "roles",
    claims: claims.map(([typ, val]) => ({ typ, val })),
  };
  return new Headers({ "x-ms-client-principal": Buffer.from(JSON.stringify(body)).toString("base64"), ...extra });
}

test("no header means not signed in", () => {
  expect(principalFromHeaders(new Headers())).toBeNull();
});

test("a header that isn't base64 JSON is refused", () => {
  expect(principalFromHeaders(new Headers({ "x-ms-client-principal": "not json" }))).toBeNull();
});

test("reads id, upn, name and groups; signed in alone gives no role", () => {
  const p = principalFromHeaders(
    header([
      [OID, "u-1"],
      ["preferred_username", "ada@example.com"],
      ["name", "Ada"],
      ["groups", "g-1"],
      ["groups", "g-2"],
    ]),
  );
  expect(p).toEqual({
    userId: "u-1",
    upn: "ada@example.com",
    displayName: "Ada",
    groups: ["g-1", "g-2"],
    roles: [],
  });
});

const ADA = "0b6f9a3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
const person: Array<[string, string]> = [
  [OID, ADA],
  ["preferred_username", "Ada@Example.com"],
  ["name", "Ada"],
];

test("roles from the sign-in app's app roles", () => {
  const roles = (r: string) => principalFromHeaders(header([...person, ["roles", r]]))?.roles;
  expect(roles("Footing.Viewer")).toEqual(["viewer"]);
  expect(roles("Footing.Contributor")).toEqual(["viewer", "contributor"]);
  expect(roles("Footing.Admin")).toEqual(["viewer", "contributor", "admin"]);
  expect(roles("Footing.Webhook")).toEqual([]);
  // The long role claim type works too.
  const long = header([...person, ["http://schemas.microsoft.com/ws/2008/06/identity/claims/role", "Footing.Viewer"]]);
  expect(principalFromHeaders(long)?.roles).toEqual(["viewer"]);
});

test("roles from the allow lists: object ids, groups, or the whole tenant when opted in", () => {
  const contributor: Principal["roles"] = ["viewer", "contributor"];
  expect(principalFromHeaders(header(person), { allowedPrincipals: [ADA.toUpperCase()] })?.roles).toEqual(contributor);
  expect(principalFromHeaders(header(person), { allowedPrincipals: ["someone-else"] })?.roles).toEqual([]);
  expect(principalFromHeaders(header([...person, ["groups", "g-1"]]), { allowedGroups: ["g-1"] })?.roles).toEqual(
    contributor,
  );
  expect(principalFromHeaders(header([...person, ["groups", "g-2"]]), { allowedGroups: ["g-1"] })?.roles).toEqual([]);
  expect(principalFromHeaders(header(person), { allowAnyTenantUser: true })?.roles).toEqual(contributor);
});

test("admin by object id, by group, by app role, or (deprecated) by UPN claim", () => {
  const admin: Principal["roles"] = ["viewer", "contributor", "admin"];
  expect(principalFromHeaders(header(person), { admins: [ADA] })?.roles).toEqual(admin);
  expect(principalFromHeaders(header([...person, ["groups", "g-a"]]), { adminGroups: ["g-a"] })?.roles).toEqual(admin);
  expect(principalFromHeaders(header([...person, ["roles", "Footing.Admin"]]))?.roles).toEqual(admin);
  expect(principalFromHeaders(header(person), { admins: ["ada@example.com"] })?.roles).toEqual(admin);
  expect(
    principalFromHeaders(header(person), { admins: ["bob@example.com"], allowAnyTenantUser: true })?.roles,
  ).toEqual(["viewer", "contributor"]);
});

test("admin by UPN never comes from the email claim or the principal name header", () => {
  const byEmail = header([
    [OID, ADA],
    ["email", "boss@example.com"],
  ]);
  expect(principalFromHeaders(byEmail, { admins: ["boss@example.com"] })?.roles).toEqual([]);
  const byHeader = header([[OID, ADA]], { "x-ms-client-principal-name": "boss@example.com" });
  expect(principalFromHeaders(byHeader, { admins: ["boss@example.com"] })?.roles).toEqual([]);
});

test("an app-only token gets no role, whatever its app roles or the allow lists say", () => {
  const app = "22222222-3333-4444-5555-666666666666";
  const opts = { admins: [app], allowedPrincipals: [app], allowAnyTenantUser: true };
  const v2 = header([
    [OID, app],
    ["azp", app],
    ["roles", "Footing.Admin"],
  ]);
  expect(principalFromHeaders(v2, opts)?.roles).toEqual([]);
  const v1 = header([
    [OID, app],
    ["appid", app],
    ["roles", "Footing.Contributor"],
  ]);
  expect(principalFromHeaders(v1, opts)?.roles).toEqual([]);
  // idtyp=app marks it even without a client claim.
  const marked = header([
    [OID, app],
    ["idtyp", "app"],
  ]);
  expect(principalFromHeaders(marked, opts)?.roles).toEqual([]);
});

test("a person's access token (scp) and ID token (no client claim) are people", () => {
  const opts = { allowAnyTenantUser: true };
  const delegated = header([...person, ["azp", "client-1"], ["scp", "user_impersonation"]]);
  expect(principalFromHeaders(delegated, opts)?.roles).toEqual(["viewer", "contributor"]);
  expect(principalFromHeaders(header(person), opts)?.roles).toEqual(["viewer", "contributor"]);
  const marked = header([...person, ["azp", "client-1"], ["idtyp", "user"]]);
  expect(principalFromHeaders(marked, opts)?.roles).toEqual(["viewer", "contributor"]);
});

test("startup warnings: UPN admins, entries that are not object ids, no allow list, the tenant opt-in", () => {
  expect(easyAuthWarnings({ admins: [ADA], allowedGroups: ["g-1"] })).toEqual([]);
  const upn = easyAuthWarnings({ admins: ["ada@example.com"] });
  expect(upn).toHaveLength(1);
  expect(upn[0]).toMatch(/deprecated/);
  expect(easyAuthWarnings({ admins: [ADA], allowedPrincipals: ["ada"] })[0]).toMatch(/not an object id/);
  expect(easyAuthWarnings({})[0]).toMatch(/only people with an app role/);
  expect(easyAuthWarnings({ allowAnyTenantUser: true })[0]).toMatch(/every person signed in/);
});

test("no object id means no principal", () => {
  expect(principalFromHeaders(header([["preferred_username", "ada@example.com"]]))).toBeNull();
});

test("provider reads the request", async () => {
  const req = new Request("http://x/", { headers: header([[OID, "u-1"]]) });
  expect((await easyAuthIdentityProvider().authenticate(req))?.userId).toBe("u-1");
});

// Service callers of /hooks/* (run webhooks): Agent Plane's managed identity with an app-only token.
const AP_MI = "11111111-2222-3333-4444-555555555555";
const opts = { allowedCallers: [AP_MI], role: "Footing.Webhook" };

test("a service caller: the allowed app id with the app role is accepted (v2 azp or v1 appid)", () => {
  expect(
    serviceCallerFromHeaders(
      header([
        ["azp", AP_MI],
        ["roles", "Footing.Webhook"],
      ]),
      opts,
    ),
  ).toEqual({
    ok: true,
    appId: AP_MI,
  });
  const v1 = header([
    ["appid", AP_MI.toUpperCase()],
    ["http://schemas.microsoft.com/ws/2008/06/identity/claims/role", "Footing.Webhook"],
  ]);
  expect(serviceCallerFromHeaders(v1, opts)).toEqual({ ok: true, appId: AP_MI.toUpperCase() });
});

test("a service caller: another app id, no role, a person's token, or no header is refused", () => {
  expect(
    serviceCallerFromHeaders(
      header([
        ["azp", "someone-else"],
        ["roles", "Footing.Webhook"],
      ]),
      opts,
    ),
  ).toEqual({
    ok: false,
    status: 403,
    reason: "caller_not_allowed",
  });
  expect(
    serviceCallerFromHeaders(
      header([
        ["azp", AP_MI],
        ["roles", "Footing.Admin"],
      ]),
      opts,
    ),
  ).toEqual({
    ok: false,
    status: 403,
    reason: "missing_role",
  });
  const delegated = header([
    ["azp", AP_MI],
    ["roles", "Footing.Webhook"],
    ["scp", "user_impersonation"],
  ]);
  expect(serviceCallerFromHeaders(delegated, opts)).toEqual({ ok: false, status: 403, reason: "not_app_only" });
  expect(serviceCallerFromHeaders(new Headers(), opts)).toEqual({ ok: false, status: 401, reason: "no_principal" });
  expect(serviceCallerFromHeaders(new Headers({ "x-ms-client-principal": "not json" }), opts)).toEqual({
    ok: false,
    status: 401,
    reason: "no_principal",
  });
  // A principal with no app id (not a token Easy Auth validated for an app).
  expect(
    serviceCallerFromHeaders(
      header([
        [OID, "u-1"],
        ["roles", "Footing.Webhook"],
      ]),
      opts,
    ),
  ).toEqual({
    ok: false,
    status: 401,
    reason: "no_principal",
  });
});

test("easyAuthServiceCaller refuses to start with no allowed caller", () => {
  expect(() => easyAuthServiceCaller({ allowedCallers: [], role: "Footing.Webhook" })).toThrow(/allowed caller/);
  const check = easyAuthServiceCaller(opts);
  expect(
    check(
      header([
        ["azp", AP_MI],
        ["roles", "Footing.Webhook"],
      ]),
    ).ok,
  ).toBe(true);
});
