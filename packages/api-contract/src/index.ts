import {
  CheckStatus,
  DraftVerification,
  DraftWaiting,
  LevelState,
  ProposalStatus,
  REASON_MAX,
  SuggestionState,
  Visibility,
} from "@footing/domain";
import { z } from "zod";

// HTTP contract shared by apps/server and apps/web (docs/specs/api.md). Phase 0.5: the inventory
// endpoint. OpenAPI generation (@hono/zod-openapi) comes with the next endpoints.

export const CheckResultDto = z.object({ checkId: z.string(), status: CheckStatus, reason: z.string() });

export const AssessmentDto = z.object({
  id: z.string(),
  packId: z.string(),
  packVersion: z.string(),
  createdAt: z.string(),
  level: z.number().int(),
  levelState: LevelState,
  checks: z.array(CheckResultDto),
});

/** Who a claim names (the `manual` ownership source, docs/specs/ownership.md): a person or a configured team. */
export const ClaimOwnerDto = z.object({ kind: z.enum(["person", "team"]), id: z.string(), name: z.string() });
export type ClaimOwnerDto = z.infer<typeof ClaimOwnerDto>;

export const RepoListItem = z.object({
  id: z.string(),
  key: z.string(),
  name: z.string(),
  url: z.string(),
  platform: z.string(),
  connection: z.object({ id: z.string(), displayName: z.string() }),
  namespace: z.string(),
  archived: z.boolean(),
  disabled: z.boolean(),
  visibility: Visibility.nullable(),
  defaultBranch: z.string().nullable(),
  lastChangedAt: z.string().nullable(),
  tech: z.array(z.string()),
  codeowners: z.object({ path: z.string().nullable(), defaultOwners: z.array(z.string()) }).nullable(),
  assessment: AssessmentDto.nullable(),
  /**
   * Ids of the configured teams that own the repo: CODEOWNERS handles, repo patterns, or the team that claimed it
   * (while CODEOWNERS names no default owner).
   */
  teams: z.array(z.string()),
  /** The active claim, while CODEOWNERS names no default owner (a declared default owner wins); else null. */
  claim: z.object({ owner: ClaimOwnerDto, claimedAt: z.string(), claimedByName: z.string() }).nullable(),
});
export type RepoListItem = z.infer<typeof RepoListItem>;

export const RepoListResponse = z.object({ items: z.array(RepoListItem), nextCursor: z.string().nullable() });
export type RepoListResponse = z.infer<typeof RepoListResponse>;

export const RepoListQuery = z.object({
  connection: z.string().optional(),
  q: z.string().optional(),
  archived: z.enum(["true", "false"]).optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(200),
});

export const Problem = z.object({
  type: z.string(),
  title: z.string(),
  status: z.number().int(),
  detail: z.string().optional(),
});
export type Problem = z.infer<typeof Problem>;

// ---- Repo detail (GET /api/v1/repos/{id}) ----

export const FactDto = z.object({
  key: z.string(),
  value: z.unknown(),
  source: z.string(),
  observedAt: z.string(),
  confidence: z.string().nullable(),
});
export type FactDto = z.infer<typeof FactDto>;

export const CheckDetailDto = CheckResultDto.extend({
  title: z.string(),
  category: z.string(),
  level: z.number().int().nullable(),
  required: z.boolean(),
  topic: z.string().nullable(),
  evidence: z.unknown(),
});
export type CheckDetailDto = z.infer<typeof CheckDetailDto>;

export const AssessmentPointDto = z.object({
  id: z.string(),
  packId: z.string(),
  packVersion: z.string(),
  level: z.number().int(),
  levelState: LevelState,
  counts: z.record(z.string(), z.number()),
  createdAt: z.string(),
});
export type AssessmentPointDto = z.infer<typeof AssessmentPointDto>;

