import { afterAll, describe, expect, test } from "bun:test";
import { runConformance } from "@footing/agent-run-contract/conformance";
import {
  conformanceAgent,
  conformanceScript,
  fakeAgentRunClient,
  fakeRunServer,
  manualClock,
} from "@footing/agent-run-fake";
import { conformanceMain, httpAgentRunClient } from "@footing/agent-run-http";

// The conformance suite end to end over HTTP: agent-run-http → a local fake server → the fake host. This is the
// path Agent Plane's CI takes with `bun run conformance` against its own `/v1/runs`.

describe("conformance over HTTP", () => {
  test("the HTTP adapter against the fake server passes the suite", async () => {
    const clock = manualClock();
    const host = fakeAgentRunClient({ clock, agents: [conformanceAgent], script: conformanceScript });
    const client = httpAgentRunClient({
      baseUrl: "http://fake.local",
      auth: { type: "api-key", key: "t0k" },
      fetch: (url, init) => fakeRunServer(host, { token: "t0k" })(new Request(url, init)),
    });
    const report = await runConformance(client, {
      requestedBy: "user:00000000-0000-4000-8000-000000000001",
      clock,
      sleep: clock.sleep,
      waitSeconds: 25,
    });
    expect(report.scenarios.filter((s) => s.status !== "pass")).toEqual([]);
    expect(report.features.callback).toBe("advertised");
  });

  test("the CLI: token from an environment variable, dev headers, exit code and report", async () => {
    const clock = manualClock();
    const host = fakeAgentRunClient({ clock, agents: [conformanceAgent], script: conformanceScript });
    const handler = fakeRunServer(host, { token: "s3cret" });
    const seen: Array<Record<string, string>> = [];
    const out: string[] = [];
    const err: string[] = [];
    const code = await conformanceMain(
      [
        "--base-url",
        "http://fake.local",
        "--agent",
        "conformance",
        "--persona",
        "sum",
        "--header",
        "x-agentplane-principal: user:dev",
      ],
      {
        env: { AGENT_RUN_TOKEN: "s3cret" },
        out: (s) => out.push(s),
        err: (s) => err.push(s),
        fetch: (url, init) => {
          const h: Record<string, string> = {};
          new Headers(init?.headers).forEach((v, k) => {
            h[k] = v;
          });
          seen.push(h);
          return handler(new Request(url, init));
        },
        clock,
        sleep: clock.sleep,
      },
    );
    expect(code).toBe(0);
    const text = out.join("\n");
    expect(text).toContain("RESULT: conforming");
    expect(text).not.toContain("s3cret");
    expect(err.join("\n")).not.toContain("s3cret");
    expect(seen.every((h) => h["x-agentplane-principal"] === "user:dev")).toBe(true);

    const noToken = await conformanceMain(["--base-url", "http://fake.local", "--json"], {
      env: {},
      out: (s) => out.push(s),
      err: () => {},
      fetch: (url, init) => handler(new Request(url, init)),
      clock,
      sleep: clock.sleep,
    });
    expect(noToken).toBe(1);
    expect(JSON.parse(out.at(-1) as string).ok).toBe(false);
    expect(await conformanceMain([], { env: {}, out: () => {}, err: () => {} })).toBe(2);
  });
});

describe("over a real local socket", () => {
  const clock = manualClock();
  const host = fakeAgentRunClient({ clock, agents: [conformanceAgent], script: conformanceScript });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: fakeRunServer(host) });
  afterAll(() => server.stop(true));

  test("submit, poll and read the output through Bun.serve", async () => {
    const report = await runConformance(
      httpAgentRunClient({ baseUrl: `http://127.0.0.1:${server.port}`, auth: { type: "none" } }),
      { clock, sleep: clock.sleep },
    );
    expect(report.ok).toBe(true);
  });
});
