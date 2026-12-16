import { createHash } from "node:crypto";
import {
  type AgentRun,
  type AgentRunClient,
  AgentRunError,
  type AgentSummary,
  type Clock,
  checkIdempotencyKey,
  checkInputSchema,
  checkOutputSchema,
  FEATURES,
  type Feature,
  type JsonSchema,
  type ParsedAgentRunRequest,
  parseRunRequest,
  type RunAnswer,
  type RunAnswerBody,
  type RunErrorCode,
  type RunPersona,
  type RunQuestion,
  type RunStatus,
  type Usage,
  validateJson,
} from "@footing/agent-run-contract";

// An in-memory host of the Agent Run API for tests: Agent Plane's typed runs (run personas with input and output
// schemas, `set_<field>` outputs, partial outputs, resumes). Time comes from the injected clock: a run is queued
// until `queuedMs` has passed, running until `runMs` more has passed, then terminal. Outputs are set at the times the
// script says. Nothing sleeps.

/** A run persona of a fake agent. */
export interface FakePersona {
  id: string;
  description?: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  limits?: { timeoutSeconds?: number; maxTurns?: number; hints?: number };
  /** `<provider>/<name>`. */
  model?: string;
  models?: string[];
}

export interface FakeAgent {
  id: string;
  displayName?: string;
  description?: string;
  /** Run personas; the first is the default. */
  personas: FakePersona[];
  /** Ids of conversation personas (listed, not runnable). */
  conversationPersonas?: string[];
}

/** One `set_<field>` of the agent, at `atMs` after the run started. A value that fails the field's schema is invalid. */
export interface FakeSet {
  atMs: number;
  field: string;
  value: unknown;
}

/**
 * What a scripted run does. `outputs` are set just before the run ends; `sets` at their times. With no `error`, the
 * run succeeds when every required output is set and valid, else fails `no_output` (or `output_invalid` when a field
 * is invalid). With `error`, it fails with it and keeps the outputs set so far (partial outputs).
 */
export interface FakeOutcome {
  queuedMs?: number;
  runMs?: number;
  outputs?: Record<string, unknown>;
  sets?: FakeSet[];
  text?: string;
  usage?: Usage;
  error?: {
    code: Exclude<RunErrorCode, "timeout" | "cancelled">;
    message: string;
  };
  /** A lost session: `resuming` from `atMs` (after the start) for `forMs`, then running again. */
  resume?: { atMs: number; forMs: number };
  /**
   * A run with `questions.route: owner`: the agent asks at `atMs` (before the end) and the run waits for the answer.
   * The time waited moves the end and the deadline on (Agent Plane stops the deadline while a run waits).
   */
  ask?: { atMs: number; questions: Array<Pick<RunQuestion, "id" | "title"> & Partial<RunQuestion>> };
}

export type FakeScript = (req: ParsedAgentRunRequest, persona: FakePersona) => FakeOutcome;

export interface FakeAgentRunOptions {
  clock: Clock;
  agents?: FakeAgent[];
  script?: FakeScript;
  /** Features this fake host lists (default: all of Agent Plane's). */
  features?: Feature[];
  /** Hosts a caller may name in `callback.url` (Agent Plane registers them per caller). Default: none. */
  callbackHosts?: string[];
  /** `Retry-After` while a run is not terminal (default 2000 ms). */
  retryAfterMs?: number;
  /** Days a run is kept after it ends (`expiresAt`; default 7). */
  retentionDays?: number;
  /** Sand's web app: a started run gets `session` `{ id: "sess_<run id>", url: "<sandWebUrl>/s/<id>" }`. Absent: no session. */
  sandWebUrl?: string;
}

/** Agent Plane's features today: every feature but `identity.on-behalf-of` (R-7). A test of a person's run lists it. */
export const DEFAULT_FAKE_FEATURES: Feature[] = FEATURES.filter((f) => f !== "identity.on-behalf-of");

interface StoredRun {
  id: string;
  req: ParsedAgentRunRequest;
  persona: FakePersona;
  outcome: FakeOutcome;
  timeoutSeconds: number;
  maxTurns: number | undefined;
  model: string | undefined;
  createdAt: number;
  startAt: number;
  finishAt: number;
  cancelledAt: number | null;
  /** When the person answered the agent's question (`outcome.ask`); null before. */
  answeredAt: number | null;
}

