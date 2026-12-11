import type {
  CloneSpec,
  Connector,
  ConnectorContext,
  ConnectorModule,
  FactInput,
  NamespaceDescriptor,
  NamespaceRef,
  RepoDescriptor,
  RepoRef,
  TreeEntry,
} from "@footing/ports";
import { ConnectorError } from "@footing/ports";
import { z } from "zod";
import {
  type AppSigner,
  type AppTokenSource,
  forgetInstallationToken,
  installationToken,
  keyVaultSigner,
  managedIdentityToken,
  pemSigner,
} from "./app-auth.ts";

export {
  type AppSigner,
  appJwt,
  clearInstallationTokenCache,
  JWT_SECONDS,
  JWT_SKEW_SECONDS,
  parseKeyVaultKeyId,
  pemSigner,
  RENEW_AHEAD_MS,
} from "./app-auth.ts";

// GitHub connector, docs/specs/connectors.md#github-connector-packagesconnectorsgithub.
// `repos.list` + `content.read` over REST, `clone` (ADR-0019), and `pulls.read` (the state of Footing's draft PRs). Auth: a GitHub App installation (`auth.type: app`,
// the read-only "Footing Reader" of ADR-0013; its key stays in Key Vault), or a token (`pat`, local use).
// GraphQL discovery and the other capabilities come in Phase 1.

export const VERSION = "0.1.0";

/** A literal value, or a ref resolved through the secret store (`env:NAME`, `kv://name`). */
const Setting = z.union([z.string().min(1), z.number().int().positive()]).transform(String);

/**
 * GitHub App auth: the connector reads as an installation of the App. `appId`, `key` and `installationId` are
 * literals or refs (`env:NAME`), so a deployment can pass them in its environment.
 */
const AppAuth = z.object({
  type: z.literal("app"),
  /** The App ID (a number) or its client ID (`Iv…`). */
  appId: Setting,
  /**
   * The private key: `keyvault:https://<vault>.vault.azure.net/keys/<name>[/<version>]` (a non-exportable key; Key
   * Vault signs), or a ref to a PEM (local dev). A ref may also hold a `keyvault:` value. Default: the connection's
   * credentialRef.
   */
  key: z.string().min(1).optional(),
  /** The installation to use. Default: the App's installation on the configured org or user. */
  installationId: Setting.optional(),
  /** The client id of the user-assigned managed identity that may sign with the Key Vault key. Default: `env:AZURE_CLIENT_ID`. */
  identityClientId: z.string().min(1).optional(),
  /**
   * When `appId` resolves to nothing (the deployment has no App settings yet), read with the token at credentialRef
   * (default `env:GITHUB_TOKEN`) instead. A transition aid; leave it off once the App is set up.
   */
  fallbackToPat: z.boolean().default(false),
});

export const GitHubConfig = z
  .object({
    host: z.string().default("github.com"),
    /** Defaults to https://api.github.com for github.com, https://<host>/api/v3 otherwise (GHES). */
    apiUrl: z.url().optional(),
    /** List the repos of an organization… */
    org: z.string().min(1).optional(),
    /** …or of a user account (with the user's own token this includes their private repos). */
    user: z.string().min(1).optional(),
    auth: z
      .discriminatedUnion("type", [
        z.object({ type: z.literal("pat") }),
        z.object({ type: z.literal("none") }),
        AppAuth,
      ])
      .default({ type: "pat" }),
  })
  .refine((c) => Boolean(c.org) !== Boolean(c.user), { message: "set exactly one of org or user" });
export type GitHubConfig = z.infer<typeof GitHubConfig>;

export const DEFAULT_CREDENTIAL_REF = "env:GITHUB_TOKEN";

export function apiUrlOf(config: GitHubConfig): string {
  if (config.apiUrl) return config.apiUrl.replace(/\/+$/, "");
  return config.host === "github.com" ? "https://api.github.com" : `https://${config.host}/api/v3`;
}