export const CollectJobDto = z.object({
  id: z.string(),
  repoId: z.string(),
  repoKey: z.string().nullable(),
  connectionId: z.string(),
  startedAt: z.string(),
  finishedAt: z.string(),
  status: z.enum(["collected", "skipped", "deferred", "failed"]),
  reason: z.string(),
  mode: z.enum(["clone", "api", "none"]),
  apiCalls: z.number(),
  apiNotModified: z.number(),
  gitRequests: z.number(),
  bytesFetched: z.number(),
  durationMs: z.number(),
  headSha: z.string().nullable(),
  notBefore: z.string().nullable(),
  error: z.string().nullable(),
});
export type CollectJobDto = z.infer<typeof CollectJobDto>;

/**
 * A team's own view of a repo (ADR-0020 decision 6): the newest assessment of one team pack. It never changes the
 * canonical level, history or suggestions.
 */
export const TeamViewDto = z.object({
  /** The teams that name the pack in `teams[].packs` and own the repo. */
  teamIds: z.array(z.string()),
  assessmentId: z.string(),
  packId: z.string(),
  packVersion: z.string(),
  level: z.number().int(),
  levelState: LevelState,
  createdAt: z.string(),
  checks: z.array(CheckDetailDto),
});
export type TeamViewDto = z.infer<typeof TeamViewDto>;

export const RepoDetail = RepoListItem.extend({
  fork: z.boolean(),
  sizeKb: z.number().nullable(),
  firstSeenAt: z.string(),
  snapshot: z.object({ id: z.string(), commitSha: z.string().nullable(), collectedAt: z.string() }).nullable(),
  checks: z.array(CheckDetailDto),
  facts: z.array(FactDto),
  history: z.array(AssessmentPointDto),
  jobs: z.array(CollectJobDto),
  /** Team packs evaluated for this repo. Older servers leave it out. */
  teamViews: z.array(TeamViewDto).optional(),
});
export type RepoDetail = z.infer<typeof RepoDetail>;

// ---- Rule packs and topics ----

export const TopicSummaryDto = z.object({
  id: z.string(),
  title: z.string(),
  /** The topic's "Why it helps" section: shown inline next to each check. */
  why: z.string(),
  effort: z.string().nullable(),
  riskAdopt: z.string().nullable(),
  riskNotAdopt: z.string().nullable(),
  /** How much of the change an agent can make: draft | draft-with-input | guided | outside-repo. */
  remedy: z.string(),
  /** Footing can draft the change (the topic lists `proposalPaths` and its remedy is draft or draft-with-input). */
  draftable: z.boolean(),
});
export type TopicSummaryDto = z.infer<typeof TopicSummaryDto>;

export const TopicDto = TopicSummaryDto.extend({
  body: z.string(),
  blastRadius: z.string().nullable(),
  links: z.array(z.object({ title: z.string(), url: z.string() })),
});
export type TopicDto = z.infer<typeof TopicDto>;

export const RulePackDto = z.object({
  id: z.string(),
  version: z.string(),
  title: z.string(),
  digest: z.string(),
  owners: z.array(z.string()),
  levels: z.array(z.object({ id: z.number(), name: z.string(), summary: z.string().nullable() })),
  categories: z.array(z.object({ id: z.string(), levelled: z.boolean() })),
  checks: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      action: z.string().nullable(),
      category: z.string(),
      level: z.number().nullable(),
      required: z.boolean(),
      topic: z.string().nullable(),
      severity: z.string(),
      type: z.string(),
    }),
  ),
  topics: z.array(TopicSummaryDto),
});
export type RulePackDto = z.infer<typeof RulePackDto>;

// ---- Rollups (GET /api/v1/rollups/company?connection=&namespace=) ----

export const RollupQuery = z.object({
  connection: z.string().optional(),
  namespace: z.string().optional(),
  team: z.string().optional(),
});

