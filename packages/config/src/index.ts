import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

// Deployment configuration, docs/specs/configuration.md: `footing.config.yaml` plus `FOOTING_<PATH>`
// env overrides (double underscore for nesting). Phase 0.5 knows the local-dev subset: sqlite store,
// env secrets, dev identity, in-process queue, and connections in the seed format of
// docs/specs/connectors.md#connection-config.

export const ConnectionSeed = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "lowercase letters, digits and dashes"),
  kind: z.string(),
  role: z.enum(["reader", "contributor"]).default("reader"),
  displayName: z.string().optional(),
  enabled: z.boolean().default(true),
  config: z.record(z.string(), z.unknown()).default({}),
  /** `env:NAME`, or `kv://name` (resolved from `$NAME` upper-cased by secrets-env). null = connector default. */
  credentialRef: z.string().nullable().default(null),
});
export type ConnectionSeed = z.infer<typeof ConnectionSeed>;

export const DevUser = z.object({
  userId: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/),
  displayName: z.string(),
  upn: z.string().optional(),
  roles: z.array(z.enum(["viewer", "contributor", "admin", "rule-author"])).default(["viewer", "contributor"]),
  /** Team ids this mock user belongs to. */
  teams: z.array(z.string()).default([]),
});
export type DevUser = z.infer<typeof DevUser>;

export const TeamConfig = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "lowercase letters, digits and dashes"),
  name: z.string(),
  /** CODEOWNERS handles that mean this team, e.g. `@contoso/payments` (declared ownership). */
  owners: z.array(z.string()).default([]),
  /** Repo keys owned by the team besides CODEOWNERS, `*` as a wildcard: `azure-devops:dev.azure.com/contoso/Payments/*`. */
  repos: z.array(z.string()).default([]),
  /** Entra group object ids or names whose members are in the team (deployments). */
  groups: z.array(z.string()).default([]),
  /** The level the team works toward. A presentation setting: it never changes a repo's score (ADR-0015). */
  targetLevel: z.number().int().min(1).default(1),
  contacts: z.array(z.string()).default([]),
  /**
   * The team opts in to drafts (Phase 3): its engineers may start a Draft on the team's repos. With
   * `agent.propose.requireOptIn` (the default), a repo no opted-in team owns gets no Draft button.
   */
  drafts: z.boolean().default(false),
  /**
   * Rule pack ids (from `rulepacks.paths`) that make the team's own view (ADR-0020 decision 6): Footing evaluates them
   * only for the team's repos, as a `policy` evaluation that never changes the canonical score (ADR-0015). A pack a
   * team names is not canonical.
   */
  packs: z.array(z.string().min(1)).default([]),
});
export type TeamConfig = z.infer<typeof TeamConfig>;

/** The ids of the packs that some team names: team packs, never canonical (ADR-0020 decision 6). */
export function teamPackIds(teams: TeamConfig[]): Set<string> {
  return new Set(teams.flatMap((t) => t.packs));
}

/**
 * Checks `teams[].packs` against the loaded packs: every id must be loaded, and at least one pack must stay canonical.
 * Throws a ConfigError with every problem.
 */
export function checkTeamPacks(teams: TeamConfig[], loadedPackIds: string[]): void {
  const loaded = new Set(loadedPackIds);
  const problems: string[] = [];
  for (const t of teams)
    for (const p of t.packs)
      if (!loaded.has(p)) problems.push(`team ${t.id}: pack ${p} is not loaded (add its directory to rulepacks.paths)`);
  const team = teamPackIds(teams);
  if (loadedPackIds.length > 0 && loadedPackIds.every((p) => team.has(p))) {
    problems.push("every loaded pack is a team pack: keep at least one canonical pack (for example footing-core)");
  }
  if (problems.length > 0) throw new ConfigError(problems.join("; "));
}

