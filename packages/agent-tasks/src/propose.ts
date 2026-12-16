import { type AgentRunRequest, type Identity, OWNER_MODES } from "@footing/agent-run-contract";
import type { RunOwner } from "@footing/domain";
import { z } from "zod";

// The propose task `footing-proposer` (docs/specs/agent-tasks.md#propose-footing-proposer): two runs of the agent
// `footing`, both owned by the proposal's owner (ADR-0018 amendment 2026-12-11).
// - Draft, persona `author` (Git read): drafts the change for one topic and returns each file's full text in its
//   output (`files[].content`; `readOnly: true` tells it so). Footing checks the files itself (`checkProposal`).
// - Apply, persona `publish` (push to the agent's branch prefix, draft pull requests only): writes exactly the
//   approved files on a new branch from the base commit, commits with the `Generated-by` trailer, pushes and opens a
//   draft pull request. Footing then reads the pushed tree and compares it with the approved files.
// This module builds the requests and reads the outputs; the persona files are in docs/agents/footing/.

export const PROPOSE_TASK = "footing-proposer";
/** The version of the task (prompt contract of both personas); in `definition` and the commit trailer. */
export const PROPOSE_TASK_VERSION = "1.1.0";
export const PROPOSE_DEFINITION = `${PROPOSE_TASK}@${PROPOSE_TASK_VERSION}`;
export const GENERATED_BY_TRAILER = `Generated-by: ${PROPOSE_DEFINITION}`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The run's `identity` from the proposal's owner. A mode this contract does not know (a team agent, later) is an
 * error here, not a silent `service`.
 */
export function ownerIdentity(owner: RunOwner): Identity {
  if (owner.mode === "service") return { mode: "service" };
  if (owner.mode === "on-behalf-of") {
    if (!owner.subject) throw new Error("an on-behalf-of run needs the person's id (subject)");
    return { mode: "on-behalf-of", subject: owner.subject };
  }
  throw new Error(`run owner "${owner.mode}" is not supported (supported: ${OWNER_MODES.join(", ")})`);
}

/** The author persona's typed input (docs/agents/footing/author/input.schema.json). */
export interface DraftRunInput {
  rulePackId: string;
  rulePackRepo?: string;
  rulePackRef?: string;
  topic: string;
  repoUrl: string;
  branch?: string;
  ref: string;
  /** The finding: each check of the topic at `ref`, with its reason and its evidence (JSON text, cut). */
  checks?: Array<{ checkId: string; status: string; message?: string; evidence?: string }>;
  suggestions?: string[];
  notes?: string;
  /** Always true from the server: the agent returns each file's text in `files[].content`. */
  readOnly: true;
}

/** The publish persona's typed input (docs/agents/footing/publish/input.schema.json). */
export interface PublishRunInput {
  repoUrl: string;
  /** The commit the branch starts from: the draft's base. */
  base: string;
  branch: string;
  title: string;
  body: string;
  trailer: string;
  files: Array<{ path: string; content: string }>;
}

export interface ProposeRunOptions {
  agent: string;
  persona: string;
  owner: RunOwner;
  timeoutSeconds?: number;
  /** Footing's user id of the requester: sent as `requestedBy` when it is an Entra object id. */
  requestedBy?: string;
  proposalId: string;
  repoId: string;
  topic: string;
  correlationId?: string;
  /** Let the agent ask the run's person and wait (Agent Plane `questions.owner`). Draft runs only. */
  questions?: boolean;
}

function request(purpose: "draft" | "apply", input: unknown, o: ProposeRunOptions): AgentRunRequest {
  const req: AgentRunRequest = {
    agent: o.agent,
    persona: o.persona,
    identity: ownerIdentity(o.owner),
    input,
    metadata: {
      purpose: `propose-${purpose}`,
      definition: PROPOSE_DEFINITION,
      "proposal-id": o.proposalId,
      "repo-id": o.repoId,
      topic: o.topic,
    },
  };
  if (o.requestedBy && UUID.test(o.requestedBy)) req.requestedBy = `user:${o.requestedBy.toLowerCase()}`;
  if (o.correlationId) req.correlationId = o.correlationId;
  if (o.timeoutSeconds) req.limits = { timeoutSeconds: o.timeoutSeconds };
  if (o.questions && (req.identity?.mode === "on-behalf-of" || req.requestedBy)) req.questions = { route: "owner" };
  return req;
}

export const buildDraftRequest = (input: DraftRunInput, o: ProposeRunOptions): AgentRunRequest =>
  request("draft", input, o);
export const buildPublishRequest = (input: PublishRunInput, o: ProposeRunOptions): AgentRunRequest =>
  request("apply", input, o);

/** `<prefix><topic>/<short id>`: the branch an apply pushes. */
export function proposalBranch(prefix: string, topic: string, proposalId: string): string {
  const short = proposalId
    .replace(/^[a-z]+_/, "")
    .slice(-8)
    .toLowerCase();
  return `${prefix}${topic}/${short}`;
}