export const RollupDto = z.object({
  scope: z.object({ connection: z.string().nullable(), namespace: z.string().nullable(), team: z.string().nullable() }),
  repos: z.number(),
  assessed: z.number(),
  archived: z.number(),
  levels: z.array(z.object({ level: z.number(), confirmed: z.number(), unconfirmed: z.number() })),
  checks: z.array(z.object({ checkId: z.string(), title: z.string(), counts: z.record(z.string(), z.number()) })),
  signals: z.object({
    noCodeowners: z.number(),
    noDefaultOwner: z.number(),
    noAgentsMd: z.number(),
    quiet: z.number(),
    notAssessed: z.number(),
  }),
  /** Per day: repos at each level (latest assessment on or before that day). */
  trend: z.array(z.object({ date: z.string(), levels: z.record(z.string(), z.number()), assessed: z.number() })),
  /** First day each rule-pack version was used. */
  packMarkers: z.array(z.object({ date: z.string(), packId: z.string(), version: z.string() })),
  /** Configured teams in this scope, in name order: repos and how many are at the team's own target level. */
  teams: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      targetLevel: z.number(),
      repos: z.number(),
      assessed: z.number(),
      atTarget: z.number(),
    }),
  ),
  namespaces: z.array(
    z.object({
      connection: z.string(),
      namespace: z.string(),
      repos: z.number(),
      assessed: z.number(),
      atLevel1: z.number(),
      opportunities: z.number(),
    }),
  ),
});
export type RollupDto = z.infer<typeof RollupDto>;

// ---- Migration (GET /api/v1/migration) ----

export const MigrationDto = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      key: z.string(),
      name: z.string(),
      url: z.string(),
      project: z.string(),
      archived: z.boolean(),
      lastChangedAt: z.string().nullable(),
      owners: z.array(z.string()),
      /** Not tracked yet (Phase 4): every repo is `untracked` until a status is recorded. */
      status: z.enum(["untracked"]),
      level: z.number().nullable(),
    }),
  ),
  projects: z.array(z.object({ project: z.string(), repos: z.number(), archived: z.number(), quiet: z.number() })),
});
export type MigrationDto = z.infer<typeof MigrationDto>;

// ---- Admin ----

export const ConnectionDto = z.object({
  id: z.string(),
  kind: z.string(),
  displayName: z.string(),
  host: z.string(),
  scope: z.string(),
  role: z.string(),
  enabled: z.boolean(),
  /** Where the credential comes from (`env:NAME`), never its value. */
  credentialRef: z.string().nullable(),
  repos: z.number(),
  archived: z.number(),
  lastCollectedAt: z.string().nullable(),
});
export type ConnectionDto = z.infer<typeof ConnectionDto>;

export const JobsQuery = z.object({
  status: z.enum(["collected", "skipped", "deferred", "failed"]).optional(),
  connection: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(200),
});

export const UsageDto = z.object({
  totals: z.object({
    jobs: z.number(),
    apiCalls: z.number(),
    apiNotModified: z.number(),
    gitRequests: z.number(),
    bytesFetched: z.number(),
    durationMs: z.number(),
  }),
  byDay: z.array(
    z.object({
      date: z.string(),
      connection: z.string(),
      jobs: z.number(),
      collected: z.number(),
      skipped: z.number(),
      deferred: z.number(),
      failed: z.number(),
      apiCalls: z.number(),
      gitRequests: z.number(),
      bytesFetched: z.number(),
    }),
  ),
});
export type UsageDto = z.infer<typeof UsageDto>;

// ---- Teams, the signed-in person, pins ----

export const TeamDto = z.object({
  id: z.string(),
  name: z.string(),
  owners: z.array(z.string()),
  repoPatterns: z.array(z.string()),
  targetLevel: z.number().int(),
  contacts: z.array(z.string()),
  repos: z.number(),
});
export type TeamDto = z.infer<typeof TeamDto>;

export const MeResponse = z.object({
  userId: z.string(),
  upn: z.string(),
  displayName: z.string(),
  roles: z.array(z.string()),
  isAdmin: z.boolean(),
  teams: z.array(TeamDto),
  /** Repo ids the person pinned. */
  pins: z.array(z.string()),
  /** Local dev: the mock users the header can switch between; empty in a deployment. */
  devUsers: z.array(
    z.object({ userId: z.string(), displayName: z.string(), roles: z.array(z.string()), teams: z.array(z.string()) }),
  ),
});
export type MeResponse = z.infer<typeof MeResponse>;

