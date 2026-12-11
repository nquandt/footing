import { describe, expect, test } from "bun:test";
import {
  filterHomeRepos,
  filterImproveRows,
  sortHomeRepos,
  sortImproveGroups,
  sortImproveRows,
} from "../src/ui/listFilters.ts";

const repo = (name: string, lastChangedAt: string) => ({
  key: `github:example/${name}`,
  name,
  namespace: "example",
  tech: ["TypeScript"],
  lastChangedAt,
});

const homeRepos = [repo("zeta", "2026-01-01"), repo("alpha", "2026-02-01")];

describe("web list filters and sorts", () => {
  test("searches home repositories across name, key, namespace and technology", () => {
    expect(filterHomeRepos(homeRepos, "typescript").map((r) => r.name)).toEqual(["zeta", "alpha"]);
    expect(filterHomeRepos(homeRepos, "example/alpha").map((r) => r.name)).toEqual(["alpha"]);
    expect(filterHomeRepos(homeRepos, "missing")).toEqual([]);
  });

  test("sorts home repositories without changing the opportunity-first default order", () => {
    expect(sortHomeRepos(homeRepos, "priority").map((r) => r.name)).toEqual(["zeta", "alpha"]);
    expect(sortHomeRepos(homeRepos, "name").map((r) => r.name)).toEqual(["alpha", "zeta"]);
    expect(sortHomeRepos(homeRepos, "changed").map((r) => r.name)).toEqual(["alpha", "zeta"]);
  });

  test("searches and sorts Improve rows and groups", () => {
    const secure = { topicTitle: "Secure builds", repo: repo("zeta", "2026-03-01") };
    const cache = { topicTitle: "Cache builds", repo: repo("alpha", "2026-02-01") };

    const rows = [secure, cache];
    expect(filterImproveRows(rows, "secure")).toEqual([secure]);
    expect(filterImproveRows(rows, "example/alpha")).toEqual([cache]);
    expect(sortImproveRows(rows, "name").map((row) => row.repo.name)).toEqual(["alpha", "zeta"]);
    expect(sortImproveRows(rows, "changed").map((row) => row.repo.name)).toEqual(["zeta", "alpha"]);
    expect(
      sortImproveGroups(
        [
          { id: "secure", title: "Secure builds", rows: [secure] },
          { id: "cache", title: "Cache builds", rows: [cache] },
        ],
        "name",
      ).map((group) => group.id),
    ).toEqual(["cache", "secure"]);
    expect(
      sortImproveGroups(
        [
          { id: "secure", title: "Secure builds", rows: [secure] },
          { id: "cache", title: "Cache builds", rows: [cache] },
        ],
        "changed",
      ).map((group) => group.id),
    ).toEqual(["secure", "cache"]);
  });
});