/** A team key pattern as a regex: `*` spans any characters, the rest is literal, case-insensitive. */
export function patternToRegex(pattern: string): RegExp {
  const esc = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${esc}$`, "i");
}

/**
 * The teams that own a repo (docs/specs/ownership.md, first cut): its CODEOWNERS default owners name one of the team's
 * handles (declared), or its key matches one of the team's repo patterns (configured).
 */
export function teamMatcher(
  teams: TeamConfig[],
): (item: { key: string; codeowners?: { path?: string | null; defaultOwners?: string[] | null } | null }) => string[] {
  const compiled = teams.map((t) => ({
    id: t.id,
    owners: new Set(t.owners.map((o) => o.toLowerCase())),
    patterns: t.repos.map(patternToRegex),
  }));
  return (item) =>
    compiled
      .filter(
        (t) =>
          (item.codeowners?.defaultOwners ?? []).some((o) => t.owners.has(o.toLowerCase())) ||
          t.patterns.some((re) => re.test(item.key)),
      )
      .map((t) => t.id);
}

/**
 * The host of the Agent Run API Footing submits its runs to (docs/specs/agent-tasks.md#port): Agent Plane's
 * `/v1/runs` (build plan F3.1), or a local host. `none`: no host; judged checks read `unknown`. Footing makes no
 * direct model call: the agent definition on the host picks the model (GitHub Copilot through Sand).
 */
export const AgentClientConfig = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }),
  z.object({
    kind: z.literal("http"),
    /** e.g. `https://agentplane.example.com` (the `/v1/...` paths are added). */
    baseUrl: z.url(),
    auth: z.discriminatedUnion("type", [
      z.object({
        type: z.literal("managed-identity"),
        /** The managed identity's client ID (GUID) or a ref (e.g. `env:FOOTING_AGENT_PLANE_CLIENT_ID`); null = system-assigned. */
        clientId: z.string().nullable().default(null),
        /** Agent Plane's app ID URI (the token audience), e.g. `api://agentplane`. */
        audience: z.string().min(1),
      }),
      /** A local host: a key sent as a bearer token, from `env:NAME` or `kv://name`. */
      z.object({ type: z.literal("api-key"), secretRef: z.string().min(1) }),
      /** A local host with no auth. */
      z.object({ type: z.literal("none") }),
    ]),
  }),
]);
export type AgentClientConfig = z.infer<typeof AgentClientConfig>;

