import { describe, expect, test } from "bun:test";
import { isUnderstandPath, searchHits } from "../src/ui/siteSearch.ts";

const src = {
  repos: [
    { id: "r1", name: "payments-gateway", namespace: "Payments", archived: false },
    { id: "r2", name: "gateway-docs", namespace: "Platform", archived: true },
    { id: "r3", name: "billing", namespace: "Payments", archived: false },
  ],
  teams: [
    { id: "payments", name: "Payments", repos: 4 },
    { id: "web", name: "Web", repos: 1 },
  ],
  topics: [
    { id: "agents-md", title: "AGENTS.md", effort: "15 minutes" },
    { id: "codeowners", title: "CODEOWNERS" },
  ],
};

describe("searchHits", () => {
  test("an empty query finds nothing", () => {
    expect(searchHits("  ", src)).toEqual([]);
  });

  test("a label that starts with the query comes first, then a word start, then the namespace", () => {
    const hits = searchHits("pay", src).map((h) => `${h.kind}:${h.id}`);
    expect(hits).toEqual(["repo:r1", "team:payments", "repo:r3"]);
  });

  test("a word inside the name matches, and an archived repo says so", () => {
    const hits = searchHits("gateway", src);
    expect(hits.map((h) => h.id)).toEqual(["r2", "r1"]);
    expect(hits[0]?.detail).toBe("Platform · archived");
  });

  test("practices match on the title and the id, case ignored", () => {
    expect(searchHits("agents", src).map((h) => h.id)).toEqual(["agents-md"]);
    expect(searchHits("codeOWN", src)[0]).toEqual({
      kind: "practice",
      id: "codeowners",
      label: "CODEOWNERS",
      detail: "",
    });
  });

  test("every word must match, and the list is capped", () => {
    expect(searchHits("billing payments", src).map((h) => h.id)).toEqual(["r3"]);
    expect(searchHits("a", src, 2)).toHaveLength(2);
  });

  test("team detail counts its repos", () => {
    expect(searchHits("web", src)[0]?.detail).toBe("1 repo");
    expect(searchHits("agents", src)[0]?.detail).toBe("15 minutes");
  });
});

describe("isUnderstandPath", () => {
  test("organization, team, repository and the repo list are Understand", () => {
    for (const p of ["/", "/home", "/health", "/inventory", "/teams/web", "/repos/r1"]) {
      expect(isUnderstandPath(p)).toBe(true);
    }
  });

  test("Improve, Guide, CLI, Admin and a Draft are not", () => {
    for (const p of ["/improve", "/guide", "/cli", "/admin/jobs", "/repos/r1/draft/agents-md", "/proposals/p1"]) {
      expect(isUnderstandPath(p)).toBe(false);
    }
  });
});
