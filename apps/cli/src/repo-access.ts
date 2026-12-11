import type { Repository } from "@footing/domain";
import type {
  Clock,
  Connector,
  HttpClient,
  Logger,
  PullRequestState,
  RepoRef,
  SecretStore,
  Store,
  TreeEntry,
} from "@footing/ports";
import { connectorModules } from "./registry.ts";

// Footing's own read access to one repository through its connection's connector (the server's Drafts read the base
// files and the pushed commit with it, and the state of the pull request). Read access only: Footing never writes to a
// repository; the publish run does, as its owner (ADR-0018 amendment 2026-12-11).

export interface RepoReadAccess {
  tree(ref: string): Promise<TreeEntry[]>;
  read(ref: string, path: string): Promise<Uint8Array | null>;
  pullState?(number: number): Promise<PullRequestState | null>;
}

export function connectorRepoAccess(deps: {
  store: Store;
  secrets: SecretStore;
  http: HttpClient;
  clock: Clock;
  log: Logger;
}): (repo: Repository) => Promise<RepoReadAccess | null> {
  const connectors = new Map<string, Connector>();
  return async (repo) => {
    const { connection, ns } = await deps.store.tx(async (u) => ({
      connection: await u.connections.get(repo.connectionId),
      ns: await u.namespaces.get(repo.namespaceId),
    }));
    if (!connection || !ns) return null;
    let connector = connectors.get(connection.id);
    if (!connector) {
      const module = connectorModules[connection.kind];
      const parsed = module?.configSchema.safeParse(connection.config);
      if (!module || !parsed?.success) return null;
      connector = module.create(parsed.data, {
        connectionId: connection.id,
        credentialRef: connection.credentialRef,
        secrets: deps.secrets,
        http: deps.http,
        clock: deps.clock,
        log: deps.log,
      });
      connectors.set(connection.id, connector);
    }
    const content = connector.content;
    if (!content) return null;
    const ref: RepoRef = {
      connectionId: repo.connectionId,
      key: repo.key,
      externalId: repo.externalId,
      name: repo.name,
      path: repo.path,
      defaultBranch: repo.defaultBranch,
      namespace: { kind: ns.kind, path: ns.path, externalId: ns.externalId },
    };
    const pulls = connector.pulls;
    return {
      tree: (at) => content.tree(ref, at),
      read: (at, path) => content.read(ref, at, path),
      ...(pulls ? { pullState: (n: number) => pulls.state(ref, n) } : {}),
    };
  };
}