/** The author's output as Footing reads it again (R-6). */
export const DraftOutput = z.object({
  title: z.string().min(1).max(120),
  explanation: z.string().min(1).max(4000),
  files: z
    .array(z.object({ path: z.string().min(1).max(300), reason: z.string().max(1000), content: z.string().optional() }))
    .max(50),
  stillToDo: z.array(z.string().max(500)).max(10).optional(),
  /**
   * Set, with `files: []`, when the agent makes no change: the fix is outside the repository, no useful change is
   * possible, or the repository already meets the practice. The explanation says why.
   */
  noChange: z.enum(["outside-repo", "no-useful-change", "already-met"]).optional(),
});
export type DraftOutput = z.infer<typeof DraftOutput>;

export const PublishOutput = z.object({
  branch: z.string().min(1).max(250),
  commit: z.string().regex(/^[0-9a-f]{40}$/, "a full commit id"),
  pullRequest: z.object({ url: z.url({ protocol: /^https$/ }), number: z.int().min(1) }),
});
export type PublishOutput = z.infer<typeof PublishOutput>;

export type Read<T> = { ok: true; value: T } | { ok: false; problem: string };

function read<T>(schema: z.ZodType<T>, outputs: unknown, what: string): Read<T> {
  const r = schema.safeParse(outputs);
  if (r.success) return { ok: true, value: r.data };
  const first = r.error.issues[0];
  return {
    ok: false,
    problem: `the ${what} output is not valid: ${first ? `${first.path.join(".") || "output"}: ${first.message}` : "?"}`,
  };
}

export const readDraftOutput = (outputs: unknown): Read<DraftOutput> => read(DraftOutput, outputs, "draft");
export const readPublishOutput = (outputs: unknown): Read<PublishOutput> => read(PublishOutput, outputs, "apply");

/** The draft pull request's description (docs/specs/improve-flow.md#pr-template). */
export function pullRequestBody(p: {
  topicTitle: string;
  topicSummary?: string | null;
  explanation: string;
  files: Array<{ path: string; reason: string }>;
  stillToDo: string[];
  requester: string;
  owner: RunOwner;
  footingUrl?: string | null;
}): string {
  const lines = [`## ${p.topicTitle}`, "", p.explanation.trim(), ""];
  if (p.topicSummary) lines.push(`**Why:** ${p.topicSummary.trim()}`, "");
  lines.push("### Files", ...p.files.map((f) => `- \`${f.path}\`: ${f.reason}`), "");
  if (p.stillToDo.length) lines.push("### Still to do", ...p.stillToDo.map((t) => `- [ ] ${t}`), "");
  const by =
    p.owner.mode === "on-behalf-of"
      ? `Drafted by ${p.requester} with Footing (\`${PROPOSE_DEFINITION}\`, run as ${p.requester})`
      : `Drafted with Footing (\`${PROPOSE_DEFINITION}\`, run as the agent, owner \`${p.owner.mode}\`) for ${p.requester}`;
  lines.push(
    "---",
    `${by}. A draft pull request: review it before marking it ready.${p.footingUrl ? ` ${p.footingUrl}` : ""}`,
  );
  return `${lines.join("\n")}\n`;
}

/** The commit message: the title, then the trailer. */
export const commitMessage = (title: string): string => `${title}\n\n${GENERATED_BY_TRAILER}\n`;

/** The publish persona's input schema (docs/agents/footing/publish/input.schema.json; a test keeps them equal). */
export const PUBLISH_INPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["repoUrl", "base", "branch", "title", "body", "trailer", "files"],
  properties: {
    repoUrl: { type: "string", minLength: 8, maxLength: 300, description: "The repository (https)." },
    base: {
      type: "string",
      minLength: 40,
      maxLength: 40,
      description: "The commit the new branch starts from: the commit the approved change was drafted on.",
    },
    branch: {
      type: "string",
      minLength: 3,
      maxLength: 250,
      description: "The new branch to push (under the agent's branch prefix).",
    },
    title: { type: "string", minLength: 5, maxLength: 120, description: "The commit and pull request title." },
    body: { type: "string", minLength: 1, maxLength: 20000, description: "The pull request description (Markdown)." },
    trailer: {
      type: "string",
      minLength: 1,
      maxLength: 200,
      description: "The trailer line to end the commit message with, as given.",
    },
    files: {
      type: "array",
      minItems: 1,
      maxItems: 20,
      description: "The approved files: write each one's content exactly, and change nothing else.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "content"],
        properties: {
          path: { type: "string", minLength: 1, maxLength: 300, description: "Repo-relative path." },
          content: { type: "string", maxLength: 65536, description: "The file's complete text." },
        },
      },
    },
  },
} as const;

/** The publish persona's output schema (docs/agents/footing/publish/output.schema.json). */
export const PUBLISH_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["branch", "commit", "pullRequest"],
  properties: {
    branch: { type: "string", minLength: 1, maxLength: 250, description: "The branch you pushed." },
    commit: { type: "string", minLength: 40, maxLength: 40, description: "The full id of the commit you pushed." },
    pullRequest: {
      type: "object",
      additionalProperties: false,
      required: ["url", "number"],
      properties: {
        url: { type: "string", minLength: 8, maxLength: 500, description: "The draft pull request's web URL." },
        number: { type: "integer", minimum: 1, description: "The pull request's number." },
      },
    },
  },
} as const;
