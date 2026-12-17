#!/usr/bin/env bun
import { parseArgs } from "node:util";
import type { Store } from "@footing/ports";
import pkg from "../package.json" with { type: "json" };
import { type AssessOptions, assessRepos } from "./assess.ts";
import { assessPath, printOutcomes } from "./assess-local.ts";
import { discoverConnection, seedConnections } from "./discover.ts";
import {
  doctorCmd,
  judgeCmd,
  type LocalFlags,
  type LocalOverrides,
  loginCmd,
  proposeCmd,
  runToolsCmd,
} from "./local/commands.ts";
import { packPreviewCmd } from "./pack-preview.ts";
import { reportDetail, reportTable, teamDetail } from "./report.ts";
import { createRuntime, loadPacks, type Runtime } from "./runtime.ts";
import { updateCmd } from "./update.ts";

export const VERSION: string = pkg.version;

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
  footing pack preview <dir> [--team <id>]      evaluate a rule pack directory over the stored snapshots
                                                (no collect, no write): levels and per-check counts, for
                                                the repos of one team with --team

On this computer, with the GitHub Copilot CLI (no server, no cloud; any git checkout):
  footing judge <path> [--practice <topic>] [--rejudge]
                                                grade the checkout's last commit with the judge agent (up to
                                                3 runs at once; Ctrl-C stops them all); prints the report with
                                                the deterministic and judged checks; the results go to
                                                ~/.footing/runs/<repo>/ (or --out <dir>) and the local store
  footing propose <path> --practice <topic> [--notes <text>] [--patch <file>] [--push] [--pr] [--force]
                                                let the author agent make the practice's change on a new
                                                branch footing/<topic>-<id> (one commit, only the topic's
                                                proposalPaths; your checkout is not touched); --patch also
                                                writes it as a patch file; --push pushes it, --pr opens a
                                                draft PR (gh); some practices need --notes (codeowners: the
                                                default owner, e.g. --notes "Default owner: @org/team");
                                                --force: propose even when every check of the practice passes
  footing doctor [--live]                       check git, gh, the Copilot CLI and the docker runner
                                                (--live: one test prompt)
  footing login [--runner docker [--host <url>]]
                                                sign in to GitHub Copilot (the Copilot CLI's login; with
                                                --runner docker: a device-code login kept in a Docker volume)
  footing update [--url <footing address>]      compare with the version of a deployed Footing ($FOOTING_URL);
                                                its "Install the CLI" page (<address>/cli) installs a new one

Copilot runs from your own login; its inference is hosted by GitHub even when the agent works in a local
container: use these commands only on repositories your organization's Copilot policy allows.

Options:
  -c, --config <file>   config file (default: $FOOTING_CONFIG or ./footing.config.yaml)
      --db <file>       SQLite file (default: store.path from config, .data/footing.db)
      --runner <name>   judge/propose/login: where the agent works: worktree (default; a git worktree and
                        the Copilot CLI on this computer) or docker (a hardened local container, the
                        repository read-only); default: $FOOTING_RUNNER, else worktree
      --model <id>      judge/propose: the Copilot model (default: the Copilot CLI's)
      --copilot <path>  the Copilot CLI (default: $FOOTING_COPILOT, copilot on PATH, gh copilot)
      --agents <dir>    agent definitions from a checkout of the agents repository (default: built in)
      --shell           judge/propose: let the agent run any shell command (default: read-only commands)
      --keep            judge/propose: keep the run folder and the Copilot transcript
  -v, --verbose         log progress to stderr
  -V, --version
  -h, --help`;

export async function main(
  argv: string[],
  overrides?: Parameters<typeof createRuntime>[0]["overrides"],
  local?: LocalOverrides,
): Promise<number> {
  if (argv[0] === "__run-tools") return await runToolsCmd(argv[1]);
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
      practice: { type: "string" },
      runner: { type: "string" },
      model: { type: "string" },
      copilot: { type: "string" },
      agents: { type: "string" },
      out: { type: "string" },
      notes: { type: "string" },
      patch: { type: "string" },
      host: { type: "string" },
      shell: { type: "boolean" },
      keep: { type: "boolean" },
      push: { type: "boolean" },
      pr: { type: "boolean" },
      live: { type: "boolean" },
      url: { type: "string" },
      team: { type: "string" },
      verbose: { type: "boolean", short: "v" },
      version: { type: "boolean", short: "V" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, ...rest] = positionals;
  const print = local?.out ?? overrides?.out ?? console.log;
  if (values.version) {
    print(`footing ${VERSION}`);
    return 0;
  }
  if (values.help || !command) {
    print(USAGE);
    return values.help ? 0 : 2;
  }
  if (command === "update") {
    const url = values.url ?? process.env.FOOTING_URL;
    return await updateCmd({ version: VERSION, out: print, ...(url ? { url } : {}) });
  }
  if (["judge", "propose", "doctor", "login"].includes(command)) {
    const flags: LocalFlags = {
      ...values,
      ...(values.config ? { config: values.config } : {}),
    };
    const lo: LocalOverrides = { ...(overrides?.out ? { out: overrides.out } : {}), ...local };
    try {
      if (command === "doctor") return await doctorCmd(flags, lo);
      if (command === "login") return await loginCmd(flags, lo);
      const path = rest[0] ?? ".";
      return command === "judge" ? await judgeCmd(path, flags, lo) : await proposeCmd(path, flags, lo);
    } catch (err) {
      print(`footing ${command}: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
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
      case "pack":
        if (rest[0] !== "preview" || !rest[1]) {
          rt.out(`usage: footing pack preview <dir> [--team <id>]\n\n${USAGE}`);
          return 2;
        }
        return await packPreviewCmd(rt, rest[1], values.team);
      default:
        rt.out(`unknown command: ${command}\n\n${USAGE}`);
        return 2;
    }
  } finally {
    rt.store.close();
  }
}

/** Run one scheduled CLI step with the server-owned store instead of opening a second SQLite writer. */
export async function runScheduledStep(
  step: "discover" | "assess",
  opts: { configPath?: string; store: Store },
): Promise<number> {
  const rt = createRuntime({ configPath: opts.configPath, store: opts.store });
  return step === "discover" ? discoverCmd(rt) : assessCmd(rt, {});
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
  const r = await assessPath(rt, path, opts);
  for (const row of await rt.store.read.inventory({ connectionId: r.connectionId })) {
    rt.out(reportDetail(row));
    // Team packs (teams[].packs): the team's own view, after the canonical result.
    const team = await rt.store.tx(async (u) => {
      const latest = await u.assessments.latestByPack(row.repo.id, "policy");
      return Promise.all(latest.map(async (a) => ({ ...a, results: await u.assessments.results(a.id) })));
    });
    for (const a of team) rt.out(teamDetail(a));
  }
  return r.code;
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
