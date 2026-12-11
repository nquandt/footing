import type { AgentRun } from "@footing/agent-run-contract";
import { isTerminal } from "@footing/agent-run-contract";

// Progress of local runs on stderr (stdout keeps the report). In a terminal: one line, redrawn, with the runs active,
// queued and done and what the active ones grade. Otherwise (a pipe, CI, tests): one plain line per change of state.

export interface ProgressStream {
  isTTY?: boolean;
  columns?: number;
  write(text: string): unknown;
}

export interface Progress {
  update(runs: AgentRun[]): void;
  /** Clears the line (before the report is printed). */
  stop(): void;
}

const label = (r: AgentRun) => {
  const m = r.metadata as Record<string, unknown>;
  const what = typeof m.topic === "string" ? m.topic : typeof m.pack === "string" ? m.pack : r.persona;
  return `${r.persona} ${what}`.replace(/[^\w@.:/ -]/g, "?");
};

export function runProgress(stream: ProgressStream, opts: { now?: () => number; tick?: boolean } = {}): Progress {
  const now = opts.now ?? Date.now;
  const started = now();
  let last: AgentRun[] = [];
  const states = new Map<string, string>();
  if (!stream.isTTY) {
    return {
      update(runs) {
        for (const r of runs) {
          if (states.get(r.id) === r.status) continue;
          states.set(r.id, r.status);
          const why = r.error && r.status !== "succeeded" ? ` (${r.error.code})` : "";
          stream.write(`${r.status}: ${label(r)} ${r.id}${why}\n`);
        }
      },
      stop() {},
    };
  }
  let drawn = false;
  const draw = () => {
    const active = last.filter((r) => r.status === "running");
    const queued = last.filter((r) => r.status === "queued").length;
    const done = last.filter((r) => isTerminal(r.status)).length;
    const secs = Math.round((now() - started) / 1000);
    const text = `${active.length} active, ${queued} queued, ${done} done (${secs}s)${
      active.length ? ` | ${active.map(label).join(", ")}` : ""
    }`;
    const width = Math.max(10, (stream.columns || 80) - 1);
    stream.write(`\r\x1b[2K${text.length > width ? `${text.slice(0, width - 1)}…` : text}`);
    drawn = true;
  };
  const timer = opts.tick === false ? undefined : setInterval(draw, 1000);
  (timer as { unref?: () => void } | undefined)?.unref?.();
  return {
    update(runs) {
      last = runs;
      for (const r of runs) {
        const before = states.get(r.id);
        states.set(r.id, r.status);
        if (before !== r.status && isTerminal(r.status)) {
          if (drawn) stream.write("\r\x1b[2K");
          stream.write(`${r.status}: ${label(r)}${r.error && r.status !== "succeeded" ? ` (${r.error.code})` : ""}\n`);
        }
      }
      draw();
    },
    stop() {
      if (timer) clearInterval(timer);
      if (drawn) stream.write("\r\x1b[2K");
      drawn = false;
    },
  };
}