// Suggestions (opportunities): GET /api/v1/repos/{id}/suggestions, GET /api/v1/suggestions,
// POST /api/v1/suggestions/{id}:snooze · :wont-adopt · :reopen · :assign · :unassign.

/** What a person may do to a suggestion in its state; the web app shows these buttons only. */
export const SuggestionActionName = z.enum(["snooze", "wont-adopt", "reopen", "assign", "unassign"]);
export type SuggestionActionName = z.infer<typeof SuggestionActionName>;

export const SuggestionDto = z.object({
  id: z.string(),
  repoId: z.string(),
  repoKey: z.string(),
  repoName: z.string(),
  topicId: z.string(),
  checkIds: z.array(z.string()),
  /** A snooze past its date reads `open`. */
  state: SuggestionState,
  stateReason: z.string().nullable(),
  snoozedUntil: z.string().nullable(),
  assigneeId: z.string().nullable(),
  firstSeenAssessmentId: z.string(),
  lastSeenAssessmentId: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  actions: z.array(SuggestionActionName),
});
export type SuggestionDto = z.infer<typeof SuggestionDto>;

/**
 * `state`: comma-separated states, or `all`. Default: everything but `done` and `resolved` (open, set aside, in
 * flight). `topic` and `repo` narrow the list (the per-repo endpoint takes its repo from the path).
 */
export const SuggestionListQuery = z.object({
  state: z
    .string()
    .optional()
    .refine(
      (v) => !v || v === "all" || v.split(",").every((s) => SuggestionState.safeParse(s).success),
      "state is a comma-separated list of suggestion states, or all",
    ),
  topic: z.string().optional(),
  repo: z.string().optional(),
});
export type SuggestionListQuery = z.infer<typeof SuggestionListQuery>;

export const SuggestionListResponse = z.object({ items: z.array(SuggestionDto) });
export type SuggestionListResponse = z.infer<typeof SuggestionListResponse>;

const Reason = z.string().trim().max(REASON_MAX);

/** `until`: a date (`2027-01-15`, start of that day UTC) or a date-time with offset; in the future. */
export const SnoozeBody = z.object({
  until: z.union([z.iso.date(), z.iso.datetime({ offset: true })]),
  reason: Reason.optional(),
});
export const WontAdoptBody = z.object({ reason: Reason.min(1, "say why the team won't adopt it") });
export const ReopenBody = z.object({ reason: Reason.optional() });
/** `userId` defaults to the caller. */
export const AssignBody = z.object({ userId: z.string().min(1).max(200).optional() });
export type SnoozeBody = z.infer<typeof SnoozeBody>;
export type WontAdoptBody = z.infer<typeof WontAdoptBody>;
export type ReopenBody = z.infer<typeof ReopenBody>;
export type AssignBody = z.infer<typeof AssignBody>;

// == The Footing CLI release (docs/specs/api.md#the-cli-release; docs/deploy.md#the-cli-release)
// The release workflow builds one standalone `footing` per target (scripts/build-cli.ts) and uploads them with
// SHA256SUMS and manifest.json to `<container>/<version>/`; `<container>/latest.json` is a copy of the newest manifest.

/** The targets of a release: Bun's `--target`, and the file name in the release folder. */
export const CLI_TARGETS = [
  { target: "windows-x64", bun: "bun-windows-x64", file: "footing-windows-x64.exe", label: "Windows (x64)" },
  { target: "linux-x64", bun: "bun-linux-x64", file: "footing-linux-x64", label: "Linux (x64)" },
  { target: "darwin-arm64", bun: "bun-darwin-arm64", file: "footing-darwin-arm64", label: "macOS (Apple silicon)" },
  { target: "darwin-x64", bun: "bun-darwin-x64", file: "footing-darwin-x64", label: "macOS (Intel)" },
] as const;
export type CliTarget = (typeof CLI_TARGETS)[number]["target"];
const cliTargetIds = CLI_TARGETS.map((t) => t.target) as [CliTarget, ...CliTarget[]];

