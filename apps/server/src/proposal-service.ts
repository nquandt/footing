import {
  type AgentRun,
  type AgentRunClient,
  AgentRunError,
  type RunQuestion as AgentRunQuestion,
  isTerminal,
} from "@footing/agent-run-contract";
import {
  buildDraftRequest,
  buildPublishRequest,
  commitMessage,
  GENERATED_BY_TRAILER,
  PROPOSE_DEFINITION,
  proposalBranch,
  pullRequestBody,
  readDraftOutput,
  readPublishOutput,
  rulePackTag,
} from "@footing/agent-tasks";
import type { DraftAvailability } from "@footing/api-contract";
import {
  ACTIVE_PROPOSAL_STATUSES,
  type AgentRunRecord,
  type CheckResult,
  DISCARDABLE_STATUSES,
  type DraftQuestionPart,
  type DraftVerification,
  isRunDone,
  newId,
  type Proposal,
  type ProposalStatus,
  type Repository,
  type RunOwner,
  type Snapshot,
  type Suggestion,
  type SuggestionAction,
  transition,
  wake,
} from "@footing/domain";
import type { Principal, PullRequestState, Store, TreeEntry, UnitOfWork } from "@footing/ports";
import { checkNotes, checkProposal, checkPushedTree, modeTree, type RulePack, type Topic } from "@footing/rules";
import { verifyDraft } from "./draft-verify.ts";

// Drafts (Phase 3; docs/specs/agent-tasks.md#propose-footing-proposer, ADR-0018 amendment 2026-12-11). An engineer
// starts a Draft for one open suggestion; Footing submits a draft run of the agent `footing` (persona `author`) owned by
// `settings.owner` (`on-behalf-of` the engineer by default), checks the files it returns against the base itself, and
// keeps the proposal. Apply submits a publish run (same owner) that pushes exactly the approved files on a new branch
// and opens a draft pull request; Footing then compares the pushed tree with the approved files. The server's poller
// calls `tick()`: it submits runs that wait for a slot, polls runs in flight, expires old proposals and reads the state
// of open pull requests. Nothing here sleeps; time comes from `now`.

/** What the service reads of one repository, with Footing's own read access (its connector). */
export interface RepoAccess {
  tree(ref: string): Promise<TreeEntry[]>;
  read(ref: string, path: string): Promise<Uint8Array | null>;
  /** Absent: the connector cannot read pull requests; the suggestion then stays `pr_open` until someone moves it. */
  pullState?(number: number): Promise<PullRequestState | null>;
}

export interface ProposeSettings {
  /** Whose work a Draft is (agent.propose.owner). */
  owner: "on-behalf-of" | "service";
  agent: string;
  persona: string;
  publishPersona: string;
  branchPrefix: string;
  timeoutSeconds: number;
  perRepoDailyLimit: number;
  expireDays: number;
  requireOptIn: boolean;
  /** Runs in flight at once (agent.concurrency.propose). */
  concurrency: number;
  prPollMinutes: number;
  /** Where the agent reads the rule pack (agent.judge.rulePacks). */
  rulePacks?: { repo?: string; tag: string };
}

export const DEFAULT_PROPOSE_SETTINGS: ProposeSettings = {
  owner: "on-behalf-of",
  agent: "footing",
  persona: "author",
  publishPersona: "publish",
  branchPrefix: "agent/footing/",
  timeoutSeconds: 3600,
  perRepoDailyLimit: 10,
  expireDays: 14,
  requireOptIn: true,
  concurrency: 5,
  prPollMinutes: 15,
};

export interface ProposalServiceDeps {
  store: Store;
  /** The Agent Run API host (agent.client); null: drafts are off. */
  client: AgentRunClient | null;
  /** Footing's read access to a repository; null when its connection cannot read content. */
  access: (repo: Repository) => Promise<RepoAccess | null>;
  packs: RulePack[];
  /**
   * Has the repository opted in to drafts for this person: a team with `drafts: true` owns it, or the person (or one
   * of their teams) claimed it.
   */
  optedIn: (repoId: string, principal: Principal) => Promise<boolean>;
  settings?: Partial<ProposeSettings>;
  now: () => Date;
  log?: (message: string, data: Record<string, unknown>) => void;
}

export type Failure = {
  ok: false;
  status: 400 | 403 | 404 | 409 | 429 | 503;
  code: string;
  detail: string;
};
export type Result<T> = { ok: true; value: T } | Failure;

export interface PreparedProposal {
  topic: Topic;
  pack: RulePack;
  notes: string | undefined;
  repo: Repository;
  snapshot: Snapshot;
  suggestion: Suggestion;
  results: CheckResult[];
}

export interface ProposalService {
  settings: ProposeSettings;
  availability(principal: Principal, repoId: string, opts?: { waiveOptIn?: boolean }): Promise<DraftAvailability>;
  prepare(
    principal: Principal,
    repoId: string,
    body: { topicId: string; notes?: string },
    opts?: { waiveOptIn?: boolean },
  ): Promise<Result<PreparedProposal>>;
  start(principal: Principal, repoId: string, body: { topicId: string; notes?: string }): Promise<Result<Proposal>>;
  apply(principal: Principal, id: string): Promise<Result<Proposal>>;
  discard(principal: Principal, id: string): Promise<Result<Proposal>>;
  /** The engineer answers the author agent's open question; the same run goes on (Agent Plane `questions.owner`). */
  answer(
    principal: Principal,
    id: string,
    body: { questionId: string; answer?: string; answers?: string[] },
  ): Promise<Result<Proposal>>;
  tick(): Promise<void>;
  get(id: string): Promise<{ proposal: Proposal; runs: AgentRunRecord[] } | null>;
  patch(proposal: Proposal): string;
  actionsFor(proposal: Proposal, principal: Principal): Array<"apply" | "discard">;
  branchOf(proposal: Pick<Proposal, "topicId" | "id">): string;
  topicTitle(id: string): string;
  commitMessage: typeof commitMessage;
  isActive(status: ProposalStatus): boolean;
}
const fail = (status: Failure["status"], code: string, detail: string): Failure => ({
  ok: false,
  status,
  code,
  detail,
});

