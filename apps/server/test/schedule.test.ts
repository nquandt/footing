import { expect, test } from "bun:test";
import { runOnce, startSchedule } from "../src/schedule.ts";

test("runs discover then assess", async () => {
  const ran: string[] = [];
  const ok = await runOnce({
    everyHours: 1,
    firstAfterMinutes: 0,
    runStep: async (step) => {
      ran.push(step);
      return 0;
    },
    log: () => {},
  });
  expect(ok).toBe(true);
  expect(ran).toEqual(["discover", "assess"]);
});

test("skips assess when discover fails", async () => {
  const ran: string[] = [];
  const ok = await runOnce({
    everyHours: 1,
    firstAfterMinutes: 0,
    runStep: async (step) => {
      ran.push(step);
      return 1;
    },
    log: () => {},
  });
  expect(ok).toBe(false);
  expect(ran).toEqual(["discover"]);
});

test("off when everyHours is 0", () => {
  let timers = 0;
  const started = startSchedule({
    everyHours: 0,
    firstAfterMinutes: 0,
    runStep: async () => 0,
    setTimer: () => {
      timers++;
    },
  });
  expect(started).toBeNull();
  expect(timers).toBe(0);
});

test("first run waits firstAfterMinutes, then repeats every period", async () => {
  const delays: number[] = [];
  const pending: Array<() => void> = [];
  const { promise: next, resolve: nextTimer } = Promise.withResolvers<void>();
  const schedule = startSchedule({
    everyHours: 2,
    firstAfterMinutes: 5,
    runStep: async () => 0,
    log: () => {},
    setTimer: (fn, ms) => {
      delays.push(ms);
      pending.push(fn);
      if (delays.length === 2) nextTimer();
    },
    clearTimer: () => {},
  });
  expect(delays).toEqual([300_000]);
  pending.shift()?.();
  await next;
  expect(delays).toEqual([300_000, 7_200_000]);
  await schedule?.stop();
});
