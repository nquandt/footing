import type { RepoListItem } from "@footing/api-contract";

type HomeRepo = Pick<RepoListItem, "key" | "name" | "namespace" | "tech" | "lastChangedAt">;
export type HomeRepoSort = "priority" | "name" | "changed";

/** Filters the home repo list by the fields people can see in its rows. */
export function filterHomeRepos<T extends HomeRepo>(items: readonly T[], query: string | undefined): T[] {
  const q = query?.trim().toLowerCase();
  if (!q) return [...items];
  return items.filter((repo) =>
    `${repo.name} ${repo.key} ${repo.namespace} ${repo.tech.join(" ")}`.toLowerCase().includes(q),
  );
}

/** Keeps the existing opportunity-first order unless a person chooses another sort. */
export function sortHomeRepos<T extends HomeRepo>(items: readonly T[], sort: HomeRepoSort): T[] {
  const rows = [...items];
  if (sort === "name") return rows.sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
  if (sort === "changed")
    return rows.sort(
      (a, b) => (b.lastChangedAt ?? "").localeCompare(a.lastChangedAt ?? "") || a.name.localeCompare(b.name),
    );
  return rows;
}

type ImproveRepo = Pick<RepoListItem, "key" | "name" | "namespace" | "tech" | "lastChangedAt">;
export type ImproveSort = "name" | "changed";
export type ImproveListRow = { topicTitle: string; repo: ImproveRepo };
export type ImproveGroup<T> = { id: string; title: string; rows: T[] };

/** Searches practice and repository details across the Improve lens. */
export function filterImproveRows<T extends ImproveListRow>(rows: readonly T[], query: string | undefined): T[] {
  const q = query?.trim().toLowerCase();
  if (!q) return [...rows];
  return rows.filter(({ topicTitle, repo }) =>
    `${topicTitle} ${repo.name} ${repo.key} ${repo.namespace} ${repo.tech.join(" ")}`.toLowerCase().includes(q),
  );
}

/** Sorts repositories by name or most recent change, with stable readable tie-breakers. */
export function sortImproveRows<T extends ImproveListRow>(rows: readonly T[], sort: ImproveSort): T[] {
  return [...rows].sort((a, b) =>
    sort === "changed"
      ? (b.repo.lastChangedAt ?? "").localeCompare(a.repo.lastChangedAt ?? "") || a.repo.name.localeCompare(b.repo.name)
      : a.repo.name.localeCompare(b.repo.name) || a.repo.key.localeCompare(b.repo.key),
  );
}

/** Sorts practice groups alphabetically or by their newest repository change. */
export function sortImproveGroups<T extends ImproveListRow>(groups: readonly ImproveGroup<T>[], sort: ImproveSort) {
  return [...groups].sort((a, b) => {
    if (sort === "name") return a.title.localeCompare(b.title);
    const latestA = a.rows.reduce((latest, row) => {
      const changed = row.repo.lastChangedAt ?? "";
      return changed.localeCompare(latest) > 0 ? changed : latest;
    }, "");
    const latestB = b.rows.reduce((latest, row) => {
      const changed = row.repo.lastChangedAt ?? "";
      return changed.localeCompare(latest) > 0 ? changed : latest;
    }, "");
    return latestB.localeCompare(latestA) || a.title.localeCompare(b.title);
  });
}
