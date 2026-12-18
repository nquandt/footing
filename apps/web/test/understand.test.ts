import { describe, expect, test } from "bun:test";
import { contextTeam, openCount, teamRepos } from "../src/ui/understand.ts";

const check = (status: string) => ({ status });
const repo = (id: string, name: string, teams: string[], archived = false, statuses: string[] | null = []) => ({
  id,
  name,
  archived,
  teams,
  assessment: statuses === null ? null : { checks: statuses.map(check) },
});

describe("contextTeam", () => {
  test("the team in the address wins when the repo belongs to it", () => {
    expect(contextTeam(["web", "payments"], "payments")).toBe("payments");
  });
  test("else the repo's first team, or none", () => {
    expect(contextTeam(["web", "payments"], "platform")).toBe("web");
    expect(contextTeam(["web"], undefined)).toBe("web");
    expect(contextTeam([], "web")).toBeNull();
  });
});

describe("openCount", () => {
  test("counts fail and warn, and is null when not assessed", () => {
    expect(openCount(repo("r", "r", [], false, ["pass", "fail", "warn", "skip", "fail"]))).toBe(3);
    expect(openCount(repo("r", "r", [], false, null))).toBeNull();
  });
});

describe("teamRepos", () => {
  test("only the team's repos, by name, archived last", () => {
    const list = [
      repo("1", "ledger", ["payments"]),
      repo("2", "old-api", ["payments"], true),
      repo("3", "billing", ["payments", "web"]),
      repo("4", "site", ["web"]),
    ];
    expect(teamRepos(list, "payments").map((r) => r.name)).toEqual(["billing", "ledger", "old-api"]);
  });
});
