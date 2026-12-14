// Scheduled discover + assess runs inside the server process, against its writer-owned Store.
// Runs never overlap; a run that is still going when the next is due is skipped.

export interface ScheduleOptions {
  everyHours: number;
  firstAfterMinutes: number;
  runStep: (step: "discover" | "assess") => Promise<number>;
  log?: (line: string) => void;
  /** For tests. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

export interface ScheduleController {
  stop(): void;
}

/** Runs discover then assess; assess is skipped when discover fails. Returns whether both passed. */
export async function runOnce(opts: ScheduleOptions): Promise<boolean> {
  const log = opts.log ?? console.log;
  for (const step of ["discover", "assess"] as const) {
    const started = Date.now();
    let code: number;
    try {
      code = await opts.runStep(step);
    } catch (error) {
      log(`schedule: ${step} failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    log(`schedule: ${step} exited ${code} after ${Math.round((Date.now() - started) / 1000)}s`);
    if (code !== 0) return false;
  }
  return true;
}

/** Starts the timer; returns null (and does nothing) when everyHours is 0. */
export function startSchedule(opts: ScheduleOptions): ScheduleController | null {
  if (opts.everyHours <= 0) return null;
  const setTimer = opts.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  let running: Promise<void> | null = null;
  let timer: unknown;
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    if (running) {
      (opts.log ?? console.log)("schedule: previous run still going, skipped");
    } else {
      running = runOnce(opts)
        .then(() => {})
        .finally(() => {
          running = null;
        });
      await running;
    }
    if (!stopped) timer = setTimer(() => void tick(), opts.everyHours * 3_600_000);
  };
  timer = setTimer(() => void tick(), opts.firstAfterMinutes * 60_000);
  return {
    stop() {
      stopped = true;
      clearTimer(timer);
    },
  };
}
