// The agent program of a local run. The host runs one session per run in turns: the first turn gets the
// instructions and the input, a later turn (a hint) resumes the same session. The output tools are an MCP server the
// harness starts (`runTools`); an in-process harness (tests) may call them through `stateDir` directly.

export interface HarnessTurn {
  /** A UUID; the same for every turn of the run (a hint resumes the session). */
  sessionId: string;
  /** 0 for the first turn; a hint is turn 1, 2, ... */
  turn: number;
  prompt: string;
  /** The workspace the host staged: the agent works here and nowhere else. */
  cwd: string;
  /** The run's state directory (output schema and outputs; outside `cwd`). */
  stateDir: string;
  /** The command that serves the run's output tools as an MCP server over stdio. */
  runTools: { command: string; args: string[] };
  /** A model the harness knows, e.g. `claude-sonnet-5.5`; absent: the harness's default. */
  model?: string;
  /** What the agent may do beyond reading the workspace and calling the output tools. */
  permissions: { write: boolean; shell: boolean };
  timeoutMs: number;
  signal: AbortSignal;
}

export interface HarnessUsage {
  provider?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  premiumRequests?: number;
}

export interface HarnessTurnResult {
  /** The turn ended normally (outputs may still be missing). */
  ok: boolean;
  /** The agent's last message. */
  text: string;
  /** Why the turn failed (`ok: false`), in one line. */
  error?: string;
  /** The turn ran out of time. */
  timedOut?: boolean;
  usage?: HarnessUsage;
}

export interface AgentHarness {
  /** e.g. `copilot-cli`, `copilot-docker`. */
  name: string;
  turn(t: HarnessTurn): Promise<HarnessTurnResult>;
  /**
   * The run is over (whatever the end): release what the session holds (the `docker` harness removes its container).
   * Called once per session that had a turn, before the workspace is cleaned up.
   */
  close?(sessionId: string): Promise<void>;
}