export const FootingConfig = z.object({
  server: z
    .object({
      port: z.coerce.number().int().min(0).max(65535).default(8080),
      hostname: z.string().default("127.0.0.1"),
    })
    .prefault({}),
  store: z
    .object({ kind: z.literal("sqlite").default("sqlite"), path: z.string().default(".data/footing.db") })
    .prefault({}),
  secrets: z.object({ kind: z.literal("env").default("env") }).prefault({}),
  queue: z
    .object({
      kind: z.literal("inprocess").default("inprocess"),
      concurrency: z.coerce.number().int().min(1).default(4),
    })
    .prefault({}),
  identity: z
    .object({
      /** dev: a fixed or mock user (local only); easyauth: Container Apps authentication (Entra) in a deployment. */
      kind: z.enum(["dev", "easyauth"]).default("dev"),
      /**
       * easyauth: people who get the admin role, by Entra object id. Deprecated: a UPN (an entry with `@`) still works
       * in this release, with a startup warning.
       */
      admins: z.array(z.string()).default([]),
      /** easyauth: Entra group ids whose members get the admin role. */
      adminGroups: z.array(z.string()).default([]),
      /**
       * easyauth: who may use Footing besides the sign-in app's app roles (Footing.Viewer, Footing.Contributor,
       * Footing.Admin). People by Entra object id and members of Entra groups get viewer and contributor.
       */
      allowedPrincipals: z.array(z.string()).default([]),
      allowedGroups: z.array(z.string()).default([]),
      /**
       * easyauth: every person signed in to the tenant gets viewer and contributor (the behaviour of 0.2.0 and earlier). Off
       * by default. App-only tokens never get a role.
       */
      allowAnyTenantUser: z.boolean().default(false),
      user: z.object({ userId: z.string(), upn: z.string(), displayName: z.string() }).partial().default({}),
      /**
       * Mock users for local dev: pick one in the web app's header to see Footing as that person. They all
       * read with your own connections; `teams` and `roles` only change what the web app shows them.
       */
      users: z.array(DevUser).default([]),
    })
    .prefault({}),
  /**
   * Teams (docs/specs/ownership.md): who owns which repos, and the level the team is working toward.
   * Config as code for now; membership comes from Entra groups in a deployment and from `identity.users`
   * in local dev.
   */
  teams: z.array(TeamConfig).default([]),
  rulepacks: z
    .object({
      /** Pack directories; default: the repo's `rulepacks/footing-core`. */
      paths: z.array(z.string()).default([]),
    })
    .prefault({}),
  /**
   * Discover and assess on a timer inside the server (a deployment has no other scheduler). Each run is the
   * CLI in a child process, so it writes to the same SQLite file the way a local run does. 0 turns it off.
   */
  schedule: z
    .object({
      everyHours: z.coerce.number().min(0).default(0),
      /** Wait this long after start before the first run, so a restart doesn't collect at once. */
      firstAfterMinutes: z.coerce.number().min(0).default(5),
    })
    .prefault({}),
  /** How `collect` reads repo content (ADR-0019). */
  collect: z
    .object({
      /** clone: a shallow, blob-limited clone per repo; api: the REST content path (tree + file reads). */
      mode: z.enum(["clone", "api"]).default("clone"),
      /** Files over this size are listed but not fetched (`--filter=blob:limit`). */
      blobLimitBytes: z.coerce
        .number()
        .int()
        .positive()
        .default(512 * 1024),
      /** A repo larger than this (size from discovery) is collected from the API, and reported. */
      maxRepoBytes: z.coerce
        .number()
        .int()
        .positive()
        .default(2 * 1024 ** 3),
      /** Clones in flight at once per connection. */
      concurrentClones: z.coerce.number().int().min(1).default(4),
      /** Re-collect an unchanged repo after this many days; spread over the period by repo. */
      refreshDays: z.coerce.number().positive().default(7),
      /** Timeout for one git command. */
      gitTimeoutSeconds: z.coerce.number().int().positive().default(600),
    })
    .prefault({}),
  /** ctx.http: the per-connection request budget and conditional requests (ADR-0019 decisions 4 and 5). */
  http: z
    .object({
      /** Share of the platform rate limit kept for the server and pull requests. */
      headroom: z.coerce.number().min(0).max(0.9).default(0.2),
      maxConcurrent: z.coerce.number().int().min(1).default(20),
      maxPerMinute: z.coerce.number().int().min(1).default(600),
      /** Send If-None-Match with cached ETags; serve the cached body on 304. */
      etags: z.boolean().default(true),
    })
    .prefault({}),
  /** Agent work Footing owns (docs/specs/configuration.md). */
  agent: z
    .object({
      client: AgentClientConfig.default({ kind: "none" }),
      /** The judge: an agent run per grading (docs/specs/agent-tasks.md#judge-footing-judge). */
      judge: z
        .object({
          /**
           * The agent on the host (platform ADR 0013) and its run persona: read only. The run's typed input is
           * `{ rulePackId, rulePackRepo, rulePackRef, repoUrl, branch, ref }`; the agent clones the repo at `ref` with
           * its own identity.
           */
          agent: z.string().min(1).default("footing"),
          persona: z.string().min(1).default("reader"),
          /**
           * Where the agent reads a rule pack (docs/specs/agent-tasks.md#judge-footing-judge). Footing sends both in the
           * run's typed input (`rulePackRepo`, `rulePackRef`), so the persona names no repository. `repo`: the https URL
           * of the repository that holds `rulepacks/<id>/`; required with `agent.client`. `tag`: the tag of a pack
           * version, with `{id}` and `{version}`.
           */
          rulePacks: z
            .object({
              repo: z.url({ protocol: /^https$/ }).optional(),
              tag: z
                .string()
                .min(1)
                .max(200)
                .refine((t) => t.includes("{id}") && t.includes("{version}"), "the tag must hold {id} and {version}")
                .default("rulepacks/{id}/v{version}"),
            })
            .prefault({}),
          /** `limits.timeoutSeconds` of a run (the host ends it `timed_out`). */
          timeoutSeconds: z.coerce.number().int().min(1).max(86_400).default(600),
          /**
           * A run not ended by its `deadlineAt` (created + timeout) plus this many seconds is stale: Footing stops
           * waiting, leaves the run as it is (it is not cancelled), and the checks read `unknown` (`judge_stale`)
           * until the next assessment. Agent Plane ends a run at its deadline, so a stale run means a broken host.
           */
          staleMarginSeconds: z.coerce.number().int().min(0).max(86_400).default(600),
          /**
           * Run webhooks (optional; docs/specs/agent-tasks.md#webhooks). Without it the judge polls (long poll, then
           * `Retry-After`). With it each run carries `callback.url`. Agent Plane calls with an app-only Entra token
           * from its managed identity; Easy Auth validates it and the server checks the caller again (`allowedCallers`,
           * `role`), verifies the Standard Webhooks signature when `secretRef` is set, drops repeats by `webhook-id`,
           * reads the run from Agent Plane, and keeps a signal the waiting judge reads to poll at once. Polling stays
           * the fallback (`fallbackPollSeconds`).
           */
          callback: z
            .object({
              /** Footing's `/hooks/agent-runs`, https on port 443, on a host registered with Agent Plane. */
              url: z.url({ protocol: /^https$/ }),
              /**
               * Client ids (app ids) that may call the hook: Agent Plane's managed identity. Required with
               * `identity.kind: easyauth`; the caller's `azp`/`appid` in Easy Auth's principal must be one of them.
               */
              allowedCallers: z.array(z.string().min(1)).default([]),
              /** The app role on Footing's app registration the caller must hold (assigned to Agent Plane's MI). */
              role: z.string().min(1).default("Footing.Webhook"),
              /**
               * Optional: the `whsec_...` signing secret Agent Plane gave for this callback host, a ref (`env:`,
               * `kv:`). Set: each delivery's Standard Webhooks signature is checked too. Absent: the Entra token is
               * the authentication.
               */
              secretRef: z
                .string()
                .regex(/^(env|kv):/, "a secret ref: env:NAME or kv:NAME")
                .optional(),
              /** With webhooks on: the poll that runs anyway, in case a delivery is lost. */
              fallbackPollSeconds: z.coerce.number().int().min(30).max(3600).default(300),
              /** How often the waiting judge looks for a new signal in the store. */
              checkSeconds: z.coerce.number().int().min(1).max(300).default(10),
            })
            .optional(),
          /**
           * Runs per UTC day (every run submitted counts); new gradings read `unknown` (`run_cap_reached`) until the
           * next day. A count, not dollars: GitHub Copilot inference has no per-call USD price. 0 = no cap.
           */
          dailyRunCap: z.coerce.number().int().min(0).default(500),
        })
        .prefault({}),
      /**
       * Drafts (Propose): a Draft an engineer starts and its apply (docs/specs/agent-tasks.md#propose-footing-proposer).
       * Two runs of the agent: `persona` drafts the change (Git read; the file texts come back in its output), and
       * `publishPersona` pushes the approved files on a new branch and opens a draft pull request.
       */
      propose: z
        .object({
          /**
           * Whose work a Draft is: `on-behalf-of` the engineer who starts it (default; their Sand context, their
           * inference, their Git login and pull request; ADR-0018 amendment 2026-12-11), or `service` (the agent's own
           * work, for a deployment that chooses it). A team agent is a later owner; nothing here assumes a person.
           */
          owner: z.enum(["on-behalf-of", "service"]).default("on-behalf-of"),
          agent: z.string().min(1).default("footing"),
          persona: z.string().min(1).default("author"),
          publishPersona: z.string().min(1).default("publish"),
          /**
           * Branches the publish persona may push (Agent Plane's session policy for the agent: `agent/<agent>/`).
           * Footing names the branch `<branchPrefix><topic>/<short id>`.
           */
          branchPrefix: z
            .string()
            .regex(/^[a-z0-9][a-z0-9/_.-]*\/$/, "a branch prefix ending with /")
            .default("agent/footing/"),
          /** `limits.timeoutSeconds` of a draft or apply run. */
          timeoutSeconds: z.coerce.number().int().min(60).max(86_400).default(3600),
          /** Drafts per repository per UTC day (every draft started counts). */
          perRepoDailyLimit: z.coerce.number().int().min(1).default(10),
          /** A proposal not applied expires after this many days. */
          expireDays: z.coerce.number().int().min(1).max(90).default(14),
          /** Only repos of a team with `drafts: true` get drafts (team opt-in). */
          requireOptIn: z.boolean().default(true),
          /** How often the server looks at runs in flight and open pull requests. */
          pollSeconds: z.coerce.number().int().min(1).max(300).default(2),
          /** How often an open pull request is read for merged or closed. */
          prPollMinutes: z.coerce.number().int().min(1).max(1440).default(15),
        })
        .prefault({}),
      /** Judge runs in flight at once (a pool in the assess process); Propose runs in flight (the server). */
      concurrency: z
        .object({
          judge: z.coerce.number().int().min(1).default(10),
          propose: z.coerce.number().int().min(1).default(5),
        })
        .prefault({}),
    })
    .prefault({}),
  connections: z.array(ConnectionSeed).default([]),
});
export type FootingConfig = z.infer<typeof FootingConfig>;

