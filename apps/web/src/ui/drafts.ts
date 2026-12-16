import type { DraftAvailability, ProposalDto } from "@footing/api-contract";

// Drafts (Phase 3, docs/specs/improve-flow.md): what the web app says about a proposal and the Draft button.
// Pure functions, so the words are tested once and every page says the same thing.

export type ProposalStatus = ProposalDto["status"];
export type Tone = "busy" | "good" | "warn" | "critical" | "neutral";

/** A label, a tone (the chip's color and icon) and one line on what happens next, for every status. */
export const PROPOSAL_STATUS: Record<ProposalStatus, { label: string; tone: Tone; next: string }> = {
  drafting: { label: "Drafting", tone: "busy", next: "The agent is drafting the change. This page updates by itself." },
  ready: {
    label: "Ready to review",
    tone: "good",
    next: "Review the files below, then open a draft pull request or download the patch.",
  },
  invalid: {
    label: "Didn't pass checks",
    tone: "critical",
    next: "Footing's checks refused the draft, so nothing can be applied. Discard it and draft again.",
  },
  no_change: {
    label: "No change",
    tone: "neutral",
    next: "The agent made no change. The explanation below says why. You can draft again with notes.",
  },
  failed: { label: "Failed", tone: "critical", next: "The run didn't finish. The error below says why." },
  applying: {
    label: "Opening pull request",
    tone: "busy",
    next: "The agent is pushing the branch and opening a draft pull request. This page updates by itself.",
  },
  pr_open: { label: "Pull request open", tone: "good", next: "Review and merge the pull request on the platform." },
  mismatch: {
    label: "Pushed change doesn't match",
    tone: "critical",
    next: "The pushed commit is not the change you approved. Close the pull request without merging it.",
  },
  stale: {
    label: "Out of date",
    tone: "warn",
    next: "The files changed on the default branch since the draft. Discard it and draft again.",
  },
  merged: { label: "Merged", tone: "good", next: "The pull request merged." },
  closed: { label: "Pull request closed", tone: "neutral", next: "The pull request was closed without merging." },
  discarded: { label: "Discarded", tone: "neutral", next: "This draft was discarded." },
  expired: { label: "Expired", tone: "neutral", next: "This draft expired before it was applied." },
};

export const PROPOSAL_STATUSES = Object.keys(PROPOSAL_STATUS) as ProposalStatus[];

type Verification = NonNullable<ProposalDto["verification"]>;

/** The verification of a Draft in one line: the checks run again with its files over the base commit. */
export const VERIFY_RESULT: Record<Verification["result"], { label: string; tone: Tone; next: string }> = {
  resolved: { label: "Resolves the finding", tone: "good", next: "Every checked check of this practice passes." },
  partly_resolved: {
    label: "Partly resolves the finding",
    tone: "warn",
    next: "Some checks of this practice still do not pass.",
  },
  unresolved: {
    label: "Does not resolve the finding",
    tone: "critical",
    next: "No check of this practice changed. Discard it and draft again with notes.",
  },
  regressed: {
    label: "Makes a check worse",
    tone: "critical",
    next: "A check that passed before does not pass with this change. Review it before you open a pull request.",
  },
  not_checked: {
    label: "Not checked",
    tone: "neutral",
    next: "This practice's checks are judged; the judge does not run again for a Draft yet.",
  },
  failed: { label: "Check failed", tone: "warn", next: "Footing could not run the checks again. Review the diff." },
};

export const VERIFY_OUTCOME: Record<Verification["checks"][number]["outcome"], { label: string; tone: Tone }> = {
  improved: { label: "Improved", tone: "good" },
  regressed: { label: "Regressed", tone: "critical" },
  unresolved: { label: "Unresolved", tone: "critical" },
  unchanged: { label: "Unchanged", tone: "neutral" },
  not_checked: { label: "Not checked (judged)", tone: "neutral" },
};

/** Why the agent made no change, in words. */
export const NO_CHANGE_REASON: Record<NonNullable<ProposalDto["noChange"]>, string> = {
  "outside-repo": "The fix is outside the repository's files (a setting or a platform change).",
  "already-met": "The repository already meets this practice at the assessed commit.",
  "no-useful-change": "The agent found no useful change without more information.",
};

/** Statuses that still hold the suggestion: one per repo and practice at a time (the domain's active list). */
export const ACTIVE_STATUSES: readonly ProposalStatus[] = [
  "drafting",
  "ready",
  "invalid",
  "failed",
  "applying",
  "stale",
  "pr_open",
  "mismatch",
];

