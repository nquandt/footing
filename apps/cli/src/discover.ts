import type { ConnectionSeed } from "@footing/config";
import { resolvePath } from "@footing/config";
import { type Connection, canonicalKey } from "@footing/domain";
import type { NamespaceDescriptor, RepoDescriptor } from "@footing/ports";
import { connectorModules } from "./registry.ts";
import { createConnector, type Runtime } from "./runtime.ts";

/** Seed format (config file) → Connection row. Local paths resolve against the config file's directory. */
export function connectionFromSeed(rt: Runtime, seed: ConnectionSeed): Connection {
  const module = connectorModules[seed.kind];
  if (!module) throw new Error(`connection ${seed.id}: unknown connector kind "${seed.kind}"`);
  const config = { ...seed.config };
  if (seed.kind === "local" && typeof config.path === "string") config.path = resolvePath(rt.loaded, config.path);
  const parsed = module.configSchema.safeParse(config);
  if (!parsed.success) {
    throw new Error(
      `connection ${seed.id}: invalid config: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`,
    );
  }
  const host = module.hostOf(parsed.data);
  const c = parsed.data as Record<string, unknown>;
  const scope = String(c.org ?? c.user ?? c.organization ?? c.path ?? host);
  return {
    id: seed.id,
    kind: seed.kind,
    displayName: seed.displayName ?? `${module.displayName} · ${scope}`,
    host,
    scope,
    config,
    credentialRef: seed.credentialRef,
    role: seed.role,
    enabled: seed.enabled,
  };
}

/** Upserts the config file's connections into the store (the server reads connections from the DB). */
export async function seedConnections(rt: Runtime): Promise<Connection[]> {
  const connections = rt.loaded.config.connections.map((s) => connectionFromSeed(rt, s));
  await rt.store.tx(async (u) => {
    for (const c of connections) await u.connections.upsert(c);
  });
  return connections;
}

export interface DiscoverResult {
  connectionId: string;
  namespaces: number;
  repos: number;
  removed: number;
  error?: string;
}

/** Lists namespaces and repos of one connection into the store; repos no longer listed are soft-deleted. */
export async function discoverConnection(rt: Runtime, connection: Connection): Promise<DiscoverResult> {
  const result: DiscoverResult = { connectionId: connection.id, namespaces: 0, repos: 0, removed: 0 };
  try {
    const connector = createConnector(rt, connection);
    const seenAt = rt.clock.now().toISOString();
    // Read everything first so a failing page leaves the store untouched (no silent partial results).
    const found: Array<{ ns: NamespaceDescriptor; repos: RepoDescriptor[] }> = [];
    for await (const ns of connector.discoverNamespaces()) {
      const repos: RepoDescriptor[] = [];
      for await (const r of connector.listRepositories(ns)) repos.push(r);
      found.push({ ns, repos });
    }
    await rt.store.tx(async (u) => {
      const seen: string[] = [];
      for (const { ns, repos } of found) {
        const nsRow = await u.namespaces.upsert({
          connectionId: connection.id,
          kind: ns.kind,
          path: ns.path,
          externalId: ns.externalId,
        });
        result.namespaces++;
        for (const r of repos) {
          const repo = await u.repos.upsert(
            {
              key: canonicalKey(connection.kind, connection.host, r.path),
              externalId: r.externalId,
              connectionId: connection.id,
              namespaceId: nsRow.id,
              name: r.name,
              path: r.path,
              url: r.url,
              defaultBranch: r.defaultBranch,
              archived: r.archived,
              disabled: r.disabled,
              fork: r.fork,
              visibility: r.visibility,
              createdAt: r.createdAt,
              pushedAt: r.pushedAt,
              sizeKb: r.sizeKb,
            },
            seenAt,
          );
          seen.push(repo.id);
          result.repos++;
        }
      }
      result.removed = await u.repos.markMissing(connection.id, seen, seenAt);
    });
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
  }
  return result;
}
