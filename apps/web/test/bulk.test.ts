import { describe, expect, test } from "bun:test";
import type { RepoListItem, SuggestionDto } from "@footing/api-contract";
import { type BulkRow, bulkPlan, repoCount } from "../src/ui/bulk.ts";

const row = (id: string, s: Partial<SuggestionDto> = {}, owners: string[] = ["@team"]): BulkRow => ({
  s: { id, topicId: "ci", state: "open", actions: ["snooze", "wont-adopt", "assign"], ...s } as SuggestionDto,
  repo: { id: `r-${id}`, name: id, codeowners: { defaultOwners: owners } } as unknown as RepoListItem,
});

describe("bulkPlan", () => {
  test("snooze runs the open rows that allow it and names why the others are left out", () => {
    const plan = bulkPlan(
      [row("a"), row("b", { actions: ["assign"] }), row("c", { state: "snoozed" })],
      "snooze",
      undefined,
    );
    expect(plan.run.map((r) => r.s.id)).toEqual(["a"]);
    expect(plan.skipped.map((x) => [x.row.s.id, x.why])).toEqual([
      ["b", "you cannot change this one"],
      ["c", "not open"],
    ]);
  });

  test("won't adopt needs the wont-adopt action", () => {
    const plan = bulkPlan([row("a"), row("b", { actions: ["snooze"] })], "wont-adopt", undefined);
    expect(plan.run.map((r) => r.s.id)).toEqual(["a"]);
  });

  test("draft needs a draftable topic for the same practice", () => {
    expect(bulkPlan([row("a")], "draft", { id: "ci", draftable: false }).run).toEqual([]);
    expect(bulkPlan([row("a")], "draft", { id: "docs", draftable: true }).run).toEqual([]);
    expect(bulkPlan([row("a")], "draft", { id: "ci", draftable: true }).run.length).toBe(1);
  });

  test("a CODEOWNERS draft needs an owner first", () => {
    const plan = bulkPlan([row("a", { topicId: "codeowners" }), row("b", { topicId: "codeowners" }, [])], "draft", {
      id: "codeowners",
      draftable: true,
    });
    expect(plan.run.map((r) => r.s.id)).toEqual(["a"]);
    expect(plan.skipped[0]?.why).toBe("claim an owner first");
  });

  test("repoCount", () => {
    expect(repoCount(1)).toBe("1 repo");
    expect(repoCount(3)).toBe("3 repos");
  });
});
