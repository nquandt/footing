import { describe, expect, test } from "bun:test";
import type { ProposalDto } from "@footing/api-contract";
import {
  ACTIVE_STATUSES,
  activeFor,
  availabilityText,
  diffLines,
  filterDrafts,
  isActive,
  isBusy,
  ownerLine,
  PROPOSAL_STATUSES,
  pollInterval,
  proposalOwnerLine,
  statusLabel,
  statusQuery,
  statusTone,
} from "../src/ui/drafts.ts";

function proposal(id: string, patch: Partial<ProposalDto> = {}): ProposalDto {
  return {
    id,
    repoId: "repo-1",
    repoKey: "github:github.com/contoso/checkout",
    repoName: "checkout",
    repoUrl: "https://github.com/contoso/checkout",
    topicId: "agents-md",
    topicTitle: "Add AGENTS.md",
    suggestionId: null,
    status: "ready",
    owner: { mode: "on-behalf-of", subject: "ada" },
    requestedBy: "ada",
    requestedByName: "Ada",
    notes: null,
    baseBranch: "main",
    baseRef: "a".repeat(40),
    definition: "footing-proposer@0.1.0",
    title: "Document the repo",
    explanation: "Explain the change.",
    noChange: null,
    verification: null,
    waiting: null,
    sessionUrl: null,
    stillToDo: [],
    files: [],
    leftOut: [],
    problems: [],
    error: null,
    pr: null,
    branch: "agent/footing/agents-md/one",
    runs: [],
    createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-10T00:00:00.000Z",
    expiresAt: "2026-12-24T00:00:00.000Z",
    actions: [],
    ...patch,
  };
}

describe("draft helpers", () => {
  test("labels every status and keeps unknown statuses neutral", () => {
    expect(PROPOSAL_STATUSES).toContain("mismatch");
    expect(statusLabel("ready")).toBe("Ready to review");
    expect(statusLabel("future-status")).toBe("future-status");
    expect(statusTone("failed")).toBe("critical");
    expect(statusTone("future-status")).toBe("neutral");
  });

  test("identifies active work and polls only while drafting or applying", () => {
    expect(ACTIVE_STATUSES).toContain("pr_open");
    expect(isActive("mismatch")).toBe(true);
    expect(isActive("expired")).toBe(false);
    expect(isBusy("drafting")).toBe(true);
    expect(isBusy("ready")).toBe(false);
    expect(pollInterval("applying")).toBe(3000);
    expect(pollInterval("pr_open")).toBe(false);
    expect(pollInterval(undefined)).toBe(false);
  });

  test("describes known and unknown run owners without assuming a person", () => {
    expect(ownerLine({ mode: "service", subject: null }, "ada")).toBe("Runs as the Footing agent");
    expect(ownerLine({ mode: "on-behalf-of", subject: null }, "ada")).toBe("Runs as on-behalf-of");
    expect(ownerLine({ mode: "on-behalf-of", subject: "ada" }, "ada")).toBe("Runs as you");
    expect(ownerLine({ mode: "on-behalf-of", subject: "lee" }, "ada", { userId: "lee", name: "Lee" })).toBe(
      "Runs as Lee",
    );
    expect(ownerLine({ mode: "on-behalf-of", subject: "unknown" }, "ada")).toBe("Runs as unknown");
    expect(ownerLine({ mode: "robot", subject: null }, undefined)).toBe("Runs as robot");
    expect(proposalOwnerLine(proposal("owner", { requestedBy: "ada", requestedByName: "Ada" }), "ada")).toBe(
      "Runs as you",
    );
  });

  test("explains unavailable Drafts and leaves available states unblocked", () => {
    expect(availabilityText({ available: true, reason: null, detail: null })).toBeNull();
    expect(availabilityText({ available: false, reason: "no_agent_host", detail: "no host" })).toContain(
      "no agent host",
    );
    expect(availabilityText({ available: false, reason: "not_contributor", detail: null })).toContain(
      "contributor role",
    );
    expect(availabilityText({ available: false, reason: "unknown", detail: "custom reason" })).toBe("custom reason");
  });

  test("classifies unified diff lines and drops only the final empty line", () => {
    expect(diffLines("diff --git a/a b/a\n@@ -1 +1 @@\n-old\n+new\n context\n")).toEqual([
      { kind: "meta", text: "diff --git a/a b/a" },
      { kind: "hunk", text: "@@ -1 +1 @@" },
      { kind: "del", text: "-old" },
      { kind: "add", text: "+new" },
      { kind: "ctx", text: " context" },
    ]);
    expect(diffLines("\n")).toEqual([{ kind: "ctx", text: "" }]);
  });

  test("finds the newest active repo/topic proposal", () => {
    const old = proposal("old", { updatedAt: "2026-12-09T00:00:00.000Z" });
    const newest = proposal("new", { updatedAt: "2026-12-11T00:00:00.000Z" });
    expect(activeFor([old, proposal("done", { status: "expired" }), newest], "repo-1", "agents-md")?.id).toBe("new");
    expect(activeFor([newest], "other-repo", "agents-md")).toBeUndefined();
  });

  test("searches repo and topic and sorts by update time or repository", () => {
    const a = proposal("a", { repoName: "Zulu", topicTitle: "Add agents", updatedAt: "2026-12-10T00:00:00Z" });
    const b = proposal("b", { repoName: "Alpha", topicTitle: "Improve owners", updatedAt: "2026-12-11T00:00:00Z" });
    expect(filterDrafts([a, b], "owners").map((p) => p.id)).toEqual(["b"]);
    expect(filterDrafts([a, b], undefined).map((p) => p.id)).toEqual(["b", "a"]);
    expect(filterDrafts([a, b], undefined, "oldest").map((p) => p.id)).toEqual(["a", "b"]);
    expect(filterDrafts([a, b], undefined, "repo").map((p) => p.id)).toEqual(["b", "a"]);
  });

  test("maps status filters to the proposal API query", () => {
    expect(statusQuery(undefined)).toBeUndefined();
    expect(statusQuery("all")).toBeUndefined();
    expect(statusQuery("active")).toContain("drafting");
    expect(statusQuery("pr_open")).toBe("pr_open");
    expect(statusQuery("not-a-status")).toBeUndefined();
  });
});
