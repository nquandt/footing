import type { CheckStatus } from "@footing/domain";
import type { InventoryRow } from "@footing/ports";

// Copy follows the brief's tone: a failing check is an "opportunity", never "behind".
const LABEL: Record<CheckStatus, string> = {
  pass: "pass",
  fail: "opportunity",
  warn: "warn",
  not_applicable: "n/a",
  unknown: "unknown",
  error: "error",
};

export function renderTable(header: string[], rows: string[][]): string {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (cells: string[]) =>
    cells
      .map((c, i) => c.padEnd(widths[i] as number))
      .join("  ")
      .trimEnd();
  return [line(header), line(widths.map((w) => "-".repeat(w))), ...rows.map(line)].join("\n");
}

export function reportTable(rows: InventoryRow[]): string {
  const checkIds = [...new Set(rows.flatMap((r) => r.assessment?.results.map((x) => x.checkId) ?? []))].sort();
  const header = ["REPO", "LEVEL", ...checkIds, "LAST CHANGE"];
  const body = rows.map((r) => {
    const results = new Map(r.assessment?.results.map((x) => [x.checkId, x.status]) ?? []);
    const level = r.assessment ? `L${r.assessment.level}${r.assessment.levelState === "unconfirmed" ? "?" : ""}` : "-";
    const last = r.facts["git.default_branch.last_commit_at"];
    const name = `${r.repo.key}${r.repo.archived ? " (archived)" : ""}`;
    return [
      name,
      level,
      ...checkIds.map((id) => {
        const s = results.get(id);
        return s ? LABEL[s] : "-";
      }),
      typeof last === "string" ? last.slice(0, 10) : "-",
    ];
  });
  const opportunities = rows.reduce(
    (n, r) => n + (r.assessment?.results.filter((x) => x.status === "fail").length ?? 0),
    0,
  );
  const notAssessed = rows.filter((r) => !r.assessment).length;
  const footer = `${rows.length} repo(s), ${opportunities} opportunit${opportunities === 1 ? "y" : "ies"}${notAssessed ? `, ${notAssessed} not assessed yet (run \`footing assess\`)` : ""}`;
  return `${renderTable(header, body)}\n\n${footer}`;
}

/** Per-check reasons for one repo (used after `footing assess <path>`). */
/** A team pack's result for one repo (a `policy` assessment): the team's view, not the canonical level. */
export function teamDetail(a: NonNullable<InventoryRow["assessment"]>): string {
  const lines = [`  team view  ${a.packId}@${a.packVersion}  level ${a.level} (${a.levelState})`];
  for (const r of a.results) lines.push(`  ${LABEL[r.status].padEnd(11)} ${r.checkId.padEnd(24)} ${r.reason}`);
  return lines.join("\n");
}

export function reportDetail(row: InventoryRow): string {
  if (!row.assessment) return `${row.repo.key}: not assessed yet`;
  const a = row.assessment;
  const lines = [`${row.repo.key}  ${a.packId}@${a.packVersion}  level ${a.level} (${a.levelState})`];
  for (const r of a.results) lines.push(`  ${LABEL[r.status].padEnd(11)} ${r.checkId.padEnd(24)} ${r.reason}`);
  return lines.join("\n");
}
