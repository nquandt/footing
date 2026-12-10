import { expect, test } from "bun:test";
import { TeamConfig } from "@footing/config";
import { patternToRegex, teamMatcher, teamsOf } from "../src/teams.ts";

const teams = [
  TeamConfig.parse({ id: "payments", name: "Payments", owners: ["@Contoso/Payments"], repos: ["ado:*/Payments/*"] }),
  TeamConfig.parse({ id: "web", name: "Web", groups: ["entra-web"] }),
];

test("patternToRegex: * spans any characters, the rest is literal", () => {
  expect(patternToRegex("ado:*/Payments/*").test("ado:dev.azure.com/contoso/Payments/ledger")).toBe(true);
  expect(patternToRegex("github:x/a.b").test("github:x/aXb")).toBe(false);
});

test("teamMatcher: CODEOWNERS default owners (case-insensitive) or key patterns", () => {
  const match = teamMatcher(teams);
  const owners = (o: string[]) => ({ state: "present", defaultOwners: o }) as never;
  expect(match({ key: "github:github.com/contoso/api", codeowners: owners(["@contoso/payments"]) })).toEqual([
    "payments",
  ]);
  expect(match({ key: "ado:dev.azure.com/contoso/Payments/ledger", codeowners: null as never })).toEqual(["payments"]);
  expect(match({ key: "github:github.com/contoso/other", codeowners: null as never })).toEqual([]);
});

test("teamsOf: team:<id> groups and configured groups", () => {
  const p = (groups: string[]) => ({ userId: "u", upn: "u", displayName: "U", roles: [], groups }) as never;
  expect(teamsOf(p(["team:payments"]), teams).map((t) => t.id)).toEqual(["payments"]);
  expect(teamsOf(p(["entra-web"]), teams).map((t) => t.id)).toEqual(["web"]);
  expect(teamsOf(p([]), teams)).toEqual([]);
});
