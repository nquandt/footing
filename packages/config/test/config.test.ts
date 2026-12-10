import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { envOverrides, loadConfig, resolvePath } from "../src/index.ts";

const dir = mkdtempSync(join(tmpdir(), "footing-config-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("defaults without a config file", () => {
  const loaded = loadConfig({ cwd: dir, env: {} });
  expect(loaded.file).toBeNull();
  expect(loaded.config.store).toEqual({ kind: "sqlite", path: ".data/footing.db" });
  expect(loaded.config.server.port).toBe(8080);
  expect(loaded.config.connections).toEqual([]);
  expect(loaded.config.collect).toEqual({
    mode: "clone",
    blobLimitBytes: 512 * 1024,
    maxRepoBytes: 2 * 1024 ** 3,
    concurrentClones: 4,
    refreshDays: 7,
    gitTimeoutSeconds: 600,
  });
  expect(loaded.config.http).toEqual({ headroom: 0.2, maxConcurrent: 20, maxPerMinute: 600, etags: true });
  const api = loadConfig({ cwd: dir, env: { FOOTING_COLLECT__MODE: "api", FOOTING_HTTP__ETAGS: "false" } });
  expect(api.config.collect.mode).toBe("api");
  expect(api.config.http.etags).toBe(false);
});

test("reads footing.config.yaml with connections, env overrides win, paths resolve from the file", () => {
  writeFileSync(
    join(dir, "footing.config.yaml"),
    `store: { kind: sqlite, path: data/f.db }
connections:
  - id: gh-contoso
    kind: github
    config: { org: contoso }
    credentialRef: env:GITHUB_TOKEN
`,
  );
  const loaded = loadConfig({ cwd: dir, env: { FOOTING_SERVER__PORT: "9090", FOOTING_STORE__PATH: "other.db" } });
  expect(loaded.config.server.port).toBe(9090);
  expect(resolvePath(loaded, loaded.config.store.path)).toBe(join(dir, "other.db"));
  expect(loaded.config.connections[0]).toEqual({
    id: "gh-contoso",
    kind: "github",
    role: "reader",
    enabled: true,
    config: { org: "contoso" },
    credentialRef: "env:GITHUB_TOKEN",
  });
});

test("fails fast on invalid config", () => {
  writeFileSync(
    join(dir, "bad.yaml"),
    "connections:\n  - { id: Bad_Id, kind: github }\n  - { id: x, kind: github }\n  - { id: x, kind: github }\n",
  );
  expect(() => loadConfig({ cwd: dir, path: "bad.yaml", env: {} })).toThrow("connections.0.id");
  writeFileSync(join(dir, "dup.yaml"), "connections:\n  - { id: x, kind: github }\n  - { id: x, kind: github }\n");
  expect(() => loadConfig({ cwd: dir, path: "dup.yaml", env: {} })).toThrow("duplicate connection id: x");
  expect(() => loadConfig({ cwd: dir, path: "missing.yaml", env: {} })).toThrow("config file not found");
});

test("env override parsing", () => {
  expect(
    envOverrides({ FOOTING_SERVER__PORT: "1", FOOTING_QUEUE__CONCURRENCY: "8", FOOTING_CONFIG: "x", OTHER: "y" }),
  ).toEqual({
    server: { port: 1 },
    queue: { concurrency: 8 },
  });
});

test("teams and dev users: defaults, and ids must line up", () => {
  writeFileSync(
    join(dir, "teams.yaml"),
    "identity:\n  users:\n    - { userId: ada, displayName: Ada, teams: [payments] }\nteams:\n  - { id: payments, name: Payments, owners: ['@contoso/payments'] }\n",
  );
  const { config } = loadConfig({ cwd: dir, path: "teams.yaml", env: {} });
  expect(config.teams[0]).toMatchObject({ id: "payments", targetLevel: 1, repos: [], groups: [] });
  expect(config.identity.users[0]?.roles).toEqual(["viewer", "contributor"]);

  writeFileSync(join(dir, "dupteam.yaml"), "teams:\n  - { id: a, name: A }\n  - { id: a, name: B }\n");
  expect(() => loadConfig({ cwd: dir, path: "dupteam.yaml", env: {} })).toThrow();
  writeFileSync(join(dir, "badteam.yaml"), "identity:\n  users:\n    - { userId: x, displayName: X, teams: [nope] }\n");
  expect(() => loadConfig({ cwd: dir, path: "badteam.yaml", env: {} })).toThrow();
});

test("identity access: closed by default; allow lists and the tenant opt-in from the file or the environment", () => {
  const closed = loadConfig({ cwd: dir, env: {} }).config.identity;
  expect(closed).toMatchObject({ admins: [], adminGroups: [], allowedPrincipals: [], allowedGroups: [] });
  expect(closed.allowAnyTenantUser).toBe(false);
  writeFileSync(
    join(dir, "access.yaml"),
    "identity:\n  kind: easyauth\n  allowedGroups: [g-1]\n  allowedPrincipals: [0b6f9a3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b]\n",
  );
  const env = { FOOTING_IDENTITY__ALLOW_ANY_TENANT_USER: "true", FOOTING_IDENTITY__ADMINS: '["a-1"]' };
  const open = loadConfig({ cwd: dir, path: "access.yaml", env }).config.identity;
  expect(open).toMatchObject({
    kind: "easyauth",
    admins: ["a-1"],
    allowedGroups: ["g-1"],
    allowedPrincipals: ["0b6f9a3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b"],
    allowAnyTenantUser: true,
  });
});

