import type { NamespaceKind, Visibility } from "@footing/domain";
import type { z } from "zod";
import type { FactInput, TreeEntry } from "./files.ts";
import type { Clock, HttpClient, Logger, SecretStore } from "./runtime.ts";

// Connector SPI, docs/specs/connectors.md and ADR-0004. Phase 0.5 defines the members it
// implements (`repos.list`, `content.read`, `clone`); the other capabilities are declared so callers can
// test for them, and get their interfaces when a connector implements them.

export type Capability =
  | "repos.list"
  | "content.read"
  | "history.read"
  | "pulls.read"
  | "teams.read"
  | "changes.write"
  | "clone"
  | "security.read"
  | "webhooks";

export interface ConnectorContext {
  connectionId: string;
  /** Resolved credentialRef of the connection (null when it has none). */
  credentialRef: string | null;
  secrets: SecretStore;
  http: HttpClient;
  clock: Clock;
  log: Logger;
}

export interface ConnectorModule<Config = unknown> {
  kind: string;
  version: string;
  displayName: string;
  configSchema: z.ZodType<Config>;
  capabilities: readonly Capability[];
  /** Host used in canonical keys for a connection with this config. */
  hostOf(config: Config): string;
  create(config: Config, ctx: ConnectorContext): Connector;
}

export interface NamespaceDescriptor {
  kind: NamespaceKind;
  path: string;
  externalId: string;
  displayName?: string;
}

export interface NamespaceRef {
  kind: NamespaceKind;
  path: string;
  externalId: string;
}

/** Normalized repo, as listed. No platform response objects escape a connector. */
export interface RepoDescriptor {
  externalId: string;
  name: string;
  /** Platform-native path: org/repo, org/project/repo. */
  path: string;
  url: string;
  defaultBranch: string | null;
  archived: boolean;
  disabled: boolean;
  fork: boolean;
  visibility: Visibility | null;
  createdAt: string | null;
  pushedAt: string | null;
  sizeKb: number | null;
}

export interface RepoRef {
  connectionId: string;
  key: string;
  externalId: string;
  name: string;
  path: string;
  defaultBranch: string | null;
  namespace: NamespaceRef;
}

export interface ContentReader {
  tree(repo: RepoRef, ref: string): Promise<TreeEntry[]>;
  read(repo: RepoRef, ref: string, path: string): Promise<Uint8Array | null>;
}

/** The state of a pull request (`pulls.read`): Footing tracks the draft PRs of its proposals. */
export type PullRequestState = "open" | "merged" | "closed";

export interface PullRequestReader {
  /** null: no such pull request (or no access to it). */
  state(repo: RepoRef, number: number): Promise<PullRequestState | null>;
}

/**
 * Where and how to clone one repo (ADR-0019). The credential is only ever in `headers`, which the git
 * client passes as `http.extraheader` through its environment: never in the URL, never on disk.
 */
export interface CloneSpec {
  url: string;
  headers: Record<string, string>;
  expiresAt: Date;
  /**
   * False when the server refuses `--filter=blob:limit=<n>` (Azure DevOps answers HTTP 400; it supports
   * `blob:none` only). The clone is then `--depth 1` with every blob at the head, and files over the
   * limit are still left out of the checkout. Default true.
   */
  blobLimitFilter?: boolean;
}

export interface CloneProvider {
  /** Short-lived, read-only, single-repo credentials for a shallow clone. */
  cloneSpec(repo: RepoRef, opts: { ttlSeconds: number }): Promise<CloneSpec>;
}

export interface Connector {
  readonly connectionId: string;
  discoverNamespaces(): AsyncIterable<NamespaceDescriptor>;
  listRepositories(ns: NamespaceRef, opts?: { since?: Date }): AsyncIterable<RepoDescriptor>;

  content?: ContentReader; // "content.read"
  clone?: CloneProvider; // "clone"
  pulls?: PullRequestReader; // "pulls.read"

  /** Platform facts that only this connector can see (archived, visibility, settings). */
  collectPlatformFacts(repo: RepoRef): Promise<FactInput[]>;
}

/** Error thrown by connectors for failed platform calls. Never includes credentials. */
export class ConnectorError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly url?: string,
  ) {
    super(message);
    this.name = "ConnectorError";
  }
}