/** The files of a release folder besides the programs. */
export const CLI_EXTRA_FILES = ["SHA256SUMS", "manifest.json"] as const;
/** Every file name a release folder may hold: nothing else is ever read from the store. */
export const CLI_FILES: readonly string[] = [...CLI_TARGETS.map((t) => t.file), ...CLI_EXTRA_FILES];

/** A release version: semver without "v"; dot-separated pre-release parts, so no part is ever "." or "..". */
export const CLI_VERSION_PATTERN = /^\d{1,9}\.\d{1,9}\.\d{1,9}(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/;

export const CliFile = z.object({
  target: z.enum(cliTargetIds),
  name: z.string(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  size: z.number().int().positive(),
});
export type CliFile = z.infer<typeof CliFile>;

/** `manifest.json` of a release folder, and `latest.json` (the same document for the newest release). */
export const CliManifest = z
  .object({
    schema: z.literal(1),
    version: z.string().regex(CLI_VERSION_PATTERN),
    commit: z
      .string()
      .regex(/^[0-9a-f]{7,40}$/)
      .nullable(),
    builtAt: z.iso.datetime({ offset: true }),
    files: z.array(CliFile).min(1),
  })
  .superRefine((m, ctx) => {
    const seen = new Set<string>();
    for (const [i, f] of m.files.entries()) {
      const want = CLI_TARGETS.find((t) => t.target === f.target)?.file;
      if (f.name !== want) ctx.addIssue({ code: "custom", path: ["files", i, "name"], message: `must be ${want}` });
      if (seen.has(f.target)) ctx.addIssue({ code: "custom", path: ["files", i, "target"], message: "repeated" });
      seen.add(f.target);
    }
  });
export type CliManifest = z.infer<typeof CliManifest>;

/** `GET /api/v1/cli`: `configured` false when this deployment serves no CLI; `latest` null before the first upload. */
export const CliInfoDto = z.object({ configured: z.boolean(), latest: CliManifest.nullable() });
export type CliInfoDto = z.infer<typeof CliInfoDto>;

/** `POST /api/v1/cli/<version>/<file>/ticket`: a download address that needs no sign-in, good until `expiresAt`. */
export const CliTicketDto = z.object({ path: z.string(), expiresAt: z.string() });
export type CliTicketDto = z.infer<typeof CliTicketDto>;

// Proposals (Phase 3): POST /api/v1/repos/{id}/proposals, GET /api/v1/proposals, GET /api/v1/proposals/{id},
// GET /api/v1/proposals/{id}/patch, POST /api/v1/proposals/{id}:apply · :discard.

export const StartProposalBody = z
  .object({
    topicId: z.string().min(1).max(64),
    /** The engineer's notes for the agent (draft-with-input topics need them, e.g. the CODEOWNERS default owner). */
    notes: z.string().trim().max(2000).optional(),
  })
  .strict();
export type StartProposalBody = z.infer<typeof StartProposalBody>;

export const ProposalActionName = z.enum(["apply", "discard"]);
export type ProposalActionName = z.infer<typeof ProposalActionName>;

export const ProposalRunDto = z.object({
  purpose: z.enum(["draft", "apply"]),
  status: z.string(),
  externalRunId: z.string().nullable(),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProposalRunDto = z.infer<typeof ProposalRunDto>;

export const ProposalFileDto = z.object({
  path: z.string(),
  reason: z.string(),
  /** A new file (nothing at the base). */
  created: z.boolean(),
  diff: z.string(),
  added: z.number().int(),
  removed: z.number().int(),
});
export type ProposalFileDto = z.infer<typeof ProposalFileDto>;

export const ProposalDto = z.object({
  id: z.string(),
  repoId: z.string(),
  repoKey: z.string(),
  repoName: z.string(),
  repoUrl: z.string(),
  topicId: z.string(),
  topicTitle: z.string(),
  suggestionId: z.string().nullable(),
  status: ProposalStatus,
  /** Whose work the runs are: `on-behalf-of` (the requester), `service`, or a later mode. */
  owner: z.object({ mode: z.string(), subject: z.string().nullable() }),
  requestedBy: z.string(),
  requestedByName: z.string(),
  notes: z.string().nullable(),
  baseBranch: z.string().nullable(),
  baseRef: z.string(),
  definition: z.string(),
  title: z.string().nullable(),
  explanation: z.string().nullable(),
  /** Why the agent made no change (status `no_change`), else null. */
  noChange: z.enum(["outside-repo", "no-useful-change", "already-met"]).nullable(),
  /** The checks run again with the Draft's files: improved, regressed, unresolved per check. */
  verification: DraftVerification.nullable(),
  /** The agent's open questions while the Draft waits for the engineer; null when it does not wait. */
  waiting: DraftWaiting.nullable(),
  /** The engineer's answers to the agent, oldest first. Older servers leave it out. */
  answers: z.array(z.object({ title: z.string(), values: z.array(z.string()), at: z.string() })).optional(),
  /** The Sand session of the last run, in Sand's web app; null when the agent host gives no link. */
  sessionUrl: z.string().nullable(),
  stillToDo: z.array(z.string()),
  files: z.array(ProposalFileDto),
  leftOut: z.array(z.object({ path: z.string(), reason: z.string() })),
  problems: z.array(z.string()),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
  pr: z
    .object({
      url: z.string(),
      number: z.number().int(),
      branch: z.string(),
      commit: z.string(),
      state: z.enum(["open", "merged", "closed"]),
      checkedAt: z.string().nullable(),
    })
    .nullable(),
  /** The branch an apply pushes. */
  branch: z.string(),
  runs: z.array(ProposalRunDto),
  createdAt: z.string(),
  updatedAt: z.string(),
  expiresAt: z.string(),
  /** What the caller may do now. */
  actions: z.array(ProposalActionName),
});
export type ProposalDto = z.infer<typeof ProposalDto>;

export const ProposalListQuery = z.object({
  repo: z.string().optional(),
  topic: z.string().optional(),
  status: z
    .string()
    .optional()
    .refine(
      (v) => !v || v.split(",").every((s) => ProposalStatus.safeParse(s).success),
      "status is a comma-separated list of proposal statuses",
    ),
  mine: z.enum(["true", "false"]).optional(),
});
export type ProposalListQuery = z.infer<typeof ProposalListQuery>;

export const ProposalListResponse = z.object({ items: z.array(ProposalDto) });
export type ProposalListResponse = z.infer<typeof ProposalListResponse>;

/** What the Draft button may do on a repo (GET /api/v1/repos/{id}/drafts): the web app shows the reason when not. */
export const DraftAvailability = z.object({
  available: z.boolean(),
  /** Why not: `no_agent_host`, `not_opted_in`, `not_contributor`, `limit_reached`. */
  reason: z.string().nullable(),
  detail: z.string().nullable(),
  owner: z.string(),
  remaining: z.number().int(),
});
export type DraftAvailability = z.infer<typeof DraftAvailability>;

// Ownership claims (the `manual` source, docs/specs/ownership.md): GET /api/v1/repos/{id}/ownership,
// POST /api/v1/repos/{id}:claim · :release · :reassign · :claim-and-draft.

export const ClaimDto = z.object({
  id: z.string(),
  owner: ClaimOwnerDto,
  claimedBy: z.string(),
  claimedByName: z.string(),
  claimedAt: z.string(),
  endedAt: z.string().nullable(),
  endedBy: z.string().nullable(),
  endReason: z.enum(["released", "reassigned"]).nullable(),
});
export type ClaimDto = z.infer<typeof ClaimDto>;

export const ClaimActionName = z.enum(["claim", "release", "reassign"]);
export type ClaimActionName = z.infer<typeof ClaimActionName>;

/**
 * Can the caller "Claim and draft CODEOWNERS" here. No team opt-in is needed; the contributor role and the per-repo
 * daily limit are. `mode`: `claim-and-draft` claims first; `draft` when the caller (or their team) holds the claim.
 * Reasons besides DraftAvailability's: `not_collected` (Footing hasn't read the repo's CODEOWNERS), `declared_owner`
 * (CODEOWNERS names a default owner), `claimed` (someone else claimed it).
 */
export const ClaimDraftAvailability = DraftAvailability.extend({ mode: z.enum(["claim-and-draft", "draft"]) });
export type ClaimDraftAvailability = z.infer<typeof ClaimDraftAvailability>;

export const OwnershipDto = z.object({
  repoId: z.string(),
  platform: z.string(),
  /** What decides the owner now: CODEOWNERS (declared), a claim in Footing, a team's repo pattern, or nothing. */
  source: z.enum(["codeowners", "claim", "pattern"]).nullable(),
  /** CODEOWNERS default owners (empty: none). */
  declaredOwners: z.array(z.string()),
  /** Footing has read the repo's CODEOWNERS (a claim needs it). */
  collected: z.boolean(),
  /** The active claim; when `declaredOwners` is not empty, CODEOWNERS wins and the claim is history only. */
  claim: ClaimDto.nullable(),
  /** Every claim, active and ended, newest first. */
  history: z.array(ClaimDto),
  /** What the caller may do now. */
  actions: z.array(ClaimActionName),
  claimAndDraft: ClaimDraftAvailability,
  /** The CODEOWNERS handle the caller used last on this platform, else a suggestion (an e-mail on Azure DevOps). */
  handle: z.string().nullable(),
  /** The caller's teams: what they may claim for, with the team's first CODEOWNERS handle. */
  teams: z.array(z.object({ id: z.string(), name: z.string(), handle: z.string().nullable() })),
  /** All configured teams, only for admins (the reassign form); otherwise empty. */
  adminTeams: z.array(z.object({ id: z.string(), name: z.string() })),
});
export type OwnershipDto = z.infer<typeof OwnershipDto>;

/** `team`: claim for one of the caller's teams; absent: for the caller. */
export const ClaimBody = z.object({ team: z.string().min(1).max(64).optional() }).strict();
export type ClaimBody = z.infer<typeof ClaimBody>;

/** Admins only: give the active claim to a person (user id) or a configured team. */
export const ReassignClaimBody = z
  .object({
    to: z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("person"),
        id: z.string().trim().min(1).max(200),
        name: z.string().trim().min(1).max(200).optional(),
      }),
      z.object({ kind: z.literal("team"), id: z.string().min(1).max(64) }),
    ]),
  })
  .strict();