test("agent.client: none by default; Agent Plane with footing-id's managed identity; the judge's run settings", () => {
  const defaults = loadConfig({ cwd: dir, env: {} }).config.agent;
  expect(defaults.client).toEqual({ kind: "none" });
  expect(defaults.judge).toEqual({
    agent: "footing",
    persona: "reader",
    rulePacks: { tag: "rulepacks/{id}/v{version}" },
    timeoutSeconds: 600,
    staleMarginSeconds: 600,
    dailyRunCap: 500,
  });
  const file = join(dir, "agent.yaml");
  writeFileSync(
    file,
    `agent:
  client:
    kind: http
    baseUrl: https://agentplane.example.com
    auth: { type: managed-identity, clientId: env:FOOTING_ID_CLIENT_ID, audience: api://agentplane }
  judge:
    rulePacks: { repo: "https://github.com/example/footing" }
    staleMarginSeconds: 1800
    dailyRunCap: 0
    callback: { url: "https://footing.example.com/hooks/agent-runs", secretRef: env:AGENT_RUN_WEBHOOK_SECRET }
`,
  );
  const agent = loadConfig({ path: file, env: {} }).config.agent;
  expect(agent.client).toEqual({
    kind: "http",
    baseUrl: "https://agentplane.example.com",
    auth: { type: "managed-identity", clientId: "env:FOOTING_ID_CLIENT_ID", audience: "api://agentplane" },
  });
  expect(agent.judge).toMatchObject({
    rulePacks: { repo: "https://github.com/example/footing", tag: "rulepacks/{id}/v{version}" },
    staleMarginSeconds: 1800,
    dailyRunCap: 0,
    callback: {
      url: "https://footing.example.com/hooks/agent-runs",
      secretRef: "env:AGENT_RUN_WEBHOOK_SECRET",
      allowedCallers: [],
      role: "Footing.Webhook",
      fallbackPollSeconds: 300,
      checkSeconds: 10,
    },
  });
  // Deployed (Easy Auth): the secret is optional, the allowed callers are required.
  writeFileSync(
    file,
    `identity: { kind: easyauth }
agent: { judge: { callback: { url: "https://footing.example.com/hooks/agent-runs" } } }
`,
  );
  expect(() => loadConfig({ path: file, env: {} })).toThrow(/allowedCallers/);
  writeFileSync(
    file,
    `identity: { kind: easyauth }
agent: { judge: { callback: { url: "https://footing.example.com/hooks/agent-runs", allowedCallers: [ap-mi-client-id] } } }
`,
  );
  expect(loadConfig({ path: file, env: {} }).config.agent.judge.callback).toMatchObject({
    allowedCallers: ["ap-mi-client-id"],
    role: "Footing.Webhook",
  });
  expect(loadConfig({ path: file, env: {} }).config.agent.judge.callback?.secretRef).toBeUndefined();
  // The callback is https, and its secret is a ref, never the value.
  for (const bad of [
    '{ url: "http://footing.example.com/hooks/agent-runs", secretRef: env:S }',
    '{ url: "https://footing.example.com/hooks/agent-runs", secretRef: whsec_abc }',
  ]) {
    writeFileSync(
      file,
      `agent: { judge: { callback: ${bad} } }
`,
    );
    expect(() => loadConfig({ path: file, env: {} })).toThrow(/callback/);
  }
  writeFileSync(
    file,
    `agent:
  client:
    kind: http
    baseUrl: https://agentplane.example.com
    auth: { type: managed-identity, clientId: env:FOOTING_ID_CLIENT_ID, audience: api://agentplane }
  judge: { rulePacks: { repo: "https://dev.azure.com/example/footing/_git/footing", tag: "packs/{id}-{version}" } }
`,
  );
  const key = loadConfig({
    path: file,
    env: { FOOTING_AGENT__CLIENT__AUTH: '{"type":"api-key","secretRef":"env:AGENT_RUN_TOKEN"}' },
  }).config.agent.client;
  expect(key.kind === "http" && key.auth).toEqual({ type: "api-key", secretRef: "env:AGENT_RUN_TOKEN" });
  writeFileSync(file, "agent: { client: { kind: http, baseUrl: not-a-url, auth: { type: none } } }\n");
  expect(() => loadConfig({ path: file, env: {} })).toThrow(/agent\.client/);
});

test("agent.judge.rulePacks: the repo is required with a run host; https only; the tag holds {id} and {version}", () => {
  const file = join(dir, "packs.yaml");
  const client = "client: { kind: http, baseUrl: https://agentplane.example.com, auth: { type: none } }";
  writeFileSync(file, `agent: { ${client} }\n`);
  expect(() => loadConfig({ path: file, env: {} })).toThrow(/agent\.judge\.rulePacks\.repo/);
  writeFileSync(file, `agent: { ${client}, judge: { rulePacks: { repo: "http://example.com/footing" } } }\n`);
  expect(() => loadConfig({ path: file, env: {} })).toThrow(/rulePacks/);
  writeFileSync(
    file,
    `agent: { ${client}, judge: { rulePacks: { repo: "https://example.com/footing", tag: "packs/{id}" } } }\n`,
  );
  expect(() => loadConfig({ path: file, env: {} })).toThrow(/\{version\}/);
  writeFileSync(file, `agent: { ${client}, judge: { rulePacks: { repo: "https://example.com/footing" } } }\n`);
  expect(loadConfig({ path: file, env: {} }).config.agent.judge.rulePacks).toEqual({
    repo: "https://example.com/footing",
    tag: "rulepacks/{id}/v{version}",
  });
});