interface GhRepo {
  node_id: string;
  name: string;
  full_name: string;
  html_url: string;
  default_branch?: string | null;
  archived?: boolean;
  disabled?: boolean;
  fork?: boolean;
  private?: boolean;
  visibility?: string;
  created_at?: string | null;
  pushed_at?: string | null;
  size?: number;
}

function toDescriptor(r: GhRepo): RepoDescriptor {
  const visibility =
    r.visibility === "public" || r.visibility === "private" || r.visibility === "internal"
      ? r.visibility
      : r.private
        ? "private"
        : "public";
  return {
    externalId: r.node_id,
    name: r.name,
    path: r.full_name,
    url: r.html_url,
    defaultBranch: r.default_branch ?? null,
    archived: r.archived ?? false,
    disabled: r.disabled ?? false,
    fork: r.fork ?? false,
    visibility,
    createdAt: r.created_at ?? null,
    pushedAt: r.pushed_at ?? null,
    sizeKb: r.size ?? null,
  };
}

function nextLink(res: Response): string | null {
  const link = res.headers.get("link");
  if (!link) return null;
  for (const part of link.split(",")) {
    const m = /<([^>]+)>\s*;\s*rel="next"/.exec(part);
    if (m) return m[1] as string;
  }
  return null;
}

const encodePath = (p: string) => p.split("/").map(encodeURIComponent).join("/");

/** Test seams: a signer in place of the configured key. */
export interface GitHubConnectorDeps {
  signer?: AppSigner;
}

const isRef = (v: string) => /^(env|kv):/.test(v);