export type ReassignClaimBody = z.infer<typeof ReassignClaimBody>;

/**
 * Claim (unless the caller already holds the claim), then start the CODEOWNERS Draft. `handle`: the default owner
 * (`@login`, `@org/team` or an e-mail address); Footing remembers it for the caller on this platform when the claim is
 * the caller's own. `notes` default to `* <handle>` and must name the handle.
 */
export const ClaimAndDraftBody = z
  .object({
    team: z.string().min(1).max(64).optional(),
    handle: z.string().trim().min(2).max(200),
    notes: z.string().trim().max(2000).optional(),
  })
  .strict();
export type ClaimAndDraftBody = z.infer<typeof ClaimAndDraftBody>;

export const ClaimAndDraftResponse = z.object({ ownership: OwnershipDto, proposal: ProposalDto });
export type ClaimAndDraftResponse = z.infer<typeof ClaimAndDraftResponse>;

/** `POST /api/v1/proposals/{id}:answer`: the engineer answers the agent's open question. */
export const DraftAnswerBody = z
  .object({
    questionId: z.string().min(1).max(200),
    /** The answer: one of the options, or the engineer's own text when the question allows it. */
    answer: z.string().trim().min(1).max(4000).optional(),
    /** A question with parts: one answer for each part, in order. */
    answers: z.array(z.string().trim().min(1).max(4000)).min(1).max(20).optional(),
  })
  .strict()
  .refine((b) => (b.answer === undefined) !== (b.answers === undefined), { message: "give answer or answers" });
export type DraftAnswerBody = z.infer<typeof DraftAnswerBody>;
