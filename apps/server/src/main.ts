import { fileURLToPath } from "node:url";
import { handleRunWebhook } from "@footing/agent-tasks";
import { createAgentRunClient } from "@footing/cli/judge";
import { loadConfig, resolvePath } from "@footing/config";
import { devIdentityProvider } from "@footing/identity-dev";
import { easyAuthIdentityProvider, easyAuthWarnings } from "@footing/identity-easyauth";
import { type RunSignal, systemClock } from "@footing/ports";
import { loadRulePackDir } from "@footing/rules";
import { envSecretStore } from "@footing/secrets-env";
import { openSqliteStore } from "@footing/store-sqlite";
import web from "@footing/web/index.html";
import { createApp } from "./app.ts";
import { startSchedule } from "./schedule.ts";
import { startPlatformStatus } from "./status.ts";
import { footingVersion, versionInfo } from "./version.ts";
import { webhookCaller } from "./webhook-caller.ts";

// Composition root: sqlite store, dev identity locally or Easy Auth when deployed, rule packs from disk, and
// the web SPA bundled by Bun's HTML import. Every path that isn't the API, /healthz or /v1/version serves the SPA, which routes
// on the client.
const loaded = loadConfig();
const { config } = loaded;
const storePath = resolvePath(loaded, config.store.path);
const store = openSqliteStore(storePath);
const packDirs =
  config.rulepacks.paths.length > 0
    ? config.rulepacks.paths.map((p) => resolvePath(loaded, p))
    : [fileURLToPath(new URL("../../../rulepacks/footing-core", import.meta.url))];
const packs = await Promise.all(packDirs.map((d) => loadRulePackDir(d)));

// Run webhooks (agent.judge.callback): check the caller (Easy Auth's principal when deployed, the dev rule locally),
// the signature when a secret is set, drop repeats, read the run from Agent Plane, keep a signal the judge in the
// assess process reads. Off by default: the judge polls.
async function runWebhook() {
  const callback = config.agent.judge.callback;
  if (!callback) return null;
  // The header is trusted only behind Easy Auth (identity.kind easyauth), the same rule as for people.
  const caller = webhookCaller(config.identity, callback, process.env);
  const secrets = envSecretStore();
  let secret: string | null = null;
  if (callback.secretRef) {
    secret = await secrets.get(callback.secretRef);
    if (!secret) throw new Error(`agent.judge.callback.secretRef: ${callback.secretRef} is not set`);
  }
  const clock = systemClock;
  const log = {
    debug() {},
    info() {},
    warn: (m: string, d?: Record<string, unknown>) => console.warn(m, d ?? {}),
    error: (m: string, d?: Record<string, unknown>) => console.error(m, d ?? {}),
  };
  const client = await createAgentRunClient(config.agent.client, { secrets, clock, log });
  if (!client) throw new Error("agent.judge.callback needs agent.client (the run is read from Agent Plane)");
  const signals = {
    seen: (id: string) => store.tx((u) => u.runSignals.seen(id)),
    record: (s: RunSignal) => store.tx((u) => u.runSignals.record(s)),
    prune: (before: string) => store.tx((u) => u.runSignals.prune(before)),
  };
  return (headers: Headers, body: string) =>
    handleRunWebhook({ caller, secret, client, signals, clock, log }, headers, body);
}
const easyAuth = {
  admins: config.identity.admins,
  adminGroups: config.identity.adminGroups,
  allowedPrincipals: config.identity.allowedPrincipals,
  allowedGroups: config.identity.allowedGroups,
  allowAnyTenantUser: config.identity.allowAnyTenantUser,
};
if (config.identity.kind === "easyauth") for (const w of easyAuthWarnings(easyAuth)) console.warn(`warning: ${w}`);
const info = versionInfo(footingVersion(), config.agent.client);
const app = createApp({
  version: info,
  store,
  identity:
    config.identity.kind === "easyauth"
      ? easyAuthIdentityProvider(easyAuth)
      : devIdentityProvider(config.identity.user, process.env, config.identity.users),
  packs,
  teams: config.teams,
  runWebhook: await runWebhook(),
});

const server = Bun.serve({
  port: config.server.port,
  hostname: config.server.hostname,
  development: process.env.NODE_ENV !== "production",
  routes: {
    "/api/*": app.fetch,
    "/healthz": app.fetch,
    "/v1/version": app.fetch,
    "/hooks/*": app.fetch,
    "/*": web,
  },
  fetch: app.fetch,
});

console.log(`footing server on ${server.url} (store: ${storePath})`);

const cli = fileURLToPath(new URL("../../cli/src/main.ts", import.meta.url));
const configArgs = loaded.file ? ["--config", loaded.file] : [];
const scheduled = startSchedule({
  ...config.schedule,
  command: (step) => [process.execPath, cli, step, ...configArgs, "--db", storePath],
});
if (scheduled) console.log(`schedule: discover + assess every ${config.schedule.everyHours}h`);

// The platform dashboard (optional; never throws, not awaited): off without PLATFORM_STATUS_KEY and
// PLATFORM_DASHBOARD_IDS.
startPlatformStatus({
  info,
  packs: () => packs.length,
  agentClient: config.agent.client.kind,
  schedule: scheduled,
});