export interface LoadedConfig {
  config: FootingConfig;
  /** File the config came from, or null when only defaults/env were used. */
  file: string | null;
  /** Directory relative paths are resolved against. */
  baseDir: string;
}

const camel = (s: string) => s.toLowerCase().replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

/** `FOOTING_SERVER__PORT=9090` → `{ server: { port: 9090 } }`. Values parse as JSON when they can. */
export function envOverrides(env: Record<string, string | undefined>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, raw] of Object.entries(env)) {
    if (!name.startsWith("FOOTING_") || raw === undefined || name === "FOOTING_CONFIG") continue;
    const parts = name.slice("FOOTING_".length).split("__").map(camel);
    let value: unknown = raw;
    try {
      value = JSON.parse(raw);
    } catch {
      // plain string
    }
    let cur = out;
    parts.forEach((p, i) => {
      if (i === parts.length - 1) cur[p] = value;
      else {
        cur[p] = typeof cur[p] === "object" && cur[p] !== null ? cur[p] : {};
        cur = cur[p] as Record<string, unknown>;
      }
    });
  }
  return out;
}

function merge(a: unknown, b: unknown): unknown {
  if (
    typeof a !== "object" ||
    a === null ||
    Array.isArray(a) ||
    typeof b !== "object" ||
    b === null ||
    Array.isArray(b)
  )
    return b;
  const out: Record<string, unknown> = { ...(a as Record<string, unknown>) };
  for (const [k, v] of Object.entries(b)) out[k] = merge(out[k], v);
  return out;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

/**
 * Loads config: explicit path, else `$FOOTING_CONFIG`, else `./footing.config.yaml` when present.
 * Validates with zod and fails fast.
 */
export function loadConfig(
  opts: { path?: string; cwd?: string; env?: Record<string, string | undefined> } = {},
): LoadedConfig {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const candidate =
    opts.path ?? env.FOOTING_CONFIG ?? (existsSync(resolve(cwd, "footing.config.yaml")) ? "footing.config.yaml" : null);
  let raw: unknown = {};
  let file: string | null = null;
  if (candidate) {
    file = resolve(cwd, candidate);
    if (!existsSync(file)) throw new ConfigError(`config file not found: ${file}`);
    raw = parseYaml(readFileSync(file, "utf8")) ?? {};
  }
  const parsed = FootingConfig.safeParse(merge(raw, envOverrides(env)));
  if (!parsed.success) {
    throw new ConfigError(
      `invalid config${file ? ` in ${file}` : ""}:\n${parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n")}`,
    );
  }
  const teamIds = new Set<string>();
  for (const t of parsed.data.teams) {
    if (teamIds.has(t.id)) throw new ConfigError(`duplicate team id: ${t.id}`);
    teamIds.add(t.id);
  }
  for (const u of parsed.data.identity.users)
    for (const t of u.teams) if (!teamIds.has(t)) throw new ConfigError(`user ${u.userId}: unknown team ${t}`);
  if (parsed.data.agent.client.kind !== "none" && !parsed.data.agent.judge.rulePacks.repo) {
    throw new ConfigError(
      "agent.judge.rulePacks.repo: with agent.client, give the https URL of the repository that holds the rule packs (the judge reads rulepacks/<id>/ there at the tag agent.judge.rulePacks.tag)",
    );
  }
  const callback = parsed.data.agent.judge.callback;
  if (callback && parsed.data.identity.kind === "easyauth" && callback.allowedCallers.length === 0) {
    throw new ConfigError(
      "agent.judge.callback.allowedCallers: with identity.kind easyauth, list the client ids that may call the hook (Agent Plane's managed identity)",
    );
  }
  const ids = new Set<string>();
  for (const c of parsed.data.connections) {
    if (ids.has(c.id)) throw new ConfigError(`duplicate connection id: ${c.id}`);
    ids.add(c.id);
  }
  return { config: parsed.data, file, baseDir: file ? dirname(file) : cwd };
}

export function resolvePath(loaded: LoadedConfig, p: string): string {
  return isAbsolute(p) ? p : resolve(loaded.baseDir, p);
}