export interface FakeAgentRunClient extends AgentRunClient {
  /** Requests as submitted (after parsing), in order. */
  readonly submitted: ParsedAgentRunRequest[];
  /** Every call, as `method runId?`, for assertions. */
  readonly calls: string[];
  /** The answers taken, in order. */
  readonly answered: { runId: string; questionId: string; body: RunAnswerBody }[];
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

const digestOf = (v: unknown) => createHash("sha256").update(canonical(v)).digest("hex");

/** The default agent: `footing` with a `reader` whose output is `{ answer }`. Tests usually pass their own. */
const DEFAULT_AGENTS: FakeAgent[] = [
  {
    id: "footing",
    description: "Footing's agent",
    personas: [
      {
        id: "reader",
        inputSchema: { type: "object", additionalProperties: true, properties: {} },
        outputSchema: {
          type: "object",
          additionalProperties: false,
          required: ["answer"],
          properties: { answer: { type: "string" } },
        },
      },
    ],
  },
];

export function fakeAgentRunClient(opts: FakeAgentRunOptions): FakeAgentRunClient {
  const agents = opts.agents ?? DEFAULT_AGENTS;
  for (const a of agents) {
    for (const p of a.personas) {
      const problems = [...checkInputSchema(p.inputSchema), ...checkOutputSchema(p.outputSchema)];
      if (problems.length) throw new Error(`fake persona ${a.id}/${p.id}: ${problems.join("; ")}`);
    }
  }
  const features = opts.features ?? DEFAULT_FAKE_FEATURES;
  const script: FakeScript = opts.script ?? (() => ({ text: "done" }));
  const retryAfterMs = opts.retryAfterMs ?? 2000;
  const retentionMs = (opts.retentionDays ?? 7) * 86_400_000;
  const callbackHosts = new Set(opts.callbackHosts ?? []);
  const runs = new Map<string, StoredRun>();
  const keys = new Map<string, { digest: string; runId: string }>();
  const submitted: ParsedAgentRunRequest[] = [];
  const calls: string[] = [];
  const answered: { runId: string; questionId: string; body: RunAnswerBody }[] = [];
  let seq = 0;

  const now = () => opts.clock.now().getTime();
  const iso = (ms: number) => new Date(ms).toISOString();
  const personaLimits = (p: FakePersona) => ({
    timeoutSeconds: p.limits?.timeoutSeconds ?? 600,
    ...(p.limits?.maxTurns !== undefined ? { maxTurns: p.limits.maxTurns } : {}),
    hints: p.limits?.hints ?? 3,
  });

  function summary(a: FakeAgent): AgentSummary {
    const first = a.personas[0];
    return {
      id: a.id,
      ...(a.displayName ? { displayName: a.displayName } : {}),
      ...(a.description ? { description: a.description } : {}),
      personas: [
        ...a.personas.map((p, i) => ({
          id: p.id,
          kind: "run" as const,
          ...(p.description ? { description: p.description } : {}),
          ...(i === 0 ? { default: true } : {}),
        })),
        ...(a.conversationPersonas ?? []).map((id) => ({ id, kind: "conversation" as const })),
      ],
      ...(first ? { features: [...features], limits: personaLimits(first) } : {}),
    };
  }

  /** The ask of a run that may ask (`outcome.ask` and the route `owner`), else null. */
  const askOf = (r: StoredRun) => (r.outcome.ask && r.req.questions?.route === "owner" ? r.outcome.ask : null);

  /** The time the run waited for its person by `t` (it grows while the question is open). */
  function heldMs(r: StoredRun, t: number): number {
    const ask = askOf(r);
    if (!ask) return 0;
    const at = r.startAt + ask.atMs;
    return t < at ? 0 : (r.answeredAt ?? t) - at;
  }

  /** True while the agent's question is open at `t`. */
  function waitingAt(r: StoredRun, t: number): boolean {
    const ask = askOf(r);
    return !!ask && r.cancelledAt === null && r.answeredAt === null && t >= r.startAt + ask.atMs;
  }

  /** The sets that happened by `t`: scripted `sets`, then `outputs` just before the end. A wait moves the later ones. */
  function setsBy(r: StoredRun, t: number): FakeSet[] {
    const held = heldMs(r, t);
    const askAt = askOf(r)?.atMs ?? Number.POSITIVE_INFINITY;
    const end = r.finishAt - r.startAt + held;
    const all = [
      ...(r.outcome.sets ?? []).map((s) => (s.atMs >= askAt ? { ...s, atMs: s.atMs + held } : s)),
      ...Object.entries(r.outcome.outputs ?? {}).map(([field, value]) => ({ atMs: end, field, value })),
    ].sort((a, b) => a.atMs - b.atMs);
    return all.filter((s) => r.startAt + s.atMs <= t);
  }

  /** outputs / missing / invalid after the sets until `t` (Agent Plane's `outputState`). */
  function outputState(r: StoredRun, t: number) {
    const schema = r.persona.outputSchema;
    const props = (schema.properties ?? {}) as Record<string, JsonSchema>;
    const outputs: Record<string, unknown> = {};
    const invalid: Record<string, string[]> = {};
    for (const s of setsBy(r, t)) {
      const sub = props[s.field];
      const problems = sub ? validateJson(sub, s.value, `/${s.field}`) : [`/${s.field}: not a field of the output`];
      if (problems.length) invalid[s.field] = problems;
      else {
        outputs[s.field] = s.value;
        delete invalid[s.field];
      }
    }
    const missing = ((schema.required ?? []) as string[]).filter((f) => !(f in outputs));
    return { outputs, missing, invalid };
  }

  function terminalOf(r: StoredRun): { status: RunStatus; at: number } | null {
    const t = now();
    const held = heldMs(r, t);
    const deadline = r.createdAt + r.timeoutSeconds * 1000 + held;
    const finishAt = r.finishAt + held;
    if (r.cancelledAt !== null) return { status: "cancelled", at: r.cancelledAt };
    if (waitingAt(r, t)) return null;
    if (finishAt > deadline && t >= deadline) return { status: "timed_out", at: deadline };
    if (finishAt > deadline || t < finishAt) return null;
    const state = outputState(r, finishAt);
    const ok = !r.outcome.error && state.missing.length === 0 && Object.keys(state.invalid).length === 0;
    return { status: ok ? "succeeded" : "failed", at: finishAt };
  }

  function failure(r: StoredRun): { code: string; message: string } {
    if (r.outcome.error) return r.outcome.error;
    const state = outputState(r, r.finishAt + heldMs(r, now()));
    if (Object.keys(state.invalid).length > 0) {
      return { code: "output_invalid", message: `invalid outputs: ${Object.keys(state.invalid).join(", ")}` };
    }
    return { code: "no_output", message: `required outputs not set: ${state.missing.join(", ")}` };
  }

  function view(r: StoredRun): AgentRun {
    const t = now();
    const term = terminalOf(r);
    const at = term ? term.at : t;
    const res = r.outcome.resume;
    const resuming = !term && res !== undefined && t >= r.startAt + res.atMs && t < r.startAt + res.atMs + res.forMs;
    const status: RunStatus = term ? term.status : t < r.startAt ? "queued" : resuming ? "resuming" : "running";
    const started = r.cancelledAt !== null ? r.cancelledAt >= r.startAt : at >= r.startAt;
    const state = outputState(r, at);
    // updatedAt: the last change by `at` (created, started, each set, a resume's start and end, the end).
    const events = [r.createdAt];
    if (started) events.push(r.startAt);
    for (const s of setsBy(r, at)) events.push(r.startAt + s.atMs);
    if (res) for (const e of [r.startAt + res.atMs, r.startAt + res.atMs + res.forMs]) if (e <= at) events.push(e);
    if (term) events.push(term.at);
    const resumed = res !== undefined && at >= r.startAt + res.atMs + res.forMs ? 1 : 0;
    const run: AgentRun = {
      id: r.id,
      agent: r.req.agent,
      persona: r.persona.id,
      status,
      ...(r.req.requestedBy ? { requestedBy: r.req.requestedBy.toLowerCase() } : {}),
      ...(r.req.correlationId ? { correlationId: r.req.correlationId } : {}),
      identity: r.req.identity ?? { mode: "service" },
      metadata: r.req.metadata ?? {},
      input: r.req.input,
      ...(r.model ? { model: r.model } : {}),
      limits: { timeoutSeconds: r.timeoutSeconds, ...(r.maxTurns !== undefined ? { maxTurns: r.maxTurns } : {}) },
      createdAt: iso(r.createdAt),
      startedAt: started ? iso(r.startAt) : null,
      finishedAt: term ? iso(term.at) : null,
      // Agent Plane moves the deadline on by the time waited when the answer comes.
      deadlineAt: iso(r.createdAt + r.timeoutSeconds * 1000 + (r.answeredAt !== null ? heldMs(r, at) : 0)),
      updatedAt: iso(Math.max(...events)),
      expiresAt: term ? iso(term.at + retentionMs) : null,
      ...(r.req.callback ? { callback: { url: r.req.callback.url } } : {}),
      resumes: resumed,
      ...(opts.sandWebUrl && started
        ? { session: { id: `sess_${r.id}`, url: `${opts.sandWebUrl}/s/sess_${r.id}` } }
        : {}),
      ...(r.req.questions?.route === "owner"
        ? { questions: { route: "owner", waiting: !term && waitingAt(r, t) ? waitingOf(r) : null } }
        : {}),
      outputs: state.outputs,
      missing: state.missing,
      invalid: Object.entries(state.invalid).map(([field, problems]) => ({ field, problems })),
      result: null,
      error: null,
    };
    if (status === "succeeded") {
      run.result = { output: state.outputs, artifacts: [] };
      if (r.outcome.text !== undefined) run.result.text = r.outcome.text;
      if (r.outcome.usage) run.result.usage = r.outcome.usage;
    } else if (status === "failed") {
      run.error = { ...failure(r), retryable: true };
    } else if (status === "cancelled") {
      run.error = { code: "cancelled", message: "cancelled by the caller", retryable: false };
    } else if (status === "timed_out") {
      run.error = { code: "timeout", message: "limits.timeoutSeconds reached", retryable: true };
    }
    return run;
  }

  function waitingOf(r: StoredRun): { since: string; questions: RunQuestion[] } {
    const ask = askOf(r) as NonNullable<FakeOutcome["ask"]>;
    return {
      since: iso(r.startAt + ask.atMs),
      questions: ask.questions.map((q) => ({
        kind: "question",
        options: [],
        allowOther: true,
        questions: [],
        ...q,
      })),
    };
  }

  function answer(r: StoredRun): RunAnswer {
    const run = view(r);
    return ["queued", "running", "resuming"].includes(run.status) ? { run, retryAfterMs } : { run };
  }

  function find(runId: string): StoredRun {
    const r = runs.get(runId);
    if (!r) throw new AgentRunError("not_found", `there is no run "${runId}"`);
    return r;
  }

  function callbackProblem(raw: string): string | null {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return "callback.url is not a URL";
    }
    if (url.protocol !== "https:") return "callback.url must be https";
    if (url.port && url.port !== "443") return "callback.url must use the port 443";
    if (!callbackHosts.has(url.hostname)) return `the host ${url.hostname} is not registered for this caller`;
    return null;
  }

