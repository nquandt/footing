import { expect, test } from "bun:test";
import { runOnce, startSchedule } from "../src/schedule.ts";

const command = (step: string) => ["footing", step];

test("runs discover then assess", async () => {
  const ran: string[] = [];
  const ok = await runOnce({
    everyHours: 1,
    firstAfterMinutes: 0,
    command,
    log: () => {},
    spawn: async (cmd) => {
      ran.push(cmd[1] ?? "");
      return 0;
    },
  });
  expect(ok).toBe(true);
  expect(ran).toEqual(["discover", "assess"]);
});

test("skips assess when discover fails", async () => {
  const ran: string[] = [];
  const ok = await runOnce({
    everyHours: 1,
    firstAfterMinutes: 0,
    command,
    log: () => {},
    spawn: async (cmd) => {
      ran.push(cmd[1] ?? "");
      return 1;
    },
  });
  expect(ok).toBe(false);
  expect(ran).toEqual(["discover"]);
});

test("off when everyHours is 0", () => {
  let timers = 0;
  const started = startSchedule({
    everyHours: 0,
    firstAfterMinutes: 0,
    command,
    setTimer: () => {
      timers++;
    },
  });
  expect(started).toBe(false);
  expect(timers).toBe(0);
});

test("first run waits firstAfterMinutes, then repeats every period", async () => {
  const delays: number[] = [];
  const pending: Array<() => void> = [];
  startSchedule({
    everyHours: 2,
    firstAfterMinutes: 5,
    command,
    log: () => {},
    spawn: async () => 0,
    setTimer: (fn, ms) => {
      delays.push(ms);
      pending.push(fn);
    },
  });
  expect(delays).toEqual([300_000]);
  pending.shift()?.();
  await Bun.sleep(0);
  await Bun.sleep(0);
  expect(delays).toEqual([300_000, 7_200_000]);
});
