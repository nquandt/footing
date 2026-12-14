import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "@footing/cli";
import { devIdentityProvider } from "@footing/identity-dev";
import { fixedClock } from "@footing/ports";
import { createApp } from "@footing/server";
import { openSqliteStore } from "@footing/store-sqlite";

// End to end on a laptop, no tokens, no network: the local connector over fixture checkouts →
// `footing discover` / `assess` / `report` → the server's /api/v1/repos on the same SQLite file. The fixtures are
// folders, not git work trees: the connector's git answers so (no process; the connector's own tests run real git).

const FIXTURES = fileURLToPath(new URL("./fixtures/repos", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "footing-e2e-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const configPath = join(work, "footing.config.yaml");
const dbPath = join(work, "footing.db");
writeFileSync(
  configPath,
  `store: { kind: sqlite, path: footing.db }
connections:
${["healthy", "needs-work", "owners-typo"].map((n) => `  - { id: local-${n}, kind: local, config: { path: ${JSON.stringify(join(FIXTURES, n))} } }`).join("\n")}
`,
);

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

// The local connector keys a checkout by its path with forward slashes (C:\x\y → C:/x/y on Windows).
const key = (name: string) => `local:localhost/${join(FIXTURES, name).replaceAll("\\", "/").replace(/^\/+/, "")}`;

describe("footing CLI end to end (local connector)", () => {
  test("discover lists the fixture checkouts", async () => {
    const r = await cli("discover");
    expect(r.code).toBe(0);
    expect(r.out).toContain("local-healthy: 1 namespace(s), 1 repo(s)");
    expect(r.out).toContain("local-needs-work: 1 namespace(s), 1 repo(s)");
  });

  test("assess collects facts, runs footing-core and stores results", async () => {
    const r = await cli("assess");
    expect(r.code).toBe(0);
    expect(r.out).toContain("assessed 3 of 3 repo(s)");

    const store = openSqliteStore(dbPath);
    try {
      const rows = await store.read.inventory();
      const byKey = Object.fromEntries(rows.map((row) => [row.repo.key, row]));
      const statuses = (name: string) =>
        Object.fromEntries(byKey[key(name)]?.assessment?.results.map((x) => [x.checkId, x.status]) ?? []);

      // The healthy fixture meets every level: real file patterns and line probes over real files.
      const healthy = statuses("healthy");
      expect(healthy["activity.recent-change"]).toBe("not_applicable"); // fixtures aren't git work trees
      // No model configured: the judged check is unknown, and (not required until calibration) the level holds.
      expect(healthy["agents-md.accurate"]).toBe("unknown");
      expect(
        Object.entries(healthy).filter(
          ([id, s]) => s !== "pass" && id !== "activity.recent-change" && id !== "agents-md.accurate",
        ),
      ).toEqual([]);
      expect(byKey[key("healthy")]?.assessment?.level).toBe(4);
      expect(byKey[key("healthy")]?.facts["tech.frameworks"]).toEqual(["hono", "react"]);
      expect(byKey[key("healthy")]?.facts["codeowners.default_owners"]).toEqual(["@contoso/payments"]);

      expect(statuses("needs-work")).toMatchObject({
        "agents-md.present": "fail",
        "codeowners.present": "fail",
        "codeowners.valid": "not_applicable",
      });
      expect(byKey[key("needs-work")]?.assessment?.level).toBe(0);
      expect(byKey[key("needs-work")]?.facts["tech.frameworks"]).toEqual(["flask"]);

      expect(statuses("owners-typo")).toMatchObject({
        "agents-md.present": "pass",
        "codeowners.present": "pass",
        "codeowners.valid": "fail",
      });

      const snapshot = await store.tx((u) => u.snapshots.latestForRepo(byKey[key("healthy")]?.repo.id as string));
      expect(snapshot?.collectorVersions).toMatchObject({ "connector:local": "0.1.0", "analyzer:files": "0.3.0" });
      expect(await store.tx((u) => u.rulepacks.active("footing-core"))).toMatchObject({ version: "0.3.0-draft.2" });
    } finally {
      store.close();
    }
  });

  test("report prints the table", async () => {
    const r = await cli("report");
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/REPO\s+LEVEL\s+activity\.recent-change\s+agents-md\.accurate\s+agents-md\.present/);
    expect(r.out).toMatch(/3 repo\(s\), \d+ opportunities/);
    const json = JSON.parse((await cli("report", "--json")).out) as unknown[];
    expect(json).toHaveLength(3);
  });

  test("assess <path> handles one checkout directly", async () => {
    const r = await cli("assess", join(FIXTURES, "needs-work"));
    expect(r.code).toBe(0);
    expect(r.out).toContain("opportunity agents-md.present");
    expect(r.out).toContain("No AGENTS.md at the repository root.");
  });

  test("the server serves the results at /api/v1/repos", async () => {
    const store = openSqliteStore(dbPath);
    try {
      const app = createApp({ store, identity: devIdentityProvider({}, {}) });
      const health = await app.request("/healthz");
      expect(await health.json()).toEqual({ status: "ok", version: "dev" });
      const res = await app.request("/api/v1/repos?q=healthy");
      const body = (await res.json()) as { items: Array<{ key: string; assessment: { level: number } }> };
      expect(body.items.map((i) => i.key)).toEqual([key("healthy")]);
      expect(body.items[0]?.assessment.level).toBe(4);
    } finally {
      store.close();
    }
  });
});
