import type { RepoListItem, SuggestionDto } from "@footing/api-contract";

// Which selected opportunities can take a bulk action, and why the others are left out. Pure, so tests can cover it.

export type BulkAction = "snooze" | "wont-adopt" | "draft";
export type BulkRow = { s: SuggestionDto; repo: RepoListItem };
export type BulkTopic = { id: string; draftable: boolean } | undefined;
export type BulkPlan = { run: BulkRow[]; skipped: { row: BulkRow; why: string }[] };

export function bulkPlan(rows: BulkRow[], action: BulkAction, topic: BulkTopic): BulkPlan {
  const plan: BulkPlan = { run: [], skipped: [] };
  for (const row of rows) {
    const why = skipReason(row, action, topic);
    if (why) plan.skipped.push({ row, why });
    else plan.run.push(row);
  }
  return plan;
}

function skipReason({ s, repo }: BulkRow, action: BulkAction, topic: BulkTopic): string | null {
  if (s.state !== "open") return "not open";
  if (action === "draft") {
    if (!topic?.draftable || topic.id !== s.topicId) return "Footing cannot draft this practice";
    // A CODEOWNERS Draft needs an owner first: the repository page has the claim action for that.
    if (s.topicId === "codeowners" && !repo.codeowners?.defaultOwners.length) return "claim an owner first";
    return null;
  }
  return s.actions.includes(action) ? null : "you cannot change this one";
}

/** "3 repos", "1 repo". */
export const repoCount = (n: number) => `${n} repo${n === 1 ? "" : "s"}`;
