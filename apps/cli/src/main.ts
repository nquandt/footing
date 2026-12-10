#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { type AssessOptions, type AssessOutcome, assessRepos, summaryLine } from "./assess.ts";
import { connectionFromSeed, discoverConnection, seedConnections } from "./discover.ts";
import { reportDetail, reportTable } from "./report.ts";
import { createRuntime, loadPacks, type Runtime } from "./runtime.ts";

const USAGE = `footing: repo health, locally

Usage:
  footing discover [--connection <id>]          list repos from the configured connections into the store
  footing assess [--connection <id>] [--repo <key>] [--force] [--rejudge]
                                                collect facts and run the rule pack for discovered repos;
                                                unchanged repos are not collected again (--force: collect all);
                                                judgments come from the cache when the graded files did not
                                                change (--rejudge: skip the cache, start a judge run, cache
                                                the new judgments)
  footing assess <path> [--force] [--rejudge]   discover + assess one local checkout (no tokens needed)
  footing report [--json]                       print the inventory with the latest results

Options:
  -c, --config <file>   config file (default: $FOOTING_CONFIG or ./footing.config.yaml)
      --db <file>       SQLite file (default: store.path from config, .data/footing.db)
  -v, --verbose         log progress to stderr
  -h, --help`;

export async function main(
  argv: string[],
  overrides?: Parameters<typeof createRuntime>[0]["overrides"],
): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: "string", short: "c" },
      db: { type: "string" },
      connection: { type: "string" },
      repo: { type: "string" },
      force: { type: "boolean" },
      rejudge: { type: "boolean" },
      json: { type: "boolean" },
      verbose: { type: "boolean", short: "v" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, ...rest] = positionals;
  if (values.help || !command) {
    (overrides?.out ?? console.log)(USAGE);
    return values.help ? 0 : 2;
  }
  const rt = createRuntime({ configPath: values.config, dbPath: values.db, verbose: values.verbose, overrides });
  try {
    switch (command) {
      case "discover":
        return await discoverCmd(rt, values.connection);
      case "assess":
        return rest[0]
          ? await assessLocal(rt, rest[0], { force: values.force, rejudge: values.rejudge })
          : await assessCmd(rt, {
              connectionId: values.connection,
              repoKey: values.repo,
              force: values.force,
              rejudge: values.rejudge,
            });
      case "report":
        return await reportCmd(rt, Boolean(values.json));
      default:
        rt.out(`unknown command: ${command}\n\n${USAGE}`);
        return 2;
    }
  } finally {
    rt.store.close();
  }
}

async function discoverCmd(rt: Runtime, only?: string): Promise<number> {
  const connections = (await seedConnections(rt)).filter((c) => c.enabled && (!only || c.id === only));
  if (connections.length === 0) {
    rt.out(
      only
        ? `no enabled connection "${only}" in the config`
        : "no connections configured: add some to footing.config.yaml (see footing.config.example.yaml)",
    );
    return 1;
  }
  let failed = 0;
  for (const c of connections) {
    rt.log.info("discover", { connection: c.id });
    const r = await discoverConnection(rt, c);
    if (r.error) {
      failed++;
      rt.out(`${c.id}: discovery failed: ${r.error}`);
    } else {
      rt.out(
        `${c.id}: ${r.namespaces} namespace(s), ${r.repos} repo(s)${r.removed ? `, ${r.removed} no longer listed` : ""}`,
      );
    }
  }
  return failed ? 1 : 0;
}

function printOutcomes(rt: Runtime, outcomes: AssessOutcome[], elapsedMs: number): number {
  let failed = 0;
  for (const o of outcomes) {
    if (o.status === "deferred") rt.out(`${o.repoKey}: deferred until ${o.notBefore} (${o.error})`);
    else if (!o.ok) {
      failed++;
      rt.out(`${o.repoKey}: not assessed: ${o.error}`);
    }
    if (o.oversize) rt.out(`${o.repoKey}: over collect.maxRepoBytes: collected from the API, not a clone`);
    for (const p of o.problems) rt.log.warn("collect problem", { repo: o.repoKey, problem: p });
    rt.log.info("collect", {
      repo: o.repoKey,
      status: o.status,
      reason: o.reason,
      mode: o.mode,
      apiCalls: o.apiCalls,
      notModified: o.apiNotModified,
      gitRequests: o.gitRequests,
      bytes: o.bytesFetched,
      ms: o.durationMs,
    });
  }
  rt.out(`assessed ${outcomes.filter((o) => o.ok).length} of ${outcomes.length} repo(s)`);
  rt.out(summaryLine(outcomes, elapsedMs));
  return failed ? 1 : 0;
}

async function assessCmd(rt: Runtime, opts: AssessOptions): Promise<number> {
  const t0 = performance.now();
  const { connectionId } = opts;
  await seedConnections(rt);
  const packs = await loadPacks(rt);
  const outcomes = await assessRepos(rt, packs, opts);
  if (outcomes.length === 0) {
    rt.out("no repos to assess: run `footing discover` first, or `footing assess <path>` for a local checkout");
    return 1;
  }
  const code = printOutcomes(rt, outcomes, performance.now() - t0);
  rt.out(reportTable(await rt.store.read.inventory(connectionId ? { connectionId } : {})));
  return code;
}

async function assessLocal(rt: Runtime, path: string, opts: Pick<AssessOptions, "force" | "rejudge">): Promise<number> {
  const t0 = performance.now();
  const abs = resolve(path);
  const id = `local-${createHash("sha256").update(abs).digest("hex").slice(0, 8)}`;
  const connection = connectionFromSeed(rt, {
    id,
    kind: "local",
    role: "reader",
    enabled: true,
    config: { path: abs },
    credentialRef: null,
  });
  await rt.store.tx((u) => u.connections.upsert(connection));
  const d = await discoverConnection(rt, connection);
  if (d.error) {
    rt.out(`${abs}: ${d.error}`);
    return 1;
  }
  const packs = await loadPacks(rt);
  const code = printOutcomes(rt, await assessRepos(rt, packs, { ...opts, connectionId: id }), performance.now() - t0);
  for (const row of await rt.store.read.inventory({ connectionId: id })) rt.out(reportDetail(row));
  return code;
}

async function reportCmd(rt: Runtime, json: boolean): Promise<number> {
  const rows = await rt.store.read.inventory();
  rt.out(json ? JSON.stringify(rows, null, 2) : reportTable(rows));
  return 0;
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}