  return {
    submitted,
    calls,
    answered,
    async agents() {
      calls.push("agents");
      return agents.map(summary);
    },
    async persona(agentId, personaId) {
      calls.push(`persona ${agentId} ${personaId}`);
      const agent = agents.find((a) => a.id === agentId);
      const index = agent?.personas.findIndex((p) => p.id === personaId) ?? -1;
      const p = agent?.personas[index];
      if (!agent || !p) throw new AgentRunError("not_found", `no run persona ${agentId}/${personaId}`);
      const detail: RunPersona = {
        agent: agent.id,
        id: p.id,
        kind: "run",
        ...(p.description ? { description: p.description } : {}),
        default: index === 0,
        inputSchema: p.inputSchema,
        outputSchema: p.outputSchema,
        limits: personaLimits(p),
        model: p.model ?? null,
        models: p.models ?? [],
      };
      return detail;
    },
    async submit(body, { idempotencyKey }) {
      calls.push("submit");
      checkIdempotencyKey(idempotencyKey);
      const req = parseRunRequest(body);
      if (req.identity?.mode === "on-behalf-of" && !features.includes("identity.on-behalf-of")) {
        throw new AgentRunError(
          "unsupported_feature",
          `identity.mode "on-behalf-of": this host runs an agent's work only`,
        );
      }
      const agent = agents.find((a) => a.id === req.agent);
      if (!agent || agent.personas.length === 0)
        throw new AgentRunError("unknown_agent", `there is no agent "${req.agent}"`);
      const persona = req.persona ? agent.personas.find((p) => p.id === req.persona) : agent.personas[0];
      if (!persona)
        throw new AgentRunError("invalid_request", `the agent "${agent.id}" has no run persona "${req.persona}"`);
      if (req.input === undefined)
        throw new AgentRunError("invalid_input", "the request has no input", 400, ["(input): required"]);
      const problems = validateJson(persona.inputSchema, req.input);
      if (problems.length) {
        throw new AgentRunError(
          "invalid_input",
          "the input does not match the input schema of the persona",
          400,
          problems,
        );
      }
      let model = persona.model;
      if (req.model) {
        const asked = `${req.model.provider}${req.model.name ? `/${req.model.name}` : ""}`;
        const allowed = [persona.model, ...(persona.models ?? [])].filter((m): m is string => Boolean(m));
        model = allowed.find((m) => m === asked || (!req.model?.name && m.startsWith(`${req.model?.provider}/`)));
        if (!model) throw new AgentRunError("model_not_allowed", `the persona does not allow the model "${asked}"`);
      }
      if (req.callback) {
        const refused = callbackProblem(req.callback.url);
        if (refused) throw new AgentRunError("invalid_request", refused);
      }
      const digest = digestOf({ ...req, persona: persona.id });
      const held = keys.get(idempotencyKey);
      if (held) {
        if (held.digest !== digest) {
          throw new AgentRunError("idempotency_conflict", "this Idempotency-Key was used for another request");
        }
        return answer(find(held.runId));
      }
      submitted.push(req);
      const outcome = script(req, persona);
      const limits = personaLimits(persona);
      const createdAt = now();
      const startAt = createdAt + (outcome.queuedMs ?? 0);
      const id = `run_fake_${String(++seq).padStart(4, "0")}`;
      const r: StoredRun = {
        id,
        req,
        persona,
        outcome,
        timeoutSeconds: Math.min(req.limits?.timeoutSeconds ?? limits.timeoutSeconds, limits.timeoutSeconds),
        maxTurns:
          limits.maxTurns !== undefined
            ? Math.min(req.limits?.maxTurns ?? limits.maxTurns, limits.maxTurns)
            : req.limits?.maxTurns,
        model,
        createdAt,
        startAt,
        finishAt: startAt + (outcome.runMs ?? 0),
        cancelledAt: null,
        answeredAt: null,
      };
      runs.set(id, r);
      keys.set(idempotencyKey, { digest, runId: id });
      return answer(r);
    },
    async get(runId) {
      calls.push(`get ${runId}`);
      return answer(find(runId));
    },
    async artifact(runId, name) {
      calls.push(`artifact ${runId} ${name}`);
      find(runId);
      throw new AgentRunError("not_found", `no artifact ${name} on ${runId} (runs have no artifacts yet)`);
    },
    async cancel(runId) {
      calls.push(`cancel ${runId}`);
      const r = find(runId);
      if (!terminalOf(r)) r.cancelledAt = now();
      return view(r);
    },
    async answer(runId, questionId, body) {
      calls.push(`answer ${runId} ${questionId}`);
      const r = find(runId);
      if (r.req.questions?.route !== "owner") {
        throw new AgentRunError(
          "not_open",
          'the run does not take answers: it was made without questions.route "owner"',
        );
      }
      const open = !terminalOf(r) && waitingAt(r, now()) ? waitingOf(r).questions : [];
      if (!open.some((q) => q.id === questionId)) {
        throw new AgentRunError("not_open", `the question "${questionId}" is not open`);
      }
      r.answeredAt = now();
      answered.push({ runId, questionId, body });
      return view(r);
    },
    async questions(runId) {
      calls.push(`questions ${runId}`);
      const r = find(runId);
      return !terminalOf(r) && waitingAt(r, now()) ? waitingOf(r).questions : [];
    },
  };
}

/** A clock tests move by hand; `sleep` advances it, so polling loops run without waiting. */
export function manualClock(start: string | Date = "2026-12-09T12:00:00.000Z"): Clock & {
  advance(ms: number): void;
  sleep(ms: number): Promise<void>;
  slept: number[];
} {
  let t = new Date(start).getTime();
  const slept: number[] = [];
  return {
    slept,
    now: () => new Date(t),
    advance(ms) {
      t += ms;
    },
    async sleep(ms) {
      slept.push(ms);
      t += ms;
    },
  };
}