/** First poll after a submit, the back-off factor and the cap (docs/specs/agent-tasks.md#orchestration-in-the-server). */
const FIRST_POLL_MS = 2000;
const BACKOFF = 1.5;
const MAX_POLL_MS = 30_000;
/** Give up on a run this long after its deadline: cancel it and mark it `timed_out`. */
const GIVE_UP_AFTER_DEADLINE_MS = 120_000;

export function pollDelayMs(pollCount: number, retryAfterMs?: number): number {
  const backoff = Math.min(MAX_POLL_MS, FIRST_POLL_MS * BACKOFF ** pollCount);
  return Math.max(backoff, Math.min(retryAfterMs ?? 0, MAX_POLL_MS));
}

const startOfUtcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

const friendly: Record<string, string> = {
  unsupported_feature:
    "The agent host can't run a draft as you: a run for a person (platform R-7) needs Agent Plane 0.10.0 or later. Ask your Footing admin, or run it locally (footing propose).",
  grant_required:
    "Give Footing access to your Sand (Sand: Settings → Services, or sand services grant <Footing's app ID>), then start the Draft again.",
  login_required: "Sign in to Sand for GitHub Copilot and GitHub (sand login github-copilot, sand login github).",
  policy_required:
    "The agent's persona has no repository list (repositories in the agent registry): ask your Footing admin.",
  unauthorized: "The agent host refused Footing's call: check Footing's access to Agent Plane.",
  forbidden: "You or Footing may not run this agent: check the agent's invoke list and your grant.",
  timeout: "The run took longer than its limit.",
};
const explain = (code: string, message: string) => friendly[code] ?? message;