export function createGitHubConnector(
  config: GitHubConfig,
  ctx: ConnectorContext,
  deps: GitHubConnectorDeps = {},
): Connector {
  const api = apiUrlOf(config);
  const credentialRef = ctx.credentialRef ?? DEFAULT_CREDENTIAL_REF;
  const resolve = async (v: string): Promise<string | null> => (isRef(v) ? ctx.secrets.get(v) : v);

  let pat: Promise<string | null> | undefined;
  async function patToken(): Promise<string> {
    pat ??= ctx.secrets.get(credentialRef);
    const t = await pat;
    if (!t) throw new ConnectorError(`no GitHub token: set ${credentialRef}`);
    return t;
  }

  // The App's token source, or null when `fallbackToPat` applies (no App settings).
  let source: Promise<AppTokenSource | null> | undefined;
  function appSource(): Promise<AppTokenSource | null> {
    const auth = config.auth;
    if (auth.type !== "app") return Promise.resolve(null);
    source ??= (async () => {
      const appId = await resolve(auth.appId);
      if (!appId) {
        if (auth.fallbackToPat) {
          ctx.log.warn("github: no GitHub App id; reading with the token at credentialRef", {
            connectionId: ctx.connectionId,
          });
          return null;
        }
        throw new ConnectorError(`no GitHub App id: set ${auth.appId}`);
      }
      const keyRef = auth.key ?? ctx.credentialRef;
      let signer = deps.signer;
      let keySource = keyRef ?? "injected";
      if (!signer) {
        if (!keyRef) throw new ConnectorError("no GitHub App key: set auth.key or credentialRef");
        const keyValue = keyRef.startsWith("keyvault:") ? keyRef : await ctx.secrets.get(keyRef);
        if (!keyValue) throw new ConnectorError(`no GitHub App key: set ${keyRef}`);
        if (keyValue.startsWith("keyvault:")) {
          keySource = keyValue;
          const clientId = await resolve(auth.identityClientId ?? "env:AZURE_CLIENT_ID");
          signer = keyVaultSigner(keyValue.slice("keyvault:".length), ctx, managedIdentityToken(ctx, clientId));
        } else {
          signer = pemSigner(keyValue);
        }
      }
      const installationId = auth.installationId ? await resolve(auth.installationId) : null;
      const owner = config.org
        ? { kind: "org" as const, login: config.org }
        : { kind: "user" as const, login: config.user as string };
      return { api, appId, signer, installationId: installationId || null, owner, keySource };
    })();
    source.catch(() => {
      source = undefined;
    });
    return source;
  }

  /** The token to read with, its expiry (ms; null for a PAT) and its App source (null for a PAT). */
  async function credential(): Promise<{ token: string; expiresAt: number | null; app: AppTokenSource | null } | null> {
    if (config.auth.type === "none") return null;
    const app = await appSource();
    if (!app) return { token: await patToken(), expiresAt: null, app: null };
    const t = await installationToken(app, ctx);
    return { token: t.token, expiresAt: t.expiresAt, app };
  }

  const usesApp = async () => (await appSource()) !== null;

  async function get(
    url: string,
    opts: { accept?: string; allow?: number[] } = {},
    retried = false,
  ): Promise<Response> {
    const full = url.startsWith("http") ? url : `${api}${url}`;
    const cred = await credential();
    const headers: Record<string, string> = {
      Accept: opts.accept ?? "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "footing",
    };
    if (cred) headers.Authorization = `Bearer ${cred.token}`;
    const res = await ctx.http.fetch(full, { headers });
    if (res.status === 401 && cred?.app && !retried) {
      // The installation token stopped early (installation removed, token revoked): get a new one, once.
      await res.body?.cancel();
      await forgetInstallationToken(cred.app, cred.token);
      return get(url, opts, true);
    }
    if (!res.ok && !(opts.allow ?? []).includes(res.status)) {
      const body = await res.text().catch(() => "");
      throw new ConnectorError(
        `GitHub ${res.status} for GET ${new URL(full).pathname}: ${body.slice(0, 200)}`,
        res.status,
        full,
      );
    }
    return res;
  }

  async function* paged<T>(url: string, items: (body: unknown) => T[] = (b) => b as T[]): AsyncIterable<T> {
    let next: string | null = url;
    while (next) {
      const res = await get(next);
      for (const item of items(await res.json())) yield item;
      next = nextLink(res);
    }
  }

  let viewer: Promise<string | null> | undefined;
  const viewerLogin = () => {
    viewer ??=
      config.auth.type === "none"
        ? Promise.resolve(null)
        : get("/user").then(async (r) => ((await r.json()) as { login: string }).login);
    return viewer;
  };

  return {
    connectionId: ctx.connectionId,

    async *discoverNamespaces(): AsyncIterable<NamespaceDescriptor> {
      if (config.org) {
        const org = (await (await get(`/orgs/${encodeURIComponent(config.org)}`)).json()) as {
          login: string;
          node_id: string;
        };
        yield { kind: "org", path: org.login, externalId: org.node_id };
      } else {
        const user = (await (await get(`/users/${encodeURIComponent(config.user as string)}`)).json()) as {
          login: string;
          node_id: string;
        };
        yield { kind: "user", path: user.login, externalId: user.node_id };
      }
    },

    async *listRepositories(ns: NamespaceRef): AsyncIterable<RepoDescriptor> {
      if (await usesApp()) {
        // The repositories the App is installed on: exactly the selection, never other public repos.
        const prefix = `${ns.path.toLowerCase()}/`;
        const listed = paged<GhRepo>(
          "/installation/repositories?per_page=100",
          (b) => (b as { repositories?: GhRepo[] }).repositories ?? [],
        );
        for await (const r of listed) if (r.full_name.toLowerCase().startsWith(prefix)) yield toDescriptor(r);
        return;
      }
      let url: string;
      if (ns.kind === "org") {
        url = `/orgs/${encodeURIComponent(ns.path)}/repos?type=all&per_page=100`;
      } else if ((await viewerLogin())?.toLowerCase() === ns.path.toLowerCase()) {
        // The token's own account: includes private repos.
        url = "/user/repos?affiliation=owner&per_page=100";
      } else {
        url = `/users/${encodeURIComponent(ns.path)}/repos?type=owner&per_page=100`;
      }
      for await (const r of paged<GhRepo>(url)) yield toDescriptor(r);
    },

    content: {
      async tree(repo: RepoRef, ref: string): Promise<TreeEntry[]> {
        const res = await get(`/repos/${repo.path}/git/trees/${encodePath(ref)}?recursive=1`, { allow: [404, 409] });
        if (res.status === 409 || res.status === 404) return []; // empty repository / no such ref
        const body = (await res.json()) as {
          truncated: boolean;
          tree: Array<{ path: string; type: string; size?: number; sha: string; mode?: string }>;
        };
        if (body.truncated) throw new ConnectorError(`tree of ${repo.key} is truncated; needs the clone capability`);
        return body.tree
          .filter((e) => e.type === "blob" || e.type === "tree")
          .map((e) => ({
            path: e.path,
            type: e.type as "blob" | "tree",
            size: e.size,
            sha: e.sha,
            ...(e.mode ? { mode: e.mode } : {}),
          }));
      },
      async read(repo: RepoRef, ref: string, path: string): Promise<Uint8Array | null> {
        const res = await get(`/repos/${repo.path}/contents/${encodePath(path)}?ref=${encodeURIComponent(ref)}`, {
          accept: "application/vnd.github.raw+json",
          allow: [404],
        });
        if (res.status === 404) return null;
        return new Uint8Array(await res.arrayBuffer());
      },
    },

    pulls: {
      async state(repo: RepoRef, number: number) {
        const res = await get(`/repos/${repo.path}/pulls/${number}`, { allow: [404] });
        if (res.status === 404) return null;
        const pr = (await res.json()) as { state?: string; merged_at?: string | null; merged?: boolean };
        if (pr.merged || pr.merged_at) return "merged";
        return pr.state === "closed" ? "closed" : "open";
      },
    },

    clone: {
      // ADR-0019: Basic auth with `x-access-token:<token>` works for a PAT and an App installation token.
      // The credential goes in a header (the git client sends it as http.extraheader), never in the URL.
      async cloneSpec(repo: RepoRef, opts: { ttlSeconds: number }): Promise<CloneSpec> {
        const headers: Record<string, string> = {};
        const cred = await credential();
        if (cred) headers.Authorization = `Basic ${btoa(`x-access-token:${cred.token}`)}`;
        const until = ctx.clock.now().getTime() + opts.ttlSeconds * 1000;
        return {
          url: `https://${config.host}/${encodePath(repo.path)}.git`,
          headers,
          // Never past the installation token's own end.
          expiresAt: new Date(cred?.expiresAt != null ? Math.min(until, cred.expiresAt) : until),
        };
      },
    },

    async collectPlatformFacts(repo: RepoRef): Promise<FactInput[]> {
      const r = toDescriptor((await (await get(`/repos/${repo.path}`)).json()) as GhRepo);
      const facts: FactInput[] = [
        { key: "repo.archived", value: r.archived, confidence: "exact" },
        { key: "repo.disabled", value: r.disabled, confidence: "exact" },
        { key: "repo.fork", value: r.fork, confidence: "exact" },
        { key: "repo.size_kb", value: r.sizeKb ?? 0, confidence: "exact" },
      ];
      if (r.visibility) facts.push({ key: "repo.visibility", value: r.visibility, confidence: "exact" });
      if (r.defaultBranch) facts.push({ key: "git.default_branch", value: r.defaultBranch, confidence: "exact" });
      // history.read isn't in Phase 0.5, so the last change is the repo's pushedAt from the repos API:
      // a push to any branch, hence `heuristic`. Phase 1 replaces it with the default branch's last commit.
      facts.push(
        r.pushedAt
          ? { key: "git.default_branch.last_commit_at", value: r.pushedAt, confidence: "heuristic" }
          : { key: "git.default_branch.last_commit_at", value: null, confidence: "unavailable" },
      );
      return facts;
    },
  };
}

export const githubConnector: ConnectorModule<GitHubConfig> = {
  kind: "github",
  version: VERSION,
  displayName: "GitHub",
  configSchema: GitHubConfig,
  capabilities: ["repos.list", "content.read", "clone", "pulls.read"],
  hostOf: (c) => c.host,
  create: createGitHubConnector,
};
