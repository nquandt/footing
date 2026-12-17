import { teamMatcher } from "@footing/config";
import type { CheckStatus } from "@footing/domain";
import { evaluatePack, loadRulePackDir, packRequiredFacts } from "@footing/rules";
import type { Runtime } from "./runtime.ts";

/**
 * `footing pack preview <dir> [--team <id>]`: evaluate a rule pack over the stored snapshots, without a collect and
 * without a write. It shows a team what its pack would say before the pack is added to `rulepacks.paths`: the level
 * of each repo, and per check how many repos pass, fail, do not apply or read unknown. A repo whose snapshot lacks
 * a fact the pack needs is counted as "needs collection" (the next `footing assess` collects it) and not evaluated.
 * Agent-judgment checks read unknown here: the preview starts no judge run.
 */
export async function packPreviewCmd(rt: Runtime, dir: string, teamId?: string): Promise<number> {
  const pack = await loadRulePackDir(dir);
  const teams = rt.loaded.config.teams;
  const team = teamId ? teams.find((t) => t.id === teamId) : undefined;
  if (teamId && !team) {
    rt.out(`unknown team: ${teamId} (teams in the config: ${teams.map((t) => t.id).join(", ") || "none"})`);
    return 2;
  }
  const owns = team ? teamMatcher([team]) : null;
  const required = packRequiredFacts(pack);
  const now = rt.clock.now();

  const levels = new Map<number, number>();
  const counts = new Map<string, Record<CheckStatus, number>>();
  const missing = new Map<string, number>();
  let evaluated = 0;
  let needsCollection = 0;
  let notCollected = 0;

  for (const row of await rt.store.read.inventory()) {
    const defaultOwners = row.facts["codeowners.default_owners"];
    if (
      owns &&
      owns({
        key: row.repo.key,
        codeowners: { defaultOwners: Array.isArray(defaultOwners) ? (defaultOwners as string[]) : [] },
      }).length === 0
    )
      continue;
    const facts = await rt.store.tx(async (u) => {
      const snap = await u.snapshots.latestForRepo(row.repo.id);
      return snap ? await u.snapshots.facts(snap.id) : null;
    });
    if (!facts) {
      notCollected++;
      continue;
    }
    const keys = new Set(facts.map((f) => f.key));
    const absent = required.filter((k) => !keys.has(k));
    if (absent.length > 0) {
      needsCollection++;
      for (const k of absent) missing.set(k, (missing.get(k) ?? 0) + 1);
      continue;
    }
    const result = evaluatePack(pack, facts, { now });
    evaluated++;
    levels.set(result.level, (levels.get(result.level) ?? 0) + 1);
    for (const r of result.results) {
      const c = counts.get(r.checkId) ?? { pass: 0, fail: 0, warn: 0, not_applicable: 0, unknown: 0, error: 0 };
      c[r.status]++;
      counts.set(r.checkId, c);
    }
  }

  const m = pack.manifest.metadata;
  const scope = team ? `the repos of team ${team.id}` : "every stored repo";
  rt.out(`${m.id}@${m.version} over ${scope}: ${evaluated} evaluated, nothing written`);
  if (needsCollection > 0) {
    const keys = [...missing.keys()].sort().join(", ");
    rt.out(
      `  ${needsCollection} need collection (no ${keys} yet): run \`footing assess --force\` with the pack loaded`,
    );
  }
  if (notCollected > 0) rt.out(`  ${notCollected} not collected yet`);
  if (evaluated === 0) return 0;
  const levelLine = [...levels.entries()]
    .sort(([a], [b]) => a - b)
    .map(([l, n]) => `level ${l}: ${n}`)
    .join("  ");
  rt.out(`  ${levelLine}`);
  rt.out("");
  const width = Math.max(5, ...pack.checks.map((c) => c.id.length));
  const heads = ["pass", "warn", "fail", "n/a", "unknown", "error"];
  rt.out(`  ${"check".padEnd(width)}  ${heads.join("  ")}`);
  for (const check of pack.checks) {
    const c = counts.get(check.id);
    if (!c) continue;
    const cells = [c.pass, c.warn, c.fail, c.not_applicable, c.unknown, c.error];
    rt.out(`  ${check.id.padEnd(width)}  ${cells.map((n, i) => String(n).padStart(heads[i]?.length ?? 4)).join("  ")}`);
  }
  return 0;
}
