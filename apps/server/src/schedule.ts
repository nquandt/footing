// Scheduled discover + assess for a deployment. Each step runs the CLI in a child process (same config, same
// SQLite file): the CLI is what a person runs locally, so the deployment runs nothing a person can't, and a
// crash in a collector can't take the web server down. Runs never overlap; a run that is still going when the
// next is due is skipped.

export interface ScheduleOptions {
  everyHours: number;
  firstAfterMinutes: number;
  /** The command for one step, e.g. ["bun", "apps/cli/src/main.ts", "assess"]. */
  command: (step: "discover" | "assess") => string[];
  log?: (line: string) => void;
  /** For tests. */
  spawn?: (cmd: string[]) => Promise<number>;
  setTimer?: (fn: () => void, ms: number) => unknown;
}

async function spawnBun(cmd: string[]): Promise<number> {
  const proc = Bun.spawn(cmd, { stdout: "inherit", stderr: "inherit" });
  return await proc.exited;
}

/** Runs discover then assess; assess is skipped when discover fails. Returns whether both passed. */
export async function runOnce(opts: ScheduleOptions): Promise<boolean> {
  const spawn = opts.spawn ?? spawnBun;
  const log = opts.log ?? console.log;
  for (const step of ["discover", "assess"] as const) {
    const started = Date.now();
    const code = await spawn(opts.command(step));
    log(`schedule: ${step} exited ${code} after ${Math.round((Date.now() - started) / 1000)}s`);
    if (code !== 0) return false;
  }
  return true;
}

/** Starts the timer; returns false (and does nothing) when everyHours is 0. */
export function startSchedule(opts: ScheduleOptions): boolean {
  if (opts.everyHours <= 0) return false;
  const setTimer = opts.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  let running = false;
  const tick = async () => {
    if (running) {
      (opts.log ?? console.log)("schedule: previous run still going, skipped");
    } else {
      running = true;
      try {
        await runOnce(opts);
      } finally {
        running = false;
      }
    }
    setTimer(tick, opts.everyHours * 3_600_000);
  };
  setTimer(tick, opts.firstAfterMinutes * 60_000);
  return true;
}
