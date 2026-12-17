import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "@footing/cli";
import { loadConfig } from "@footing/config";
import { devIdentityProvider } from "@footing/identity-dev";
import { fixedClock } from "@footing/ports";
import { loadRulePackDir } from "@footing/rules";
import { createApp } from "@footing/server";
import { openSqliteStore } from "@footing/store-sqlite";

// Team packs (ADR-0020 decision 6): a pack that a team names in `teams[].packs` is evaluated only for the repos the
// team owns, as a `policy` assessment. The canonical level, the history and the suggestions stay footing-core's.
// The healthy fixture's CODEOWNERS names @contoso/payments, so the team owns it; the other two fixtures it does not.

const FIXTURES = fileURLToPath(new URL("./fixtures/repos", import.meta.url));
const CORE = fileURLToPath(new URL("../rulepacks/footing-core", import.meta.url));
const TEAM_PACK = fileURLToPath(new URL("../examples/rulepacks/agent-ready-team", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "footing-team-packs-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const configPath = join(work, "footing.config.yaml");
const dbPath = join(work, "footing.db");
const yaml = (packs: string) => `store: { kind: sqlite, path: footing.db }
rulepacks: { paths: [${JSON.stringify(CORE)}, ${JSON.stringify(TEAM_PACK)}] }
teams:
  - { id: payments, name: Payments, owners: ["@contoso/payments"], packs: [${packs}] }
connections:
${["healthy", "needs-work", "owners-typo"].map((n) => `  - { id: local-${n}, kind: local, config: { path: ${JSON.stringify(join(FIXTURES, n))} } }`).join("\n")}
`;
writeFileSync(configPath, yaml("agent-ready-team"));

async function cli(...args: string[]): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const code = await main([...args, "--config", configPath], {
    out: (l) => lines.push(l),
    clock: fixedClock("2026-12-08T10:00:00.000Z"),
    http: { fetch: () => Promise.reject(new Error("no network in tests")) },
    log: { debug() {}, info() {}, warn() {}, error() {} },
    localGit: async () => ({ out: null, notRepo: true }),
  });
  return { code, out: lines.join("\n") };
}

const key = (name: string) => `local:localhost/${join(FIXTURES, name).replaceAll("\\", "/").replace(/^\/+/, "")}`;

describe("team packs", () => {
  test("assess evaluates a team pack only for the team's repos, as a policy assessment", async () => {
    expect((await cli("discover")).code).toBe(0);
    const r = await cli("assess");
    expect(r.code).toBe(0);
    expect(r.out).toContain("assessed 3 of 3 repo(s)");

    const store = openSqliteStore(dbPath);
    try {
      const rows = await store.read.inventory();
      const byKey = Object.fromEntries(rows.map((row) => [row.repo.key, row]));
      // The canonical view is footing-core's for every repo.
      for (const row of rows) expect(row.assessment?.packId).toBe("footing-core");
      expect(byKey[key("healthy")]?.assessment?.level).toBe(4);

      const team = async (name: string) =>
        store.tx((u) => u.assessments.latestByPack(byKey[key(name)]?.repo.id as string, "policy"));
      const healthy = await team("healthy");
      expect(healthy.map((a) => [a.packId, a.evaluation])).toEqual([["agent-ready-team", "policy"]]);
      expect(await team("needs-work")).toEqual([]);
      expect(await team("owners-typo")).toEqual([]);

      // A team pack makes no suggestions: its topics are not in the repo's opportunities.
      const topics = (await store.tx((u) => u.suggestions.list())).map((s) => s.topicId);
      expect(topics.length).toBeGreaterThan(0);
      expect(topics.filter((t) => ["context-files", "security-policy", "personal-agent-files"].includes(t))).toEqual(
        [],
      );
      expect((await store.read.assessmentHistory()).every((p) => p.packId === "footing-core")).toBe(true);
    } finally {
      store.close();
    }
  });

  test("assess <path> prints the team view after the canonical result", async () => {
    const r = await cli("assess", join(FIXTURES, "healthy"));
    expect(r.code).toBe(0);
    expect(r.out).toContain("footing-core@");
    expect(r.out).toMatch(/team view {2}agent-ready-team@0\.1\.0 {2}level \d/);
  });

  test("the repo detail API serves the team view with the owning team", async () => {
    const store = openSqliteStore(dbPath);
    try {
      const loaded = loadConfig({ path: configPath, env: {} });
      const app = createApp({
        store,
        identity: devIdentityProvider({}, {}),
        teams: loaded.config.teams,
        packs: [await loadRulePackDir(CORE), await loadRulePackDir(TEAM_PACK)],
      });
      const list = (await (await app.request("/api/v1/repos")).json()) as { items: Array<{ id: string; key: string }> };
      const id = (name: string) => list.items.find((i) => i.key === key(name))?.id as string;
      type Detail = {
        assessment: { level: number };
        teamViews?: Array<{ teamIds: string[]; packId: string; checks: Array<{ checkId: string; title: string }> }>;
      };
      const healthy = (await (await app.request(`/api/v1/repos/${id("healthy")}`)).json()) as Detail;
      expect(healthy.assessment.level).toBe(4);
      expect(healthy.teamViews?.map((v) => [v.teamIds, v.packId])).toEqual([[["payments"], "agent-ready-team"]]);
      expect(healthy.teamViews?.[0]?.checks.find((c) => c.checkId === "team.readme")?.title).toBeTruthy();
      const other = (await (await app.request(`/api/v1/repos/${id("needs-work")}`)).json()) as Detail;
      expect(other.teamViews).toEqual([]);
    } finally {
      store.close();
    }
  });

  test("pack preview evaluates a pack over the stored snapshots and writes nothing", async () => {
    const before = openSqliteStore(dbPath);
    const count = async () => (await before.read.assessmentHistory()).length;
    const n = await count();
    try {
      const all = await cli("pack", "preview", TEAM_PACK);
      expect(all.code).toBe(0);
      expect(all.out).toContain("agent-ready-team@0.1.0 over every stored repo: 3 evaluated, nothing written");
      // The fixtures have no README.md and no SECURITY.md; none has a personal agent file.
      expect(all.out).toMatch(/team\.readme\s+0\s+0\s+3\s+0\s+0\s+0/);
      expect(all.out).toMatch(/team\.no-personal-agent-files\s+3\s+0\s+0\s+0\s+0\s+0/);

      const mine = await cli("pack", "preview", TEAM_PACK, "--team", "payments");
      expect(mine.out).toContain("over the repos of team payments: 1 evaluated");

      expect((await cli("pack", "preview", TEAM_PACK, "--team", "nobody")).code).toBe(2);
      expect((await cli("pack", "list")).code).toBe(2);
      expect(await count()).toBe(n);
    } finally {
      before.close();
    }
  });

  test("a team pack that is not loaded, or no canonical pack left, is a config error", async () => {
    writeFileSync(configPath, yaml("agent-ready-team, missing-pack"));
    await expect(cli("assess")).rejects.toThrow("team payments: pack missing-pack is not loaded");
    writeFileSync(configPath, yaml("agent-ready-team, footing-core"));
    await expect(cli("assess")).rejects.toThrow("every loaded pack is a team pack");
    writeFileSync(configPath, yaml("agent-ready-team"));
  });
});
