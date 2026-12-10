import { expect, test } from "bun:test";
import { devIdentityProvider, devServiceCaller } from "../src/index.ts";

test("returns the fixed dev user", async () => {
  const p = await devIdentityProvider({ displayName: "Ada" }, {}).authenticate(new Request("http://localhost/"));
  expect(p).toMatchObject({
    userId: "dev-user",
    displayName: "Ada",
    roles: ["viewer", "contributor", "admin", "rule-author"],
  });
});

test("refuses to run in production", () => {
  expect(() => devIdentityProvider({}, { NODE_ENV: "production" })).toThrow("must not run");
});

test("devServiceCaller: accepts hooks as `dev` without reading any header; refuses production", () => {
  const forged = new Headers({ "x-ms-client-principal": Buffer.from('{"claims":[]}').toString("base64") });
  expect(devServiceCaller({})(forged)).toEqual({ ok: true, appId: "dev" });
  expect(() => devServiceCaller({ NODE_ENV: "production" })).toThrow(/production/);
});