export const statusLabel = (s: string): string => PROPOSAL_STATUS[s as ProposalStatus]?.label ?? s;
export const statusTone = (s: string): Tone => PROPOSAL_STATUS[s as ProposalStatus]?.tone ?? "neutral";
export const isActive = (s: string): boolean => ACTIVE_STATUSES.includes(s as ProposalStatus);
/** The agent is working: the page polls and shows progress. */
export const isBusy = (s: string): boolean => s === "drafting" || s === "applying";

/** How often the proposal page refetches: every few seconds while a run works, otherwise not at all. */
export const POLL_MS = 3000;
export const pollInterval = (s: string | undefined): number | false => (s && isBusy(s) ? POLL_MS : false);

/**
 * Whose work the runs are. Never assumes a person: `on-behalf-of` is the caller ("you") or someone named, `service`
 * is the Footing agent, and a mode this app doesn't know yet is shown as it is.
 */
export function ownerLine(
  owner: { mode: string; subject: string | null },
  me: string | undefined,
  known: { userId: string; name: string } | null = null,
): string {
  if (owner.mode === "service") return "Runs as the Footing agent";
  if (owner.mode === "on-behalf-of") {
    if (!owner.subject) return `Runs as ${owner.mode}`;
    if (owner.subject === me) return "Runs as you";
    return `Runs as ${known && known.userId === owner.subject ? known.name : owner.subject}`;
  }
  return `Runs as ${owner.mode}${owner.subject ? ` (${owner.subject})` : ""}`;
}

/** The owner line of a proposal: the subject's name is known when it is the requester. */
export const proposalOwnerLine = (p: ProposalDto, me: string | undefined): string =>
  ownerLine(p.owner, me, { userId: p.requestedBy, name: p.requestedByName });

/** Why the Draft button is off, in a few plain words (the server's `detail` goes in the tooltip). Null when on. */
export function availabilityText(a: Pick<DraftAvailability, "available" | "reason" | "detail">): string | null {
  if (a.available) return null;
  switch (a.reason) {
    case "no_agent_host":
      return "Drafts are off here: no agent host is set up.";
    case "not_contributor":
      return "Drafting needs the contributor role.";
    case "not_opted_in":
      return "The team that owns this repo hasn't turned on drafts.";
    case "limit_reached":
      return "This repo reached today's draft limit. Try tomorrow.";
    default:
      return a.detail ?? (a.reason ? `Drafts are not available (${a.reason}).` : "Drafts are not available.");
  }
}

export type DiffKind = "add" | "del" | "hunk" | "meta" | "ctx";

/** One line of a unified diff: an added or removed line, a hunk header, a file header or a context line. */
export function classifyDiffLine(line: string): DiffKind {
  if (line.startsWith("+++ ") || line.startsWith("--- ") || line === "+++" || line === "---") return "meta";
  if (line.startsWith("diff ") || line.startsWith("index ") || line.startsWith("\\")) return "meta";
  if (line.startsWith("new file mode") || line.startsWith("deleted file mode")) return "meta";
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "ctx";
}

/** The lines of a diff with their kinds; a trailing newline gives no empty last line. */
export function diffLines(diff: string): Array<{ kind: DiffKind; text: string }> {
  const lines = diff.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((text) => ({ kind: classifyDiffLine(text), text }));
}

/** The active proposal of one repo and practice, if any (the newest when the list holds more). */
export function activeFor(items: readonly ProposalDto[], repoId: string, topicId: string): ProposalDto | undefined {
  return items
    .filter((p) => p.repoId === repoId && p.topicId === topicId && isActive(p.status))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
}

export type DraftSort = "updated" | "oldest" | "repo";

/** The drafts list: a search on repo and practice, then the sort (newest change first by default). */
export function filterDrafts(items: readonly ProposalDto[], q: string | undefined, sort: DraftSort = "updated") {
  const needle = q?.trim().toLowerCase();
  const rows = needle
    ? items.filter((p) =>
        `${p.repoName} ${p.repoKey} ${p.topicId} ${p.topicTitle} ${p.title ?? ""}`.toLowerCase().includes(needle),
      )
    : [...items];
  return rows.sort((a, b) =>
    sort === "repo"
      ? a.repoName.localeCompare(b.repoName) || a.topicTitle.localeCompare(b.topicTitle)
      : sort === "oldest"
        ? a.updatedAt.localeCompare(b.updatedAt)
        : b.updatedAt.localeCompare(a.updatedAt),
  );
}

/** The status filter's value as the API's `status` list: `active`, one status, or nothing (all). */
export function statusQuery(v: string | undefined): string | undefined {
  if (!v) return undefined;
  if (v === "active") return ACTIVE_STATUSES.join(",");
  return PROPOSAL_STATUSES.includes(v as ProposalStatus) ? v : undefined;
}
