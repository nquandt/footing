import { expect, test } from "bun:test";
import {
  easyAuthIdentityProvider,
  easyAuthServiceCaller,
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

test("reads id, upn, name and groups", () => {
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
    roles: ["viewer", "contributor"],
  });
});

test("admin by upn, by group, or by app role", () => {
  const base: Array<[string, string]> = [
    [OID, "u-1"],
    ["preferred_username", "Ada@Example.com"],
  ];
  expect(principalFromHeaders(header(base), { admins: ["ada@example.com"] })?.roles).toContain("admin");
  expect(principalFromHeaders(header([...base, ["groups", "g-a"]]), { adminGroups: ["g-a"] })?.roles).toContain(
    "admin",
  );
  expect(principalFromHeaders(header([...base, ["roles", "Footing.Admin"]]))?.roles).toContain("admin");
  expect(principalFromHeaders(header(base))?.roles).not.toContain("admin");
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
