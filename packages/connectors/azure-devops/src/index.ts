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
import { managedIdentityTokens } from "./managed-identity.ts";

export {
  AZURE_DEVOPS_RESOURCE,
  clearManagedIdentityTokenCache,
  NO_IDENTITY_ENDPOINT,
  RENEW_AHEAD_MS,
} from "./managed-identity.ts";

// Azure DevOps connector, docs/specs/connectors.md#azure-devops-connector-packagesconnectorsazure-devops.
// `repos.list` + `content.read` over REST 7.1 and `clone` (ADR-0019). Auth: a PAT, an Entra access token (`bearer`,
// e.g. from `az account get-access-token --resource 499b84ac-1321-427f-aa17-267ca6975798`) for local use, or the
// deployment's managed identity (`managed-identity`, no secret; docs/deploy.md#azure-devops-with-a-managed-identity).

export const VERSION = "0.1.0";
const API_VERSION = "7.1";

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isRef = (v: string) => /^(env|kv):/.test(v);

export const AzureDevOpsConfig = z.object({
  organization: z.string().min(1),
  /** Project names, or ["*"] for every project the identity can see. */
  projects: z.array(z.string().min(1)).min(1).default(["*"]),
  host: z.string().default("dev.azure.com"),
  /** Defaults to https://dev.azure.com/<organization>. */
  apiUrl: z.url().optional(),
  auth: z
    .discriminatedUnion("type", [
      z.object({ type: z.literal("pat") }),
      z.object({ type: z.literal("bearer") }),
      z.object({
        type: z.literal("managed-identity"),
        /**
         * The client id (a GUID) of the user-assigned managed identity, or a ref to it (`env:NAME`). Unset: the
         * system-assigned identity of the container app.
         */
        clientId: z
          .string()
          .min(1)
          .refine((v) => isRef(v) || GUID.test(v), "must be a client id (a GUID) or a ref such as env:NAME")
          .optional(),
      }),
    ])
    .default({ type: "pat" }),
});
export type AzureDevOpsConfig = z.infer<typeof AzureDevOpsConfig>;

export const DEFAULT_CREDENTIAL_REFS = { pat: "env:AZURE_DEVOPS_PAT", bearer: "env:AZURE_DEVOPS_TOKEN" } as const;

export function apiUrlOf(config: AzureDevOpsConfig): string {
  return (config.apiUrl ?? `https://${config.host}/${encodeURIComponent(config.organization)}`).replace(/\/+$/, "");
}

interface AdoProject {
  id: string;
  name: string;
  visibility?: string;
}
interface AdoRepo {
  id: string;
  name: string;
  webUrl?: string;
  remoteUrl?: string;
  defaultBranch?: string;
  isDisabled?: boolean;
  isFork?: boolean;
  size?: number;
  project: AdoProject;
}

