import { describe, expect, test } from "bun:test";
import rootPackage from "../../../package.json" with { type: "json" };
import { startPlatformStatus, statusChecks } from "../src/status.ts";
import { footingVersion, versionInfo } from "../src/version.ts";

describe("version", () => {
  test("the image tag without the v, else the version in package.json", () => {
    expect(footingVersion({ FOOTING_VERSION: "v0.4.0" })).toBe("0.4.0");
    expect(footingVersion({ FOOTING_VERSION: "v0.4.0-abc1234" })).toBe("0.4.0-abc1234");
    expect(footingVersion({ FOOTING_VERSION: "0.4.0" })).toBe("0.4.0");
    expect(footingVersion({})).toBe(rootPackage.version);
    expect(footingVersion({ FOOTING_VERSION: "" })).toBe(rootPackage.version);
  });

  test("requires names Agent Plane only with an http agent client; a Draft as the engineer needs 0.10.0", () => {
    expect(versionInfo("0.4.0", { kind: "http" })).toEqual({
      version: "0.4.0",
      api: 1,
      requires: { agentplane: { version: ">=0.10.0", api: 1 } },
    });
    expect(versionInfo("0.4.0", { kind: "http" }, "service").requires).toEqual({
      agentplane: { version: ">=0.8.0", api: 1 },
    });
    expect(versionInfo("0.4.0", { kind: "none" })).toEqual({ version: "0.4.0", api: 1, requires: {} });
  });
});

describe("platform status", () => {
  const info = versionInfo("0.4.0", { kind: "http" });

  test("the checks say what Footing knows and call nothing", () => {
    expect(statusChecks({ info, packs: () => 1, agentClient: "http", schedule: true })).toEqual([
      { name: "rulepacks", state: "ok", detail: "1 loaded" },
      { name: "dependency:agentplane", state: "ok", detail: "the judge runs on Agent Plane" },
      { name: "schedule", state: "ok", detail: "discover + assess on a schedule" },
    ]);
    const bare = statusChecks({ info, packs: () => 0, agentClient: "none", schedule: false });
    expect(bare.map((c) => c.state)).toEqual(["warn", "warn", "ok"]);
  });

  test("off without the key and the dashboard IDs; iroh is never loaded", async () => {
    const lines: string[] = [];
    let loaded = false;
    const status = startPlatformStatus({
      info,
      packs: () => 1,
      agentClient: "http",
      schedule: true,
      env: {},
      log: (line) => lines.push(line),
      loadIroh: async () => {
        loaded = true;
        return {};
      },
    });
    await status.ready;
    expect(status.state).toBe("off");
    expect(loaded).toBe(false);
    await status.close();
  });

  test("a key and IDs but no iroh: off, and it does not throw", async () => {
    const status = startPlatformStatus({
      info,
      packs: () => 1,
      agentClient: "http",
      schedule: true,
      env: { PLATFORM_STATUS_KEY: "a".repeat(64), PLATFORM_DASHBOARD_IDS: "b".repeat(64) },
      log: () => {},
      loadIroh: async () => {
        throw new Error("not installed");
      },
    });
    await status.ready;
    expect(status.state).toBe("off");
    expect(status.reason).toContain("cannot load");
    await status.close();
  });
});
