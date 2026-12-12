import { expect, test } from "bun:test";
import type { RepoListItem } from "@footing/api-contract";
import { filterRepos, ownerState } from "../src/lenses/inventory/InventoryLens.tsx";

function repo(id: string, patch: Partial<RepoListItem> = {}): RepoListItem {
  return {
    id,
    key: `github:example/${id}`,
    name: id,
    url: `https://github.com/example/${id}`,
    platform: "github",
    connection: { id: "github", displayName: "GitHub" },
    namespace: "example",
    archived: false,
    disabled: false,
    visibility: "private",
    defaultBranch: "main",
    lastChangedAt: null,
    tech: [],
    codeowners: { path: null, defaultOwners: [] },
    assessment: null,
    teams: [],
    claim: null,
    ...patch,
  };
}

test("the no-team filter excludes manual claims, and personal claims are in My teams scope", () => {
  const unclaimed = repo("unclaimed");
  const personClaim = repo("person-claim", {
    claim: {
      owner: { kind: "person", id: "ada", name: "Ada" },
      claimedAt: "2026-12-10T09:00:00.000Z",
      claimedByName: "Ada",
    },
  });
  const teamClaim = repo("team-claim", {
    teams: ["core"],
    claim: {
      owner: { kind: "team", id: "core", name: "Core" },
      claimedAt: "2026-12-10T09:00:00.000Z",
      claimedByName: "Ada",
    },
  });
  expect(filterRepos([unclaimed, personClaim, teamClaim], { team: "none" } as never).map((r) => r.id)).toEqual([
    "unclaimed",
  ]);
  expect(
    filterRepos([unclaimed, personClaim, teamClaim], { team: "mine" } as never, {
      pins: new Set(),
      teams: new Set(),
      userId: "ada",
    }).map((r) => r.id),
  ).toEqual(["person-claim"]);
  expect(ownerState(personClaim)).toBe("claimed");
});

test("a declared CODEOWNERS default owner takes precedence over an active manual claim", () => {
  expect(
    ownerState(
      repo("declared", {
        codeowners: { path: ".github/CODEOWNERS", defaultOwners: ["@contoso/core"] },
        claim: {
          owner: { kind: "person", id: "ada", name: "Ada" },
          claimedAt: "2026-12-10T09:00:00.000Z",
          claimedByName: "Ada",
        },
      }),
    ),
  ).toBe("declared");
});