export function createProposalService(deps: ProposalServiceDeps): ProposalService {
  const settings: ProposeSettings = { ...DEFAULT_PROPOSE_SETTINGS, ...deps.settings };
  const topics = new Map<string, { topic: Topic; pack: RulePack }>();
  for (const pack of deps.packs) for (const t of Object.values(pack.topics)) topics.set(t.id, { topic: t, pack });
  const log = deps.log ?? (() => {});
  const iso = (d: Date) => d.toISOString();

  function ownerFor(principal: Principal): RunOwner {
    return settings.owner === "on-behalf-of"
      ? { mode: "on-behalf-of", subject: principal.userId }
      : { mode: "service", subject: null };
  }

  function branchOf(p: Pick<Proposal, "topicId" | "id">) {
    return proposalBranch(settings.branchPrefix, p.topicId, p.id);
  }

  async function audit(u: UnitOfWork, actor: string, action: string, p: Proposal, data: Record<string, unknown> = {}) {
    const at = deps.now();
    await u.audit.record({
      id: newId("audit", at.getTime()),
      actor,
      action,
      target: p.id,
      data: { repoId: p.repoId, topicId: p.topicId, status: p.status, ...data },
      at: iso(at),
    });
  }

  /** Moves the proposal's suggestion, when the move is allowed from its state now (else leaves it). */
  async function moveSuggestion(u: UnitOfWork, p: Proposal, action: SuggestionAction) {
    if (!p.suggestionId) return;
    const s = await u.suggestions.get(p.suggestionId);
    if (!s) return;
    const r = transition(wake(s, deps.now()), action, deps.now());
    if (r.ok) await u.suggestions.put(r.suggestion);
  }

  async function remaining(repoId: string): Promise<number> {
    const used = await deps.store.tx((u) => u.proposals.countSince(repoId, iso(startOfUtcDay(deps.now()))));
    return Math.max(0, settings.perRepoDailyLimit - used);
  }

  /**
   * Can this person start a Draft on this repository now, and if not, why. `waiveOptIn`: "Claim and draft CODEOWNERS"
   * needs no team opt-in (the claim is the opt-in); the role and the daily limit still apply.
   */
  async function availability(
    principal: Principal,
    repoId: string,
    opts: { waiveOptIn?: boolean } = {},
  ): Promise<DraftAvailability> {
    const base = { owner: settings.owner, remaining: await remaining(repoId) };
    const no = (reason: string, detail: string) => ({ ...base, available: false, reason, detail });
    if (!deps.client) return no("no_agent_host", "Drafts are off in this deployment: there is no agent host.");
    if (!principal.roles.includes("contributor")) return no("not_contributor", "Drafting needs the contributor role.");
    if (settings.requireOptIn && !opts.waiveOptIn && !(await deps.optedIn(repoId, principal)))
      return no("not_opted_in", "The team that owns this repository hasn't turned on drafts.");
    if (base.remaining === 0)
      return no("limit_reached", `This repository had ${settings.perRepoDailyLimit} drafts today; try tomorrow.`);
    return { ...base, available: true, reason: null, detail: null };
  }

  /**
   * Everything `start` checks before it writes: availability, the practice, the notes, the repository's commit and
   * an open suggestion. "Claim and draft" calls it before it claims, so a claim is made only for a Draft that can start.
   */
  async function prepare(
    principal: Principal,
    repoId: string,
    body: { topicId: string; notes?: string },
    opts: { waiveOptIn?: boolean } = {},
  ): Promise<Result<PreparedProposal>> {
    const can = await availability(principal, repoId, opts);
    if (!can.available) {
      const status = can.reason === "no_agent_host" ? 503 : can.reason === "limit_reached" ? 429 : 403;
      return fail(status, can.reason as string, can.detail as string);
    }
    const found = topics.get(body.topicId);
    if (!found) return fail(404, "unknown_topic", `no practice ${body.topicId} in the loaded rule packs`);
    const { topic, pack } = found;
    // Any finding in the repository can have a Draft (ADR-0022 amendment 2): `proposalPaths`, when the topic has
    // them, only limit the files. A practice whose fix is outside the repository, or that is a guided set of steps,
    // has none: the agent could only say so.
    if (topic.remedy === "outside-repo" || topic.remedy === "guided") {
      return fail(
        400,
        "no_draft",
        topic.remedy === "outside-repo"
          ? `practice ${topic.id} is fixed outside the repository (settings or a platform), so there is no file change to draft: follow its steps instead`
          : `practice ${topic.id} is a guided practice: follow its steps instead`,
      );
    }
    const notes = body.notes?.trim() || undefined;
    // Notes are optional for a Draft: with none, the agent uses what it knows about the repository, and asks the
    // engineer (questions.owner) or says what is missing when only the team knows the answer.
    const notesProblem = checkNotes(topic, notes, { optional: true });
    if (notesProblem) return fail(400, "notes_needed", notesProblem.replaceAll("--notes", "the notes"));

    const now = deps.now();
    return deps.store.tx(async (u) => {
      const repo = await u.repos.get(repoId);
      if (!repo) return fail(404, "not_found", `no repository ${repoId}`);
      const snapshot = await u.snapshots.latestForRepo(repoId);
      if (!snapshot?.commitSha) return fail(409, "no_commit", "Footing has not read this repository's code yet.");
      const suggestion = (await u.suggestions.list({ repoId, topicId: topic.id }))[0];
      const s = suggestion ? wake(suggestion, now) : null;
      if (s?.state !== "open") {
        return fail(
          409,
          "not_open",
          s
            ? `the suggestion for ${topic.title} is ${s.state.replace("_", " ")}`
            : `${topic.title} has no open suggestion here`,
        );
      }
      const assessment = await u.assessments.latestForRepo(repoId);
      const results = assessment ? await u.assessments.results(assessment.id) : [];
      return { ok: true as const, value: { topic, pack, notes, repo, snapshot, suggestion: s, results } };
    });
  }

  async function start(
    principal: Principal,
    repoId: string,
    body: { topicId: string; notes?: string },
  ): Promise<Result<Proposal>> {
    const preparedResult = await prepare(principal, repoId, body);
    if (!preparedResult.ok) return preparedResult;
    const { topic, pack, notes, repo, snapshot, suggestion, results } = preparedResult.value;
    const now = deps.now();

    const id = newId("prop", now.getTime());
    const owner = ownerFor(principal);
    const rulePackId = `${pack.manifest.metadata.id}@${pack.manifest.metadata.version}`;
    const checkIds = new Set(suggestion.checkIds);
    const input = {
      rulePackId,
      ...(settings.rulePacks?.repo
        ? {
            rulePackRepo: settings.rulePacks.repo,
            rulePackRef: rulePackTag(
              { id: pack.manifest.metadata.id, version: pack.manifest.metadata.version },
              settings.rulePacks.tag,
            ),
          }
        : {}),
      topic: topic.id,
      repoUrl: repo.url,
      ...(repo.defaultBranch ? { branch: repo.defaultBranch } : {}),
      ref: snapshot.commitSha as string,
      checks: results
        .filter((r) => checkIds.has(r.checkId))
        .slice(0, 30)
        .map((r) => {
          const evidence = evidenceText(r.evidence);
          return {
            checkId: r.checkId,
            status: r.status,
            message: r.reason.slice(0, 2000),
            ...(evidence ? { evidence } : {}),
          };
        }),
      ...(notes ? { notes } : {}),
      readOnly: true as const,
    };
    let request: unknown;
    try {
      request = buildDraftRequest(input, {
        agent: settings.agent,
        persona: settings.persona,
        owner,
        timeoutSeconds: settings.timeoutSeconds,
        requestedBy: principal.userId,
        proposalId: id,
        repoId,
        topic: topic.id,
        correlationId: id,
        questions: await questionsSupported(),
      });
    } catch (err) {
      return fail(400, "owner_not_supported", err instanceof Error ? err.message : String(err));
    }
    const proposal: Proposal = {
      id,
      repoId,
      topicId: topic.id,
      suggestionId: suggestion.id,
      rulePackId,
      requestedBy: principal.userId,
      requestedByName: principal.displayName,
      owner,
      status: "drafting",
      notes: notes ?? null,
      baseBranch: repo.defaultBranch,
      baseRef: snapshot.commitSha as string,
      definition: PROPOSE_DEFINITION,
      title: null,
      explanation: null,
      stillToDo: [],
      files: [],
      leftOut: [],
      problems: [],
      error: null,
      pr: null,
      createdAt: iso(now),
      updatedAt: iso(now),
      expiresAt: iso(new Date(now.getTime() + settings.expireDays * 86_400_000)),
    };
    const run = newRun(proposal, "draft", settings.persona, request, now);
    const out = await deps.store.tx(async (u) => {
      // Again inside the write: two clicks at once start one draft.
      const current = await u.suggestions.get(suggestion.id);
      const r = current ? transition(wake(current, now), { type: "propose" }, now) : null;
      if (!r?.ok) return fail(409, "not_open", "the suggestion is no longer open");
      if ((await u.proposals.countSince(repoId, iso(startOfUtcDay(now)))) >= settings.perRepoDailyLimit)
        return fail(429, "limit_reached", `This repository had ${settings.perRepoDailyLimit} drafts today.`);
      await u.suggestions.put(r.suggestion);
      await u.proposals.put(proposal);
      await u.agentRuns.put(run);
      await audit(u, principal.userId, "proposal.start", proposal, { owner: owner.mode, notes: Boolean(notes) });
      return { ok: true as const, value: proposal };
    });
    return out;
  }

  function newRun(
    p: Proposal,
    purpose: "draft" | "apply",
    persona: string,
    request: unknown,
    now: Date,
  ): AgentRunRecord {
    return {
      id: newId("run", now.getTime()),
      proposalId: p.id,
      purpose,
      owner: p.owner,
      agent: settings.agent,
      persona,
      definition: PROPOSE_DEFINITION,
      request,
      externalRunId: null,
      status: "pending",
      pollCount: 0,
      nextPollAt: iso(now),
      deadlineAt: null,
      output: null,
      errorCode: null,
      errorMessage: null,
      createdAt: iso(now),
      updatedAt: iso(now),
    };
  }

  async function repoAccess(repoId: string): Promise<RepoAccess | null> {
    const repo = await deps.store.tx((u) => u.repos.get(repoId));
    return repo ? deps.access(repo) : null;
  }

  async function apply(principal: Principal, id: string): Promise<Result<Proposal>> {
    if (!deps.client) return fail(503, "no_agent_host", "Drafts are off in this deployment: there is no agent host.");
    const p = await deps.store.tx((u) => u.proposals.get(id));
    if (!p) return fail(404, "not_found", `no proposal ${id}`);
    if (p.requestedBy !== principal.userId)
      return fail(403, "not_requester", "Only the person who started this draft can open its pull request.");
    if (p.status !== "ready") return fail(409, "not_ready", `the proposal is ${p.status}`);
    const found = topics.get(p.topicId);
    const access = await repoAccess(p.repoId);
    if (!found || !access) return fail(409, "no_access", "Footing can't read this repository's files now.");

    // The approved files must still be what they were at the base on the default branch now.
    const head = p.baseBranch ?? p.baseRef;
    for (const f of p.files) {
      const raw = await access.read(head, f.path);
      const now = raw ? new TextDecoder().decode(raw) : null;
      if (now !== f.before) {
        const stale = touch(p, "stale", {
          error: {
            code: "stale",
            message: `${f.path} changed on ${head} since the draft: draft again.`,
          },
        });
        await deps.store.tx(async (u) => {
          await u.proposals.put(stale);
          await moveSuggestion(u, stale, { type: "discard_proposal" });
          await audit(u, principal.userId, "proposal.stale", stale, { path: f.path });
        });
        return fail(409, "stale", stale.error?.message as string);
      }
    }

    const repo = await deps.store.tx((u) => u.repos.get(p.repoId));
    if (!repo) return fail(404, "not_found", `no repository ${p.repoId}`);
    const body = pullRequestBody({
      topicTitle: found.topic.title,
      topicSummary: null,
      explanation: p.explanation ?? "",
      files: p.files.map((f) => ({ path: f.path, reason: f.reason })),
      stillToDo: p.stillToDo,
      requester: p.requestedByName,
      owner: p.owner,
    });
    const now = deps.now();
    const request = buildPublishRequest(
      {
        repoUrl: repo.url,
        base: p.baseRef,
        branch: branchOf(p),
        title: p.title ?? `Adopt ${found.topic.title}`,
        body,
        trailer: GENERATED_BY_TRAILER,
        files: p.files.map((f) => ({ path: f.path, content: f.after })),
      },
      {
        agent: settings.agent,
        persona: settings.publishPersona,
        owner: p.owner,
        timeoutSeconds: settings.timeoutSeconds,
        requestedBy: p.requestedBy,
        proposalId: p.id,
        repoId: p.repoId,
        topic: p.topicId,
        correlationId: p.id,
      },
    );
    const next = touch(p, "applying", { error: null });
    const run = newRun(next, "apply", settings.publishPersona, request, now);
    await deps.store.tx(async (u) => {
      await u.proposals.put(next);
      await u.agentRuns.put(run);
      await audit(u, principal.userId, "proposal.apply", next, { branch: branchOf(p) });
    });
    return { ok: true, value: next };
  }

  async function discard(principal: Principal, id: string): Promise<Result<Proposal>> {
    const p = await deps.store.tx((u) => u.proposals.get(id));
    if (!p) return fail(404, "not_found", `no proposal ${id}`);
    if (p.requestedBy !== principal.userId && !principal.roles.includes("admin"))
      return fail(403, "not_requester", "Only the person who started this draft can discard it.");
    if (!DISCARDABLE_STATUSES.includes(p.status)) return fail(409, "not_discardable", `the proposal is ${p.status}`);
    const runs = await deps.store.tx((u) => u.agentRuns.ofProposal(id));
    for (const r of runs) {
      if (!isRunDone(r.status) && r.externalRunId && deps.client) {
        await deps.client.cancel(r.externalRunId).catch(() => {});
      }
    }
    const next = touch(p, "discarded");
    await deps.store.tx(async (u) => {
      for (const r of runs) {
        if (!isRunDone(r.status)) await u.agentRuns.put({ ...r, status: "cancelled", updatedAt: iso(deps.now()) });
      }
      await u.proposals.put(next);
      await moveSuggestion(u, next, { type: "discard_proposal" });
      await audit(u, principal.userId, "proposal.discard", next);
    });
    return { ok: true, value: next };
  }

  /** The notes and the engineer's answers to the agent: the input a person gave, for the proposal checks. */
  function personInput(p: Proposal): string {
    const answers = (p.answers ?? []).map((a) => `${a.title}: ${a.values.join(", ")}`);
    return [p.notes ?? "", ...answers].filter(Boolean).join("\n");
  }

  function touch(p: Proposal, status: ProposalStatus, patch: Partial<Proposal> = {}): Proposal {
    const next = { ...p, ...patch, status, updatedAt: iso(deps.now()) };
    // Only a Draft in progress waits for the engineer.
    if (status !== "drafting" && next.waiting) next.waiting = null;
    return next;
  }

  // --------------------------------------------------------------------------- questions of the agent (R: questions.owner)

  /** Does the agent host let a run ask its person? Read from `GET /v1/agents` (feature `questions.owner`), kept 10 minutes. */
  let questionsFeature: { at: number; value: boolean } | null = null;
  async function questionsSupported(): Promise<boolean> {
    if (!deps.client || settings.owner !== "on-behalf-of") return false;
    const now = deps.now().getTime();
    if (questionsFeature && now - questionsFeature.at < 600_000) return questionsFeature.value;
    let value = false;
    try {
      const agent = (await deps.client.agents()).find((a) => a.id === settings.agent);
      value = Boolean(agent?.features?.includes("questions.owner")) && typeof deps.client.answer === "function";
    } catch (err) {
      log("propose: cannot read the agent features", { error: errText(err) });
    }
    questionsFeature = { at: now, value };
    return value;
  }

  /** The open questions of a run as the Draft shows them; null when the run does not wait. */
  function waitingOf(run: AgentRun): Proposal["waiting"] {
    const w = run.questions?.waiting;
    if (!w || w.questions.length === 0) return null;
    return {
      since: w.since,
      questions: w.questions.map((q) => {
        const parts = partsOf(q);
        const one = parts?.length === 1 && parts[0]?.field === undefined ? parts[0] : undefined;
        // One sub-question: show it as the question itself.
        if (one) return { id: q.id, title: clip(q.title, 2000), options: one.options, allowOther: one.allowOther };
        return {
          id: q.id,
          title: clip(q.title, 2000),
          options: q.options.slice(0, 10).map((o) => clip(o, 500)),
          allowOther: q.options.length === 0 || q.allowOther,
          ...(parts ? { parts } : {}),
        };
      }),
    };
  }

  const clip = (s: string, n: number) => s.slice(0, n);
  const rec = (v: unknown): Record<string, unknown> =>
    v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

  /** The parts of a question: its form fields, or its sub-questions; null when it has neither. */
  function partsOf(q: AgentRunQuestion): DraftQuestionPart[] | null {
    const fields = Array.isArray(rec(q.form).fields) ? (rec(q.form).fields as unknown[]) : [];
    if (fields.length > 0) {
      return fields.slice(0, 20).map((f) => {
        const field = rec(f);
        const options = (Array.isArray(field.options) ? field.options : []).map((o) =>
          typeof o === "string" ? o : String(rec(o).value ?? ""),
        );
        const name = String(field.name ?? "");
        return {
          field: clip(name, 200),
          label: clip(String(field.label || name), 2000),
          options: options.slice(0, 10).map((o) => clip(o, 500)),
          allowOther: field.kind === "text" || field.other === true || options.length === 0,
        };
      });
    }
    if (q.questions.length === 0) return null;
    return q.questions.slice(0, 20).map((s) => {
      const sub = rec(s);
      const text = String(sub.text ?? "");
      const options = strs(sub.options);
      return {
        label: clip(typeof sub.header === "string" && sub.header ? `${sub.header}: ${text}` : text, 2000),
        options: options.slice(0, 10).map((o) => clip(o, 500)),
        allowOther: q.allowOther || options.length === 0,
      };
    });
  }

  const sameQuestions = (a: Proposal["waiting"], b: Proposal["waiting"]) =>
    (a?.questions.map((q) => q.id).join() ?? "") === (b?.questions.map((q) => q.id).join() ?? "");

  /** Keep the Draft's open questions in step with the run (a Draft in progress only). */
  async function syncWaiting(r: AgentRunRecord, run: AgentRun) {
    if (r.purpose !== "draft") return;
    const waiting = waitingOf(run);
    await deps.store.tx(async (u) => {
      const p = await u.proposals.get(r.proposalId);
      if (!p || p.status !== "drafting" || sameQuestions(p.waiting ?? null, waiting)) return;
      const next = touch(p, "drafting", { waiting });
      await u.proposals.put(next);
      await audit(u, "footing", waiting ? "proposal.waiting" : "proposal.answered", next, {
        run: run.id,
        questions: waiting?.questions.length ?? 0,
      });
    });
  }

  async function answer(
    principal: Principal,
    id: string,
    body: { questionId: string; answer?: string; answers?: string[] },
  ): Promise<Result<Proposal>> {
    const p = await deps.store.tx((u) => u.proposals.get(id));
    if (!p) return fail(404, "not_found", `no proposal ${id}`);
    if (p.requestedBy !== principal.userId)
      return fail(403, "not_requester", "Only the person who started this draft can answer the agent.");
    const question = p.status === "drafting" ? p.waiting?.questions.find((q) => q.id === body.questionId) : undefined;
    if (!question) return fail(409, "not_open", "The agent is not waiting for this answer any more. Reload the draft.");
    const parts = question.parts;
    const given = parts ? body.answers : body.answer !== undefined ? [body.answer] : undefined;
    if (!given || given.length !== (parts?.length ?? 1))
      return fail(
        400,
        "invalid_answer",
        parts ? `Give ${parts.length} answers, one for each part.` : "Give one answer.",
      );
    for (const [n, part] of (parts ?? [question]).entries()) {
      if (!part.allowOther && !part.options.includes(given[n] as string))
        return fail(400, "invalid_answer", `Choose one of: ${part.options.join(", ")}.`);
    }
    const client = deps.client;
    if (!client?.answer) return fail(503, "agent_unavailable", "The agent host takes no answers.");
    const runs = await deps.store.tx((u) => u.agentRuns.ofProposal(id));
    const r = runs.filter((x) => x.purpose === "draft" && !isRunDone(x.status) && x.externalRunId).at(-1);
    if (!r?.externalRunId) return fail(409, "not_open", "The draft has no run that waits.");
    let run: AgentRun;
    try {
      run = await client.answer(r.externalRunId, body.questionId, {
        clientRequestId: `${p.id}:${body.questionId}`.slice(0, 200),
        ...(parts?.some((x) => x.field !== undefined)
          ? { fields: Object.fromEntries(parts.map((x, n) => [x.field ?? String(n + 1), given[n] as string])) }
          : { values: given.map((v) => [v]) }),
      });
    } catch (err) {
      if (err instanceof AgentRunError && err.code === "not_open")
        return fail(409, "not_open", "The agent is not waiting for this answer any more. Reload the draft.");
      if (err instanceof AgentRunError && err.code === "invalid_answer")
        return fail(400, "invalid_answer", err.message);
      return fail(503, "agent_unavailable", `The agent host did not take the answer: ${errText(err)}`);
    }
    // Keep what the engineer answered: an answer is input from a person, like the notes (a CODEOWNERS owner).
    const answered = {
      questionId: body.questionId,
      title: question.title,
      values: given,
      at: iso(deps.now()),
    };
    await deps.store.tx(async (u) => {
      const now = (await u.proposals.get(id)) ?? p;
      await u.proposals.put({ ...now, answers: [...(now.answers ?? []), answered] });
      await audit(u, principal.userId, "proposal.answer", p, { run: run.id, question: body.questionId });
    });
    await settle(r, run);
    const next = await deps.store.tx((u) => u.proposals.get(id));
    return { ok: true, value: next ?? p };
  }

  // ------------------------------------------------------------------------------------------------ the poller

  let ticking = false;

  /** One pass of the poller. Overlapping calls return at once. */
  async function tick(): Promise<void> {
    if (ticking) return;
    ticking = true;
    try {
      await expire();
      if (deps.client) await runs(deps.client);
      await trackPullRequests();
    } finally {
      ticking = false;
    }
  }

  async function expire() {
    const now = deps.now();
    const old = await deps.store.tx((u) => u.proposals.list({ statuses: ["ready", "invalid", "failed", "stale"] }));
    for (const p of old) {
      if (p.expiresAt > iso(now)) continue;
      const next = touch(p, "expired");
      await deps.store.tx(async (u) => {
        await u.proposals.put(next);
        await moveSuggestion(u, next, { type: "discard_proposal" });
        await audit(u, "footing", "proposal.expire", next);
      });
    }
  }

  async function runs(client: AgentRunClient) {
    const active = await deps.store.tx((u) => u.agentRuns.active());
    let inFlight = active.filter((r) => r.status !== "pending").length;
    const now = deps.now();
    for (const r of active) {
      if (r.nextPollAt > iso(now)) continue;
      if (r.status === "pending") {
        if (inFlight >= settings.concurrency) continue;
        inFlight++;
        await submit(client, r);
      } else {
        await poll(client, r);
      }
    }
  }

  async function submit(client: AgentRunClient, r: AgentRunRecord) {
    const now = deps.now();
    try {
      const answer = await client.submit(r.request as never, { idempotencyKey: r.id });
      await settle(r, answer.run, answer.retryAfterMs);
    } catch (err) {
      const e = err instanceof AgentRunError ? err : null;
      if (e && !e.retryable) {
        await end(r, { status: "failed", errorCode: e.code, errorMessage: e.message });
        return;
      }
      // A network error or a retryable refusal: try again later (same key, same body).
      const pollCount = r.pollCount + 1;
      log("propose submit failed, will retry", { run: r.id, error: err instanceof Error ? err.message : String(err) });
      await deps.store.tx((u) =>
        u.agentRuns.put({
          ...r,
          pollCount,
          nextPollAt: iso(new Date(now.getTime() + pollDelayMs(pollCount))),
          updatedAt: iso(now),
        }),
      );
    }
  }

  async function poll(client: AgentRunClient, r: AgentRunRecord) {
    const now = deps.now();
    // A Draft that waits for its engineer: the host stopped the deadline (it moves on after the answer).
    const waits =
      r.purpose === "draft" && Boolean((await deps.store.tx((u) => u.proposals.get(r.proposalId)))?.waiting);
    if (!waits && r.deadlineAt && now.getTime() > Date.parse(r.deadlineAt) + GIVE_UP_AFTER_DEADLINE_MS) {
      if (r.externalRunId) await client.cancel(r.externalRunId).catch(() => {});
      await end(r, { status: "timed_out", errorCode: "timeout", errorMessage: "the run did not end by its deadline" });
      return;
    }
    try {
      const answer = await client.get(r.externalRunId as string);
      await settle(r, answer.run, answer.retryAfterMs);
    } catch (err) {
      const pollCount = r.pollCount + 1;
      log("propose poll failed", { run: r.id, error: err instanceof Error ? err.message : String(err) });
      await deps.store.tx((u) =>
        u.agentRuns.put({
          ...r,
          pollCount,
          nextPollAt: iso(new Date(now.getTime() + pollDelayMs(pollCount))),
          updatedAt: iso(now),
        }),
      );
    }
  }

  /** Records what the host said about a run; a terminal run ends its proposal step. */
  /** Keep the link to the run's Sand session on the proposal (an https link only), while the proposal is active. */
  async function syncSession(r: AgentRunRecord, run: AgentRun) {
    const url = run.session?.url;
    if (!url || !/^https:\/\/[^\s]+$/.test(url) || url.length > 500) return;
    await deps.store.tx(async (u) => {
      const p = await u.proposals.get(r.proposalId);
      if (!p || (p.status !== "drafting" && p.status !== "applying") || p.sessionUrl === url) return;
      await u.proposals.put({ ...p, sessionUrl: url, updatedAt: iso(deps.now()) });
    });
  }

  async function settle(r: AgentRunRecord, run: AgentRun, retryAfterMs?: number) {
    await syncSession(r, run);
    const now = deps.now();
    const base: AgentRunRecord = {
      ...r,
      externalRunId: run.id,
      status: run.status,
      deadlineAt: run.deadlineAt,
      updatedAt: iso(now),
    };
    if (!isTerminal(run.status)) {
      await syncWaiting(r, run);
      const pollCount = r.pollCount + 1;
      await deps.store.tx((u) =>
        u.agentRuns.put({
          ...base,
          pollCount,
          nextPollAt: iso(new Date(now.getTime() + pollDelayMs(r.pollCount, retryAfterMs))),
        }),
      );
      return;
    }
    if (run.status === "succeeded") {
      await end(base, { status: "succeeded", output: run.result?.output ?? run.outputs });
    } else {
      await end(base, {
        status: run.status,
        errorCode: run.error?.code ?? run.status,
        errorMessage: run.error?.message ?? run.status,
      });
    }
  }

  async function end(r: AgentRunRecord, patch: Partial<AgentRunRecord>) {
    const done: AgentRunRecord = { ...r, ...patch, updatedAt: iso(deps.now()) };
    const p = await deps.store.tx((u) => u.proposals.get(r.proposalId));
    if (!p || (p.status !== "drafting" && p.status !== "applying")) {
      // Discarded or expired meanwhile: keep the run's end, change nothing else.
      await deps.store.tx((u) => u.agentRuns.put(done));
      return;
    }
    const next =
      r.purpose === "draft"
        ? await afterDraft(p, done).catch((err) => failed(p, "check_failed", errText(err)))
        : await afterApply(p, done).catch((err) =>
            touch(p, "mismatch", { error: { code: "check_failed", message: errText(err) } }),
          );
    await deps.store.tx(async (u) => {
      await u.agentRuns.put(done);
      await u.proposals.put(next);
      // A draft that failed or did not pass the checks gives the suggestion back: the engineer may draft again.
      if (next.status === "failed" || next.status === "invalid" || next.status === "no_change")
        await moveSuggestion(u, next, { type: "discard_proposal" });
      if (next.status === "pr_open" || next.status === "mismatch")
        await moveSuggestion(u, next, { type: "open_pr", assigneeId: next.requestedBy });
      await audit(u, "footing", `proposal.${r.purpose}.${done.status}`, next, {
        run: done.externalRunId,
        ...(next.error ? { error: next.error.code } : {}),
      });
    });
  }

  /** A check's evidence for the author: compact JSON, cut at 2000 characters; null when there is none. */
  function evidenceText(evidence: unknown): string | null {
    if (evidence === undefined || evidence === null) return null;
    let text: string;
    try {
      text = typeof evidence === "string" ? evidence : JSON.stringify(evidence);
    } catch {
      return null;
    }
    if (!text || text === "{}" || text === "[]") return null;
    return text.length > 2000 ? `${text.slice(0, 1999)}…` : text;
  }

  const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

  function failed(p: Proposal, code: string, message: string): Proposal {
    return touch(p, "failed", { error: { code, message: explain(code, message) } });
  }

  async function afterDraft(p: Proposal, r: AgentRunRecord): Promise<Proposal> {
    if (r.status !== "succeeded") return failed(p, r.errorCode ?? r.status, r.errorMessage ?? r.status);
    const out = readDraftOutput(r.output);
    if (!out.ok) return touch(p, "invalid", { problems: [out.problem] });
    if (out.value.files.length === 0) {
      // No change, and the agent says why (ADR-0022 amendment 2): not a failure, nothing to apply.
      return touch(p, "no_change", {
        title: out.value.title,
        explanation: out.value.explanation,
        noChange: out.value.noChange ?? "no-useful-change",
        stillToDo: out.value.stillToDo ?? [],
        leftOut: [],
        problems: [],
        files: [],
        error: null,
      });
    }
    if (out.value.noChange) {
      return touch(p, "invalid", {
        problems: [`the agent said "no change" (${out.value.noChange}) but gave ${out.value.files.length} files`],
      });
    }
    const found = topics.get(p.topicId);
    const access = await repoAccess(p.repoId);
    if (!found || !access)
      return failed(p, "no_access", "Footing can't read this repository's files to check the draft.");
    const tree = modeTree(await access.tree(p.baseRef));
    const check = await checkProposal({
      topic: found.topic,
      tree,
      files: out.value.files,
      notes: personInput(p),
      before: (path) => access.read(p.baseRef, path),
    });
    const fields = {
      title: out.value.title,
      explanation: out.value.explanation,
      stillToDo: out.value.stillToDo ?? [],
      leftOut: check.leftOut.map((l) => ({ path: l.path, reason: l.why })),
      problems: check.problems,
      files: check.files,
      error: null,
    };
    if (check.problems.length) return touch(p, "invalid", fields);
    const verification = await verify(p, found.pack, access, check.files);
    return touch(p, "ready", { ...fields, verification });
  }

  /**
   * The checks of the pack before and after the Draft's files (draft-verify.ts). A failure here does not stop the
   * Draft: it says "failed" and why, and the engineer reviews the diff without it.
   */
  async function verify(
    p: Proposal,
    pack: RulePack,
    access: RepoAccess,
    files: Array<{ path: string; after: string }>,
  ): Promise<DraftVerification> {
    try {
      const platformFacts = await deps.store.tx(async (u) => {
        const snapshot = await u.snapshots.latestForRepo(p.repoId);
        const facts = snapshot ? await u.snapshots.facts(snapshot.id) : [];
        return facts.filter((f) => !f.source.startsWith("analyzer:"));
      });
      return await verifyDraft({
        pack,
        topicId: p.topicId,
        base: { tree: () => access.tree(p.baseRef), read: (path) => access.read(p.baseRef, path) },
        files,
        platformFacts,
        now: deps.now(),
      });
    } catch (err) {
      return { checkedAt: iso(deps.now()), result: "failed", checks: [], problems: [errText(err)] };
    }
  }

  async function afterApply(p: Proposal, r: AgentRunRecord): Promise<Proposal> {
    if (r.status !== "succeeded") {
      // Nothing was opened (or we can't tell): the approved change stays ready to try again.
      return touch(p, "ready", {
        error: {
          code: r.errorCode ?? r.status,
          message: explain(r.errorCode ?? r.status, r.errorMessage ?? r.status),
        },
      });
    }
    const out = readPublishOutput(r.output);
    if (!out.ok) return touch(p, "mismatch", { error: { code: "apply_output", message: out.problem } });
    const { branch, commit, pullRequest } = out.value;
    const pr = {
      url: pullRequest.url,
      number: pullRequest.number,
      branch,
      commit,
      state: "open" as const,
      checkedAt: null,
    };
    const problems: string[] = [];
    if (branch !== branchOf(p)) problems.push(`pushed ${branch}, not ${branchOf(p)}`);
    // The pull request must be in this repository (not a fork or a mirror the run was talked into).
    const repo = await deps.store.tx((u) => u.repos.get(p.repoId));
    const home = repo ? `${repo.url.replace(/\/+$/, "").toLowerCase()}/pull/` : null;
    if (!home || !pullRequest.url.toLowerCase().startsWith(home) || !/^\d+$/.test(pullRequest.url.slice(home.length)))
      problems.push(`the pull request ${pullRequest.url} is not in this repository`);
    const access = await repoAccess(p.repoId);
    if (!access) problems.push("Footing can't read the pushed commit to compare it");
    else {
      try {
        const [base, pushed] = await Promise.all([access.tree(p.baseRef), access.tree(commit)]);
        if (pushed.length === 0) problems.push(`commit ${commit.slice(0, 12)} not found`);
        else problems.push(...(await checkPushedTree({ base, pushed, approved: p.files })));
      } catch (err) {
        problems.push(`Footing can't read commit ${commit.slice(0, 12)}: ${errText(err)}`);
      }
    }
    if (problems.length) {
      return touch(p, "mismatch", {
        pr,
        error: {
          code: "mismatch",
          message: `The pushed change is not the approved one: ${problems.join("; ")}. Close the pull request.`,
        },
      });
    }
    return touch(p, "pr_open", { pr, error: null });
  }

  // A failed read of a pull request waits prPollMinutes too (in memory), so a refused read (for example a 403
  // of a GitHub App with no "Pull requests" permission) is not sent again at each tick.
  const pullReadFailedAt = new Map<string, number>();

  async function trackPullRequests() {
    const now = deps.now();
    const open = await deps.store.tx((u) => u.proposals.list({ statuses: ["pr_open", "mismatch"] }));
    for (const p of open) {
      if (!p.pr) continue;
      const pollMs = settings.prPollMinutes * 60_000;
      if (p.pr.checkedAt && Date.parse(p.pr.checkedAt) + pollMs > now.getTime()) continue;
      const failedAt = pullReadFailedAt.get(p.id);
      if (failedAt !== undefined && failedAt + pollMs > now.getTime()) continue;
      const access = await repoAccess(p.repoId);
      if (!access?.pullState) continue;
      let state: PullRequestState | null;
      try {
        state = await access.pullState(p.pr.number);
      } catch (err) {
        pullReadFailedAt.set(p.id, now.getTime());
        log("pull request read failed", { proposal: p.id, error: errText(err) });
        continue;
      }
      pullReadFailedAt.delete(p.id);
      const pr = { ...p.pr, state: state ?? p.pr.state, checkedAt: iso(now) };
      if (state === "merged" || state === "closed") {
        const next = touch(p, state === "merged" ? "merged" : "closed", { pr });
        await deps.store.tx(async (u) => {
          await u.proposals.put(next);
          await moveSuggestion(u, next, { type: state === "merged" ? "pr_merged" : "pr_closed" });
          await audit(u, "footing", `proposal.pr_${state}`, next, { pr: pr.url });
        });
      } else {
        await deps.store.tx((u) => u.proposals.put({ ...p, pr }));
      }
    }
  }

  // ------------------------------------------------------------------------------------------------ reads

  async function get(id: string) {
    return deps.store.tx(async (u) => {
      const p = await u.proposals.get(id);
      return p ? { proposal: p, runs: await u.agentRuns.ofProposal(id) } : null;
    });
  }

  /** The validated change as one unified diff (the local path: `git apply`). */
  function patch(p: Proposal): string {
    return p.files.map((f) => f.diff).join("");
  }

  function actionsFor(p: Proposal, principal: Principal): Array<"apply" | "discard"> {
    const mine = p.requestedBy === principal.userId;
    const out: Array<"apply" | "discard"> = [];
    if (mine && p.status === "ready" && deps.client) out.push("apply");
    if ((mine || principal.roles.includes("admin")) && DISCARDABLE_STATUSES.includes(p.status)) out.push("discard");
    return out;
  }

  return {
    settings,
    availability,
    prepare,
    start,
    apply,
    discard,
    answer,
    tick,
    get,
    patch,
    actionsFor,
    branchOf,
    topicTitle: (id: string) => topics.get(id)?.topic.title ?? id,
    commitMessage,
    isActive: (s: ProposalStatus) => ACTIVE_PROPOSAL_STATUSES.includes(s),
  };
}
