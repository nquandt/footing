import { fileURLToPath } from "node:url";
import { handleRunWebhook } from "@footing/agent-tasks";
import { runScheduledStep } from "@footing/cli";
import { createAgentRunClient } from "@footing/cli/judge";
import { connectorRepoAccess } from "@footing/cli/repo-access";
import { checkTeamPacks, loadConfig, resolvePath } from "@footing/config";
import { fetchHttpClient } from "@footing/http-fetch";
import { devIdentityProvider } from "@footing/identity-dev";
import { easyAuthIdentityProvider, easyAuthWarnings } from "@footing/identity-easyauth";
import { managedIdentityTokens } from "@footing/managed-identity";
import { type RunSignal, systemClock } from "@footing/ports";
import { loadRulePackDir } from "@footing/rules";
import { envSecretStore } from "@footing/secrets-env";
import web from "@footing/web/index.html";
import { createApp } from "./app.ts";
import { blobCliStore, cliStoreFromEnv, STORAGE_RESOURCE } from "./cli-release.ts";
import { openServerDatabase } from "./database.ts";
import { createOwnershipService } from "./ownership.ts";
import { createProposalService } from "./proposal-service.ts";
import { startSchedule } from "./schedule.ts";
import { startPlatformStatus } from "./status.ts";
import { draftsOptIn } from "./teams.ts";
import { footingVersion, versionInfo } from "./version.ts";
import { webhookCaller } from "./webhook-caller.ts";

// Composition root: the store (a SQLite file, or sqliteless with FOOTING_DB_URL: database.ts), dev identity locally or Easy Auth when deployed, rule packs from disk, and
// the web SPA bundled by Bun's HTML import. Every path that isn't the API, /healthz or /v1/version serves the SPA, which routes
// on the client.
const loaded = loadConfig();
const { config } = loaded;
const storePath = resolvePath(loaded, config.store.path);
const database = await openServerDatabase(storePath);
const { store } = database;
const packDirs =
  config.rulepacks.paths.length > 0
    ? config.rulepacks.paths.map((p) => resolvePath(loaded, p))
    : [fileURLToPath(new URL("../../../rulepacks/footing-core", import.meta.url))];
const packs = await Promise.all(packDirs.map((d) => loadRulePackDir(d)));
checkTeamPacks(
  config.teams,
  packs.map((p) => p.manifest.metadata.id),
);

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
const info = versionInfo(footingVersion(), config.agent.client, config.agent.propose.owner);
// The CLI release (docs/deploy.md#the-cli-release): the Blob container the release uploads to, read with footing-id
// (Storage Blob Data Reader), or a folder locally (FOOTING_CLI_DIR). Neither: the page says there is no release.
const cliStore = cliStoreFromEnv(process.env, (account, container) =>
  blobCliStore({
    account,
    container,
    token: managedIdentityTokens(
      {
        secrets: envSecretStore(),
        http: fetchHttpClient(),
        clock: systemClock,
        log: { debug() {}, info() {}, warn: console.warn, error: console.error },
      },
      { resource: STORAGE_RESOURCE, clientId: process.env.FOOTING_ID_CLIENT_ID || process.env.AZURE_CLIENT_ID || null },
    ),
  }),
);
// Drafts (Phase 3): the proposal service submits and polls the runs of `agent.propose` and reads the repos with
// Footing's own connector access. No agent host (agent.client none): no Drafts.
async function proposals() {
  const secrets = envSecretStore();
  const log = {
    debug() {},
    info() {},
    warn: (m: string, d?: Record<string, unknown>) => console.warn(m, d ?? {}),
    error: (m: string, d?: Record<string, unknown>) => console.error(m, d ?? {}),
  };
  const client = await createAgentRunClient(config.agent.client, { secrets, clock: systemClock, log });
  const p = config.agent.propose;
  const service = createProposalService({
    store,
    client,
    access: connectorRepoAccess({ store, secrets, http: fetchHttpClient(), clock: systemClock, log }),
    packs,
    optedIn: draftsOptIn(
      config.teams,
      () => store.read.inventory(),
      (repoId) => store.tx((u) => u.claims.active(repoId)),
    ),
    settings: {
      owner: p.owner,
      agent: p.agent,
      persona: p.persona,
      publishPersona: p.publishPersona,
      branchPrefix: p.branchPrefix,
      timeoutSeconds: p.timeoutSeconds,
      perRepoDailyLimit: p.perRepoDailyLimit,
      expireDays: p.expireDays,
      requireOptIn: p.requireOptIn,
      concurrency: config.agent.concurrency.propose,
      prPollMinutes: p.prPollMinutes,
      rulePacks: config.agent.judge.rulePacks,
    },
    now: () => new Date(),
    log: (m, d) => console.warn(m, d),
  });
  // The poller: one pass at a time; a failed pass is logged and the next one tries again.
  setInterval(() => {
    service.tick().catch((err) => console.error("proposal poller failed", { error: String(err) }));
  }, p.pollSeconds * 1000);
  return service;
}

const proposalService = await proposals();
const ownershipService = createOwnershipService({
  store,
  teams: config.teams,
  proposals: proposalService,
  now: () => new Date(),
});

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
  cli: cliStore,
  proposals: proposalService,
  ownership: ownershipService,
});

const server = Bun.serve({
  port: config.server.port,
  hostname: config.server.hostname,
  // No hot reload: Bun's HMR bundle loads @tanstack/router-core out of order (a blank page in `bun run dev`/`demo`).
  development: process.env.NODE_ENV !== "production" ? { hmr: false, console: true } : false,
  routes: {
    "/api/*": app.fetch,
    "/healthz": app.fetch,
    "/v1/version": app.fetch,
    "/hooks/*": app.fetch,
    "/cli/download": app.fetch,
    "/*": web,
  },
  fetch: app.fetch,
});

console.log(`footing server on ${server.url} (store: ${database.description})`);

const schedule = startSchedule({
  ...config.schedule,
  runStep: (step) => runScheduledStep(step, { configPath: loaded.file ?? undefined, store }),
});
const scheduled = schedule !== null;
if (scheduled) console.log(`schedule: discover + assess every ${config.schedule.everyHours}h`);

// The platform dashboard (optional; never throws, not awaited): off without PLATFORM_STATUS_KEY and
// PLATFORM_DASHBOARD_IDS.
startPlatformStatus({
  info,
  packs: () => packs.length,
  agentClient: config.agent.client.kind,
  schedule: scheduled,
});

let stopping: Promise<void> | null = null;
const stop = () => {
  stopping ??= (async () => {
    await schedule?.stop();
    await server.stop();
    await database.close();
  })();
  return stopping;
};
process.once("SIGINT", () => void stop());
process.once("SIGTERM", () => void stop());
