import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentRunClient } from "@footing/agent-run-contract";
import type { JudgeService } from "@footing/agent-tasks";
import { checkTeamPacks, type LoadedConfig, loadConfig, resolvePath } from "@footing/config";
import { execGit, type LocalGit, localConnectorModule } from "@footing/connector-local";
import type { Connection } from "@footing/domain";
import { gitCliClient } from "@footing/git-cli";
import { budgetHttpClient, etagHttpClient, fetchHttpClient } from "@footing/http-fetch";
import type {
  Clock,
  Connector,
  ConnectorModule,
  GitClient,
  HttpClient,
  Logger,
  SecretStore,
  Store,
} from "@footing/ports";
import { systemClock } from "@footing/ports";
import type { RulePack } from "@footing/rules";
import { envSecretStore } from "@footing/secrets-env";
import { openSqliteStore } from "@footing/store-sqlite";
import { createAgentRunClient, createJudge } from "./judge.ts";
import { bundledPacks, type PackSource, packFromDir } from "./local/assets.ts";
import { connectorModules } from "./registry.ts";

export const DEFAULT_PACK_DIR = fileURLToPath(new URL("../../../rulepacks/footing-core", import.meta.url));

export interface Runtime {
  loaded: LoadedConfig;
  store: Store;
  secrets: SecretStore;
  /** Transport under every connection's budget (retries server errors; rate limits defer, not sleep). */
  http: HttpClient;
  git: GitClient;
  clock: Clock;
  log: Logger;
  out: (line: string) => void;
  /** ctx.http of one connection: ETags over the connection's budget over `http` (ADR-0019). */
  connectionHttp(connectionId: string): HttpClient;
  /** The judge of `agent` (one per process: its pool and run cap are shared by every repo assessed). */
  judge(): Promise<JudgeService>;
  /** The connector modules by kind; `local` asks git each question once in this runtime (one command). */
  connectorModules: Record<string, ConnectorModule<unknown>>;
}

/**
 * One answer per git question (folder and arguments) for the life of a runtime, that is one command: discover and
 * collect of a checkout ask the same, and `judge` and `propose` asked it already (one git process costs 100 ms or
 * more on a busy Windows computer).
 */
export function onceGit(git: LocalGit): LocalGit {
  const answers = new Map<string, ReturnType<LocalGit>>();
  return (cwd, args) => {
    const key = [resolve(cwd), ...args].join("\0");
    let answer = answers.get(key);
    if (!answer) {
      answer = git(cwd, args);
      answers.set(key, answer);
    }
    return answer;
  };
}

export function consoleLogger(verbose: boolean): Logger {
  const write = (level: string, msg: string, data?: Record<string, unknown>) =>
    process.stderr.write(`${level} ${msg}${data ? ` ${JSON.stringify(data)}` : ""}\n`);
  return {
    debug: (m, d) => verbose && write("debug", m, d),
    info: (m, d) => verbose && write("info", m, d),
    warn: (m, d) => write("warn", m, d),
    error: (m, d) => write("error", m, d),
  };
}

export function createRuntime(opts: {
  configPath?: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  dbPath?: string;
  store?: Store;
  verbose?: boolean;
  /**
   * `agentRunClient` replaces the client of `agent.client` (tests: the agent-run fake); `sleep` is the judge's wait
   * between polls (tests: a manual clock's sleep).
   */
  overrides?: Partial<Omit<Runtime, "loaded" | "store" | "connectionHttp" | "judge" | "connectorModules">> & {
    agentRunClient?: AgentRunClient | null;
    sleep?: (ms: number) => Promise<void>;
    /** The local connector's git (tests: a fake; `judge`, `propose`: the one `localRepo` asked, with its answers). */
    localGit?: LocalGit;
  };
}): Runtime {
  const loaded = loadConfig({ cwd: opts.cwd, env: opts.env, path: opts.configPath });
  const dbPath = opts.dbPath ?? resolvePath(loaded, loaded.config.store.path);
  const log = opts.overrides?.log ?? consoleLogger(Boolean(opts.verbose));
  const store = opts.store ?? openSqliteStore(dbPath);
  const clock = opts.overrides?.clock ?? systemClock;
  const http = opts.overrides?.http ?? fetchHttpClient({ log, retryRateLimited: false });
  const perConnection = new Map<string, HttpClient>();
  const { http: httpConfig, collect } = loaded.config;
  const secrets = opts.overrides?.secrets ?? envSecretStore();
  const agentRunClient = opts.overrides?.agentRunClient;
  let judge: Promise<JudgeService> | null = null;
  return {
    loaded,
    store,
    secrets,
    http,
    git: opts.overrides?.git ?? gitCliClient({ timeoutMs: collect.gitTimeoutSeconds * 1000, log }),
    clock,
    log,
    out: opts.overrides?.out ?? ((line) => process.stdout.write(`${line}\n`)),
    connectorModules: {
      ...connectorModules,
      local: localConnectorModule(opts.overrides?.localGit ?? onceGit(execGit)) as ConnectorModule<unknown>,
    },
    judge() {
      const sleep = opts.overrides?.sleep;
      judge ??= (
        agentRunClient !== undefined
          ? Promise.resolve(agentRunClient)
          : createAgentRunClient(loaded.config.agent.client, { secrets, clock, log })
      ).then((client) => createJudge(loaded.config.agent, { client, store, clock, log, sleep }));
      return judge;
    },
    connectionHttp(connectionId) {
      let c = perConnection.get(connectionId);
      if (!c) {
        const budget = budgetHttpClient(http, {
          headroom: httpConfig.headroom,
          maxConcurrent: httpConfig.maxConcurrent,
          maxPerMinute: httpConfig.maxPerMinute,
          clock,
          log,
        });
        c = httpConfig.etags ? etagHttpClient(budget, store.httpCache, { clock }) : budget;
        perConnection.set(connectionId, c);
      }
      return c;
    },
  };
}

/**
 * The rule packs with their files: `rulepacks.paths` of the config, else the bundled packs (from the checkout when
 * the CLI runs from source, else embedded in the binary).
 */
export function packSources(rt: Pick<Runtime, "loaded">): PackSource[] {
  const paths = rt.loaded.config.rulepacks.paths;
  if (paths.length > 0) return paths.map((p) => packFromDir(resolvePath(rt.loaded, p)));
  return existsSync(DEFAULT_PACK_DIR) ? [packFromDir(DEFAULT_PACK_DIR)] : bundledPacks();
}

/** The loaded packs; `teams[].packs` must name loaded packs and leave one canonical (checkTeamPacks). */
export async function loadPacks(rt: Runtime): Promise<RulePack[]> {
  const packs = packSources(rt).map((s) => s.pack);
  checkTeamPacks(
    rt.loaded.config.teams,
    packs.map((p) => p.manifest.metadata.id),
  );
  return packs;
}

/** `http` defaults to the connection's budgeted client; collect passes a per-job counting wrapper of it. */
export function createConnector(rt: Runtime, connection: Connection, http?: HttpClient): Connector {
  const module = rt.connectorModules[connection.kind];
  if (!module) throw new Error(`connection ${connection.id}: unknown connector kind "${connection.kind}"`);
  const parsed = module.configSchema.safeParse(connection.config);
  if (!parsed.success) {
    throw new Error(
      `connection ${connection.id}: invalid config: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  }
  return module.create(parsed.data, {
    connectionId: connection.id,
    credentialRef: connection.credentialRef,
    secrets: rt.secrets,
    http: http ?? rt.connectionHttp(connection.id),
    clock: rt.clock,
    log: rt.log,
  });
}
