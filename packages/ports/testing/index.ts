import type { FileSource, TreeEntry } from "../src/files.ts";
import type { Connector, HttpClient, NamespaceRef, RepoDescriptor, RepoRef } from "../src/index.ts";

// Test helpers shared by packages: a fake HttpClient over recorded responses, an in-memory
// FileSource, and the connector contract suite (docs/specs/connectors.md, rule 6). No network.

export interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  /** The request body, when it was a string. */
  body?: string;
}

export type FakeRoute = {
  /** Matched against `METHOD url` (method defaults to GET), e.g. "GET https://api.github.com/orgs/contoso". */
  match: string | RegExp;
  respond: (req: RecordedRequest) => Response | Promise<Response>;
};

export function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json", ...(init.headers as Record<string, string> | undefined) },
  });
}

/** Fake HttpClient: first matching route wins; unmatched requests fail loudly (never touch the network). */
export function fakeHttp(routes: FakeRoute[]): HttpClient & { requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  return {
    requests,
    async fetch(url, init) {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => {
        headers[k] = v;
      });
      const req: RecordedRequest = { url, method: init?.method ?? "GET", headers };
      if (typeof init?.body === "string") req.body = init.body;
      requests.push(req);
      const line = `${req.method} ${url}`;
      for (const r of routes) {
        const hit =
          typeof r.match === "string" ? line === r.match || line.startsWith(`${r.match}?`) : r.match.test(line);
        if (hit) return r.respond(req);
      }
      throw new Error(`fakeHttp: no route for ${line}`);
    },
  };
}

export function memoryFileSource(files: Record<string, string>): FileSource {
  const enc = new TextEncoder();
  const dirs = new Set<string>();
  for (const p of Object.keys(files)) {
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  }
  const tree: TreeEntry[] = [
    ...[...dirs].map((path) => ({ path, type: "tree" as const })),
    ...Object.entries(files).map(([path, text]) => ({ path, type: "blob" as const, size: enc.encode(text).length })),
  ].sort((a, b) => a.path.localeCompare(b.path));
  return {
    tree: async () => tree,
    read: async (path) => (path in files ? enc.encode(files[path] as string) : null),
  };
}

/**
 * Connector contract suite. Returns problems (empty = conforming) so it runs under any test runner.
 * `missingPath` must not exist in the first repo.
 */
export async function checkConnectorContract(
  connector: Connector,
  opts: { missingPath?: string } = {},
): Promise<string[]> {
  const problems: string[] = [];
  const namespaces: NamespaceRef[] = [];
  for await (const ns of connector.discoverNamespaces()) {
    if (!ns.path || !ns.externalId) problems.push(`namespace without path/externalId: ${JSON.stringify(ns)}`);
    namespaces.push(ns);
  }
  if (namespaces.length === 0) problems.push("discoverNamespaces yielded nothing");
  const repos: Array<{ ns: NamespaceRef; repo: RepoDescriptor }> = [];
  for (const ns of namespaces) {
    for await (const repo of connector.listRepositories(ns)) {
      for (const k of ["externalId", "name", "path", "url"] as const) {
        if (typeof repo[k] !== "string" || repo[k] === "")
          problems.push(`repo ${repo.path}: ${k} must be a non-empty string`);
      }
      for (const k of ["archived", "disabled", "fork"] as const) {
        if (typeof repo[k] !== "boolean") problems.push(`repo ${repo.path}: ${k} must be boolean`);
      }
      if (repo.path.startsWith("/")) problems.push(`repo ${repo.path}: path must not start with /`);
      repos.push({ ns, repo });
    }
  }
  const first = repos[0];
  if (!first) return [...problems, "listRepositories yielded nothing"];
  const ref: RepoRef = {
    connectionId: connector.connectionId,
    key: `test:${first.repo.path}`,
    externalId: first.repo.externalId,
    name: first.repo.name,
    path: first.repo.path,
    defaultBranch: first.repo.defaultBranch,
    namespace: first.ns,
  };
  if (connector.content) {
    const branch = first.repo.defaultBranch ?? "HEAD";
    const tree = await connector.content.tree(ref, branch);
    for (const e of tree) {
      if (e.path.startsWith("/") || e.path === "") problems.push(`tree entry with bad path: ${e.path}`);
      if (e.type !== "blob" && e.type !== "tree") problems.push(`tree entry ${e.path}: bad type ${e.type}`);
    }
    const blob = tree.find((e) => e.type === "blob");
    if (blob && !(await connector.content.read(ref, branch, blob.path)))
      problems.push(`read(${blob.path}) returned null for a tree blob`);
    if (opts.missingPath && (await connector.content.read(ref, branch, opts.missingPath)) !== null) {
      problems.push(`read(${opts.missingPath}) must return null for a missing file`);
    }
  }
  for (const f of await connector.collectPlatformFacts(ref)) {
    if (typeof f.key !== "string" || f.key === "") problems.push("platform fact without key");
    if (f.confidence === "unavailable" && f.value !== null)
      problems.push(`${f.key}: unavailable facts must carry null`);
  }
  return problems;
}
