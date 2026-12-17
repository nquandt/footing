import { z } from "zod";

// Proposals (Phase 3, docs/specs/agent-tasks.md#propose-footing-proposer): a change Footing drafted for one topic of
// one repo, the runs that made and applied it, and its pull request. A proposal is the work of its owner: the
// engineer who started it (`on-behalf-of`, the default) or the agent (`service`); a team agent is a later owner mode,
// so the owner is a mode plus an optional subject, never a person by assumption.

export const PROPOSAL_STATUSES = [
  /** The draft run is queued or running. */
  "drafting",
  /** Drafted and checked: the requester can review and apply it. */
  "ready",
  /** Drafted, but Footing's checks refused it (the problems say why). Nothing can be applied. */
  "invalid",
  /**
   * The agent made no change and said why (the explanation): the fix is outside the repository, no useful change is
   * possible, or the repository already meets the practice. Nothing can be applied; the engineer may draft again.
   */
  "no_change",
  /** The draft or apply run failed, or the host refused it. */
  "failed",
  /** The apply run is pushing the branch and opening the draft pull request. */
  "applying",
  /** The draft pull request is open. */
  "pr_open",
  /** The pushed commit is not the approved change: close the pull request. */
  "mismatch",
  /** The files changed on the default branch since the draft: draft again. */
  "stale",
  "merged",
  "closed",
  "discarded",
  "expired",
] as const;
export const ProposalStatus = z.enum(PROPOSAL_STATUSES);
export type ProposalStatus = z.infer<typeof ProposalStatus>;

/** Statuses where the proposal still holds its suggestion (`proposed` or `pr_open`). */
export const ACTIVE_PROPOSAL_STATUSES: readonly ProposalStatus[] = [
  "drafting",
  "ready",
  "invalid",
  "failed",
  "applying",
  "stale",
  "pr_open",
  "mismatch",
];
/** Statuses the requester may discard from (nothing pushed, or the push did not match). */
export const DISCARDABLE_STATUSES: readonly ProposalStatus[] = ["drafting", "ready", "invalid", "failed", "stale"];

/** Whose work a run is: `on-behalf-of` + the person's Entra object id, `service`, or a later mode. */
export const RunOwner = z.object({ mode: z.string().min(1), subject: z.string().nullable() });
export type RunOwner = z.infer<typeof RunOwner>;

export const ProposalFile = z.object({
  path: z.string(),
  reason: z.string(),
  /** The text at the base commit; null for a new file. */
  before: z.string().nullable(),
  after: z.string(),
  /** Footing's unified diff of before → after. */
  diff: z.string(),
  added: z.number().int(),
  removed: z.number().int(),
});
export type ProposalFile = z.infer<typeof ProposalFile>;

export const ProposalPullRequest = z.object({
  url: z.string(),
  number: z.number().int(),
  branch: z.string(),
  commit: z.string(),
  state: z.enum(["open", "merged", "closed"]),
  checkedAt: z.string().nullable(),
});
export type ProposalPullRequest = z.infer<typeof ProposalPullRequest>;

/** One check before and after a Draft (docs/specs/improve-flow.md#verify). */
export const VerifiedCheck = z.object({
  checkId: z.string(),
  title: z.string(),
  /** A check of the Draft's practice (else another check that changed). */
  ofTopic: z.boolean(),
  before: z.string(),
  after: z.string(),
  /** `not_checked`: a judged check (it needs a judge run before and after). */
  outcome: z.enum(["improved", "regressed", "unresolved", "unchanged", "not_checked"]),
  /** The check's reason after the Draft. */
  reason: z.string(),
});
export type VerifiedCheck = z.infer<typeof VerifiedCheck>;

/** The checks run again with the Draft's files over the base commit: what review and approval show. */
export const DraftVerification = z.object({
  checkedAt: z.string(),
  result: z.enum(["resolved", "partly_resolved", "unresolved", "regressed", "not_checked", "failed"]),
  checks: z.array(VerifiedCheck),
  /** Analyzer problems, or why the verification failed. */
  problems: z.array(z.string()),
});
export type DraftVerification = z.infer<typeof DraftVerification>;