const stripHeads = (b: string | undefined) => (b ? b.replace(/^refs\/heads\//, "") : null);

export function createAzureDevOpsConnector(config: AzureDevOpsConfig, ctx: ConnectorContext): Connector {
  const api = apiUrlOf(config);
  const auth = config.auth;
  let secret: Promise<string | null> | undefined;

  // managed-identity: the token source, made on first use (the client id may be a ref).
  let identity: Promise<ReturnType<typeof managedIdentityTokens>> | undefined;
  function identityTokens(clientId: string | undefined) {
    identity ??= (async () => {
      if (!clientId) return managedIdentityTokens(ctx, null);
      const id = isRef(clientId) ? await ctx.secrets.get(clientId) : clientId;
      if (!id) throw new ConnectorError(`no managed identity client id: set ${clientId}`);
      if (!GUID.test(id)) throw new ConnectorError(`the managed identity client id at ${clientId} is not a GUID`);
      return managedIdentityTokens(ctx, id);
    })();
    identity.catch(() => {
      identity = undefined;
    });
    return identity;
  }

  /** The credential: the Authorization header, its expiry (ms; null when unknown) and the token for `forget`. */
  async function credential(): Promise<{ header: string; expiresAt: number | null; token: string | null }> {
    if (auth.type === "managed-identity") {
      const t = await (await identityTokens(auth.clientId)).get();
      return { header: `Bearer ${t.token}`, expiresAt: t.expiresAt, token: t.token };
    }
    const credentialRef = ctx.credentialRef ?? DEFAULT_CREDENTIAL_REFS[auth.type];
    secret ??= ctx.secrets.get(credentialRef);
    const s = await secret;
    if (!s) throw new ConnectorError(`no Azure DevOps credential: set ${credentialRef}`);
    return { header: auth.type === "pat" ? `Basic ${btoa(`:${s}`)}` : `Bearer ${s}`, expiresAt: null, token: null };
  }

  async function get(
    path: string,
    params: Record<string, string>,
    opts: { accept?: string; allow?: number[] } = {},
  ): Promise<Response> {
    const url = new URL(`${api}/${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    url.searchParams.set("api-version", API_VERSION);
    const cred = await credential();
    const res = await ctx.http.fetch(url.toString(), {
      headers: {
        Accept: opts.accept ?? "application/json",
        Authorization: cred.header,
        "User-Agent": "footing",
      },
      redirect: "manual",
    });
    // ADO answers a bad credential with a 203/302 to the sign-in page instead of a 401.
    if (res.status === 203 || res.status === 401 || (res.status >= 300 && res.status < 400)) {
      // A refused identity token is dropped, so the next call asks for a new one.
      if (cred.token && auth.type === "managed-identity")
        await (await identityTokens(auth.clientId)).forget(cred.token);
      throw new ConnectorError(
        `Azure DevOps rejected the credential (${res.status}) for ${url.pathname}`,
        401,
        url.toString(),
      );
    }
    if (!res.ok && !(opts.allow ?? []).includes(res.status)) {
      const body = await res.text().catch(() => "");
      throw new ConnectorError(
        `Azure DevOps ${res.status} for GET ${url.pathname}: ${body.slice(0, 200)}`,
        res.status,
        url.toString(),
      );
    }
    return res;
  }

  const repoPath = (repo: RepoRef) => {
    // repo.path = <organization>/<project>/<repo>
    const project = repo.path.split("/")[1] as string;
    return `${encodeURIComponent(project)}/_apis/git/repositories/${encodeURIComponent(repo.externalId)}`;
  };

  return {
    connectionId: ctx.connectionId,

    async *discoverNamespaces(): AsyncIterable<NamespaceDescriptor> {
      const wanted = config.projects.includes("*") ? null : new Set(config.projects.map((p) => p.toLowerCase()));
      let continuation: string | null = null;
      do {
        const params: Record<string, string> = { $top: "100" };
        if (continuation) params.continuationToken = continuation;
        const res = await get("_apis/projects", params);
        const body = (await res.json()) as { value: AdoProject[] };
        for (const p of body.value) {
          if (wanted && !wanted.has(p.name.toLowerCase())) continue;
          yield { kind: "project", path: `${config.organization}/${p.name}`, externalId: p.id, displayName: p.name };
        }
        continuation = res.headers.get("x-ms-continuationtoken");
      } while (continuation);
    },

    async *listRepositories(ns: NamespaceRef): AsyncIterable<RepoDescriptor> {
      const res = await get(`${encodeURIComponent(ns.externalId)}/_apis/git/repositories`, {});
      const body = (await res.json()) as { value: AdoRepo[] };
      for (const r of body.value) {
        yield {
          externalId: r.id,
          name: r.name,
          path: `${config.organization}/${r.project.name}/${r.name}`,
          url: r.webUrl ?? r.remoteUrl ?? "",
          defaultBranch: stripHeads(r.defaultBranch),
          archived: false, // ADO has no archive flag; disabled repos are the closest thing.
          disabled: r.isDisabled ?? false,
          fork: r.isFork ?? false,
          visibility: r.project.visibility === "public" ? "public" : "private",
          createdAt: null,
          pushedAt: null,
          sizeKb: r.size === undefined ? null : Math.round(r.size / 1024),
        };
      }
    },

    content: {
      async tree(repo: RepoRef, ref: string): Promise<TreeEntry[]> {
        const res = await get(
          `${repoPath(repo)}/items`,
          { recursionLevel: "Full", "versionDescriptor.version": ref, "versionDescriptor.versionType": "branch" },
          { allow: [404] },
        );
        if (res.status === 404) return []; // empty repository / no such branch
        const body = (await res.json()) as {
          value: Array<{ path: string; isFolder?: boolean; objectId?: string; size?: number }>;
        };
        return body.value
          .filter((e) => e.path !== "/")
          .map((e) => ({
            path: e.path.replace(/^\/+/, ""),
            type: e.isFolder ? "tree" : "blob",
            sha: e.objectId,
            size: e.size,
          }));
      },
      async read(repo: RepoRef, ref: string, path: string): Promise<Uint8Array | null> {
        const res = await get(
          `${repoPath(repo)}/items`,
          {
            path: `/${path}`,
            "versionDescriptor.version": ref,
            "versionDescriptor.versionType": "branch",
            $format: "octetStream",
            download: "false",
          },
          { accept: "application/octet-stream", allow: [404] },
        );
        if (res.status === 404) return null;
        return new Uint8Array(await res.arrayBuffer());
      },
    },

    clone: {
      // ADR-0019: the same credential as the API, sent as a header (http.extraheader), never in the URL.
      async cloneSpec(repo: RepoRef, opts: { ttlSeconds: number }): Promise<CloneSpec> {
        const [org, project, ...name] = repo.path.split("/");
        const url = `https://${config.host}/${[org ?? config.organization, project ?? "", "_git", name.join("/")]
          .map((p) => (p === "_git" ? p : encodeURIComponent(p)))
          .join("/")}`;
        const cred = await credential();
        const until = ctx.clock.now().getTime() + opts.ttlSeconds * 1000;
        return {
          url,
          headers: { Authorization: cred.header },
          // Azure DevOps answers `--filter=blob:limit=<n>` with HTTP 400 (it supports blob:none only).
          blobLimitFilter: false,
          // Not past the end of a managed identity token.
          expiresAt: new Date(cred.expiresAt === null ? until : Math.min(until, cred.expiresAt)),
        };
      },
    },

    async collectPlatformFacts(repo: RepoRef): Promise<FactInput[]> {
      const r = (await (await get(repoPath(repo), {})).json()) as AdoRepo;
      const branch = stripHeads(r.defaultBranch);
      const facts: FactInput[] = [
        { key: "repo.archived", value: false, confidence: "derived" },
        { key: "repo.disabled", value: r.isDisabled ?? false, confidence: "exact" },
        { key: "repo.fork", value: r.isFork ?? false, confidence: "exact" },
        {
          key: "repo.visibility",
          value: r.project.visibility === "public" ? "public" : "private",
          confidence: "exact",
        },
        { key: "repo.size_kb", value: Math.round((r.size ?? 0) / 1024), confidence: "exact" },
      ];
      if (!branch) {
        facts.push({ key: "git.default_branch.last_commit_at", value: null, confidence: "unavailable" });
        return facts;
      }
      facts.push({ key: "git.default_branch", value: branch, confidence: "exact" });
      // ADO's repository list has no pushed/updated timestamp, so the last change comes from the
      // default branch's head commit (one call). Full history.read arrives in Phase 1.
      const res = await get(
        `${repoPath(repo)}/commits`,
        { "searchCriteria.itemVersion.version": branch, "searchCriteria.$top": "1" },
        { allow: [404] },
      );
      const head =
        res.status === 404
          ? undefined
          : ((await res.json()) as { value: Array<{ commitId: string; committer?: { date?: string } }> }).value[0];
      if (head?.committer?.date) {
        facts.push({
          key: "git.default_branch.last_commit_at",
          value: new Date(head.committer.date).toISOString(),
          confidence: "exact",
        });
        facts.push({ key: "git.default_branch.head_sha", value: head.commitId, confidence: "exact" });
      } else {
        facts.push({ key: "git.default_branch.last_commit_at", value: null, confidence: "unavailable" });
      }
      return facts;
    },
  };
}

export const azureDevOpsConnector: ConnectorModule<AzureDevOpsConfig> = {
  kind: "azure-devops",
  version: VERSION,
  displayName: "Azure DevOps",
  configSchema: AzureDevOpsConfig,
  capabilities: ["repos.list", "content.read", "clone"],
  hostOf: (c) => c.host,
  create: createAzureDevOpsConnector,
};