/** One part of a question with several parts: a sub-question, or a field of the agent's form. */
export const DraftQuestionPart = z.object({
  /** The form field name; absent for a sub-question (answered by its place). */
  field: z.string().optional(),
  label: z.string(),
  options: z.array(z.string()),
  allowOther: z.boolean(),
});
export type DraftQuestionPart = z.infer<typeof DraftQuestionPart>;

/** One open question of the author agent, as the engineer sees it (Agent Plane `questions.owner`). */
export const DraftQuestion = z.object({
  id: z.string(),
  title: z.string(),
  /** Suggested answers; the engineer may also write one when `allowOther`. */
  options: z.array(z.string()),
  allowOther: z.boolean(),
  /** A question with parts: one answer for each part, in order (`answers`). Absent: one answer. */
  parts: z.array(DraftQuestionPart).optional(),
});
export type DraftQuestion = z.infer<typeof DraftQuestion>;

/** The agent waits for the engineer's answer (status `drafting`). */
export const DraftWaiting = z.object({ since: z.string(), questions: z.array(DraftQuestion) });
export type DraftWaiting = z.infer<typeof DraftWaiting>;

export const Proposal = z.object({
  id: z.string(),
  repoId: z.string(),
  topicId: z.string(),
  suggestionId: z.string().nullable(),
  /** `<pack id>@<version>` the topic came from. */
  rulePackId: z.string(),
  /** Footing's user id of the person who started it (the Entra object id when deployed). */
  requestedBy: z.string(),
  requestedByName: z.string(),
  owner: RunOwner,
  status: ProposalStatus,
  notes: z.string().nullable(),
  /** The default branch and the commit the draft started from. */
  baseBranch: z.string().nullable(),
  baseRef: z.string(),
  /** `footing-proposer@<version>`. */
  definition: z.string(),
  title: z.string().nullable(),
  explanation: z.string().nullable(),
  /** Why the agent made no change (status `no_change`); null otherwise. Absent in a record from before 2026-12-16. */
  noChange: z.enum(["outside-repo", "no-useful-change", "already-met"]).nullable().optional(),
  /** The checks run again with the Draft (status `ready`); absent in a record from before 2026-12-16. */
  verification: DraftVerification.nullable().optional(),
  /** The agent's open questions while the Draft waits for the engineer; null or absent when it does not wait. */
  waiting: DraftWaiting.nullable().optional(),
  /** The engineer's answers to the agent's questions, oldest first; absent in a record from before 2026-12-17. */
  answers: z
    .array(z.object({ questionId: z.string(), title: z.string(), values: z.array(z.string()), at: z.string() }))
    .optional(),
  /** The Sand session of the last run, in Sand's web app (an https link), when the agent host gives one. */
  sessionUrl: z.string().nullable().optional(),
  stillToDo: z.array(z.string()),
  files: z.array(ProposalFile),
  leftOut: z.array(z.object({ path: z.string(), reason: z.string() })),
  problems: z.array(z.string()),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
  pr: ProposalPullRequest.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  expiresAt: z.string(),
});
export type Proposal = z.infer<typeof Proposal>;

/** Not submitted yet (waits for a slot), then the host's run statuses. */
export const AGENT_RUN_STATUSES = [
  "pending",
  "queued",
  "running",
  "resuming",
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
] as const;
export const AgentRunStatus = z.enum(AGENT_RUN_STATUSES);
export type AgentRunStatus = z.infer<typeof AgentRunStatus>;
export const isRunDone = (s: AgentRunStatus): boolean => ["succeeded", "failed", "cancelled", "timed_out"].includes(s);

/** One Propose run Footing submitted (the `agent_runs` table). Its id is the idempotency key. */
export const AgentRunRecord = z.object({
  id: z.string(),
  proposalId: z.string(),
  purpose: z.enum(["draft", "apply"]),
  owner: RunOwner,
  agent: z.string(),
  persona: z.string(),
  definition: z.string(),
  /** The request as submitted (resubmitted as is after a restart: same idempotency key, same body). */
  request: z.unknown(),
  externalRunId: z.string().nullable(),
  status: AgentRunStatus,
  pollCount: z.number().int(),
  nextPollAt: z.string(),
  /** The host's `deadlineAt`. */
  deadlineAt: z.string().nullable(),
  output: z.unknown().nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AgentRunRecord = z.infer<typeof AgentRunRecord>;
