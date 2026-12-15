#!/usr/bin/env bun
/**
 * Deploy Footing to a resource group of its own (ADR-0021): infra/main.bicep declares the Azure resources; this script
 * drives it, as the platform's products do. Every deployment-specific value comes from a profile (or a flag, or the
 * environment); the script has no defaults for any deployment (docs/deploy.md#the-profile).
 *
 *   bun scripts/deploy.ts --profile <file>               deploy the app; its image must be in GHCR
 *   bun scripts/deploy.ts --profile <file> --build local build a missing image with the local docker buildx, push it
 *   bun scripts/deploy.ts --profile <file> --tag v0.2.0  the image tag (default v<package.json version>-<commit>)
 *   bun scripts/deploy.ts --profile <file> --base-only   make or update the base resources only (once; Owner)
 *   bun scripts/deploy.ts --profile <file> --base-only --key-vault   also the Key Vault for the GitHub App key
 *   FOOTING_CLI_UPLOADER_PRINCIPAL_ID=<object id> ... --base-only    the release uploader's role on the CLI container
 *   bun scripts/deploy.ts --profile <file> --dry-run     print the plan and run `az deployment group what-if`
 *   --footing-config <file>         the Footing config file (overrides the profile's "footingConfig")
 *   --azure-devops-identity <id>    the user-assigned identity that reads Azure DevOps (overrides the profile)
 *   --config <file>                 the same as --profile (the earlier name)
 *
 * The profile is a JSON file, best kept outside the repository, with identifiers only, never a credential. Each value
 * comes from the flag, else the profile, else its environment variable (PROFILE_FIELDS). deploy/poc/profile.json is
 * the POC's. The Footing config (footingConfig) is not in the image: the deploy validates it and gives it to the
 * container app as a secret, mounted as the file FOOTING_CONFIG names.
 *
 * The image: `ghcr.io/nquandt/footing:<tag>` in the GitHub Container Registry (ADR 0023; no Azure Container Registry).
 * `--build local` builds it here (Docker with buildx, after `docker login ghcr.io`) and pushes it; the POC's deploy
 * workflow builds it in GitHub Actions instead. The deploy builds no image in Azure. A missing image stops the deploy
 * before any change. The image is public: the container app pulls it with no credential.
 * The GitHub token fallback (GITHUB_READ_TOKEN) is a secret: only from the environment, never in a profile.
 * The store: with the profile field `store: { "url": "https://<host>/<db>/" }` the app uses that sqliteless database
 * (docs/deploy.md#the-sqliteless-store); its token comes only from FOOTING_DB_TOKEN in the environment (a secret, never
 * in a profile), and the app gets no SQLite file, no Litestream and no data volume. Without it: the file store.
 * Optional: PLATFORM_STATUS_KEY (a secret) and PLATFORM_DASHBOARD_IDS, from the environment, put Footing's live status
 * on the platform dashboard (nquandt/platform ADR 0009); the key becomes a secret of the container app.
 * Needs: az (signed in), bun, git. The app deploy needs Contributor of the group; --base-only makes the group and the
 * role assignments on the storage and the Key Vault, so it needs Owner of the group (or of the subscription, the first time).
 */
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";

/** Where the deployment's values come from: the profile field, its environment variable, and when it is required. */
export const PROFILE_FIELDS = {
  resourceGroup: { list: false, env: "FOOTING_RESOURCE_GROUP", required: "always", what: "the resource group" },
  location: { list: false, env: "FOOTING_LOCATION", required: "always", what: "the Azure region, e.g. westeurope" },
  tenantId: { list: false, env: "FOOTING_TENANT_ID", required: "always", what: "the Entra tenant ID" },
  clientId: {
    list: false,
    env: "FOOTING_CLIENT_ID",
    required: "app",
    what: "the client ID of the Entra app people sign in with (docs/deploy.md#sign-in-app)",
  },
  footingConfig: {
    list: false,
    env: null,
    required: "app",
    what: "the Footing config file, relative to the profile (docs/deploy.md#the-config)",
  },
  admins: {
    list: true,
    env: "FOOTING_ADMINS",
    required: false,
    what: "Entra object ids of the people who get the admin role (UPNs: deprecated)",
  },
  webhookCallerClientIds: {
    list: true,
    env: "FOOTING_WEBHOOK_CALLER_CLIENT_IDS",
    required: false,
    what: "client IDs that may call Footing's hooks (Agent Plane's managed identity)",
  },
  githubAppId: { list: false, env: "FOOTING_GITHUB_APP_ID", required: false, what: "the GitHub App's App ID" },
  githubAppKeyId: {
    list: false,
    env: "FOOTING_GITHUB_APP_KEY_ID",
    required: false,
    what: "the Key Vault key id of the GitHub App's private key",
  },
  githubAppInstallationId: {
    list: false,
    env: "FOOTING_GITHUB_APP_INSTALLATION_ID",
    required: false,
    what: "the GitHub App's installation ID",
  },
  azureDevOpsIdentityId: {
    list: false,
    env: "FOOTING_AZURE_DEVOPS_IDENTITY_ID",
    required: false,
    what: "the resource ID of the user-assigned identity that reads Azure DevOps",
  },
  agentPlaneIdentityId: {
    list: false,
    env: "FOOTING_AGENT_PLANE_IDENTITY_ID",
    required: false,
    what: "the resource ID of the user-assigned identity that calls Agent Plane",
  },
  agentPlaneUrl: {
    list: false,
    env: "FOOTING_AGENT_PLANE_URL",
    required: false,
    what: "Agent Plane's base URL (https); it replaces agent.client.baseUrl of the Footing config",
  },
  cliUploaderPrincipalId: {
    list: false,
    env: "FOOTING_CLI_UPLOADER_PRINCIPAL_ID",
    required: false,
    what: "--base-only: the object id of the deploy app's service principal, which uploads the CLI release",
  },
} as const satisfies Record<
  string,
  { list: boolean; env: string | null; required: "always" | "app" | false; what: string }
>;
type Field = keyof typeof PROFILE_FIELDS;

export interface Profile {
  resourceGroup: string;
  location: string;
  tenantId: string;
  clientId: string;
  /** The absolute path of the Footing config file. */
  footingConfig: string;
  admins: string[];
  webhookCallerClientIds: string[];
  githubAppId: string;
  githubAppKeyId: string;
  githubAppInstallationId: string;
  azureDevOpsIdentityId: string;
  agentPlaneIdentityId: string;
  agentPlaneUrl: string;
  /** The object id of the service principal that uploads the CLI release (base mode). */
  cliUploaderPrincipalId: string;
  /** The sqliteless store (storeSettings); absent: the file store. */
  store?: { url: string };
}

/** The profile fields that are not one string or list: checked by their own function. */
const OBJECT_FIELDS = new Set(["store"]);

/**
 * The profile field `store`: `{ "url": "https://<host>/<db>/" }`, the sqliteless database of the app (platform ADR
 * 0017). The URL is HTTPS with no credentials, query or fragment, and its path names the database and ends with "/".
 * A token in the profile is refused: it comes from FOOTING_DB_TOKEN.
 */
export function storeSettings(value: unknown): { url: string } | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error('the profile field "store" must be an object: { "url": "https://<host>/<db>/" }');
  }
  for (const key of Object.keys(value)) {
    if (/token|key|secret|password/i.test(key)) {
      throw new Error(`the profile field "store.${key}" is refused: the token comes only from FOOTING_DB_TOKEN`);
    }
    if (key !== "url") throw new Error(`the profile field "store" has an unknown field "${key}"`);
  }
  const raw = (value as { url?: unknown }).url;
  if (typeof raw !== "string" || raw.trim() === "") throw new Error('the profile field "store.url" must be a string');
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error('"store.url" must be a URL: https://<host>/<db>/');
  }
  if (url.protocol !== "https:") throw new Error('"store.url" must be https');
  if (url.username || url.password) throw new Error('"store.url" must have no credentials (FOOTING_DB_TOKEN)');
  if (url.search || raw.includes("?")) throw new Error('"store.url" must have no query');
  if (url.hash || raw.includes("#")) throw new Error('"store.url" must have no fragment');
  if (url.pathname === "/" || !url.pathname.endsWith("/")) {
    throw new Error('"store.url" must name the database with a path that ends with "/": https://<host>/<db>/');
  }
  return { url: url.href };
}

/** The token of the sqliteless store (FOOTING_DB_TOKEN), or a message when the profile has a store and no token. */
export function storeToken(
  profile: Profile,
  env: Record<string, string | undefined>,
): { token: string } | { missing: string } | null {
  if (!profile.store) return null;
  const token = env.FOOTING_DB_TOKEN?.trim();
  if (!token) {
    return {
      missing: `the profile has store.url (${profile.store.url}): set FOOTING_DB_TOKEN, the bearer token of that database`,
    };
  }
  return { token };
}

export interface Options {
  tag?: string;
  /** "local": build a missing image with the local docker buildx and push it. */
  build?: "local";
  baseOnly: boolean;
  /** With --base-only: also make the Key Vault for the GitHub App key. */
  keyVault: boolean;
  dryRun: boolean;
  /** The profile file. */
  profile?: string;
  /** The Footing config file; overrides the profile's. */
  footingConfig?: string;
  /** The resource ID of a user-assigned managed identity that reads Azure DevOps; overrides the profile's. */
  azureDevOpsIdentity?: string;
}

export function parseArgs(argv: string[]): Options {
  const options: Options = { baseOnly: false, keyVault: false, dryRun: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const value = () => {
      const next = argv[++index];
      if (next === undefined || next.startsWith("--")) throw new Error(`${arg} needs a value`);
      return next;
    };
    if (arg === "--tag") options.tag = value();
    else if (arg === "--profile" || arg === "--config") options.profile = value();
    else if (arg === "--footing-config") options.footingConfig = value();
    else if (arg === "--build") {
      if (value() !== "local") {
        throw new Error("--build must be local (a build with the local docker buildx and a push to the registry)");
      }
      options.build = "local";
    } else if (arg === "--azure-devops-identity") options.azureDevOpsIdentity = value();
    else if (arg === "--base-only") options.baseOnly = true;
    else if (arg === "--key-vault") options.keyVault = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else throw new Error(`unknown option ${arg}`);
  }
  if (options.keyVault && !options.baseOnly) throw new Error("--key-vault goes with --base-only");
  if (options.azureDevOpsIdentity !== undefined && options.baseOnly) {
    throw new Error("--azure-devops-identity goes with an app deploy, not --base-only");
  }
  return options;
}

/** A list from the environment: a JSON list, or comma-separated. */
function envList(raw: string, name: string): string[] {
  const text = raw.trim();
  if (text === "") return [];
  const list = text.startsWith("[") ? (JSON.parse(text) as unknown) : text.split(",").map((s) => s.trim());
  if (!Array.isArray(list) || !list.every((s) => typeof s === "string")) {
    throw new Error(`${name} must be a JSON list of strings, or comma-separated`);
  }
  return list.filter((s) => s !== "");
}

/**
 * The deployment's values: each from the flag, else the profile, else its environment variable. An unknown field or
 * a value of the wrong type is refused. footingConfig is resolved against the profile's folder (a flag: the cwd).
 */
export function resolveProfile(input: {
  profile: unknown;
  /** The folder of the profile file. */
  profileDir: string;
  env: Record<string, string | undefined>;
  flags?: { footingConfig?: string; azureDevOpsIdentity?: string };
  cwd?: string;
}): Profile {
  const given = input.profile ?? {};
  if (typeof given !== "object" || given === null || Array.isArray(given)) {
    throw new Error("the profile must be a JSON object");
  }
  const fromProfile = given as Record<string, unknown>;
  for (const key of Object.keys(fromProfile)) {
    if (key === "$comment" || OBJECT_FIELDS.has(key)) continue;
    if (!(key in PROFILE_FIELDS)) throw new Error(`the profile has an unknown field "${key}"`);
  }
  const out: Record<string, string | string[]> = {};
  for (const [name, spec] of Object.entries(PROFILE_FIELDS) as [Field, (typeof PROFILE_FIELDS)[Field]][]) {
    const value = fromProfile[name];
    if (spec.list) {
      if (value !== undefined) {
        if (!Array.isArray(value) || !value.every((v) => typeof v === "string" && v.trim() !== "")) {
          throw new Error(`the profile field "${name}" must be a list of strings that are not empty`);
        }
        out[name] = value.map((v: string) => v.trim());
      } else out[name] = spec.env ? envList(input.env[spec.env] ?? "", spec.env) : [];
    } else {
      if (value !== undefined && (typeof value !== "string" || value.trim() === "")) {
        throw new Error(`the profile field "${name}" must be a string that is not empty`);
      }
      out[name] = ((value as string | undefined) ?? (spec.env ? input.env[spec.env] : undefined) ?? "").trim();
    }
  }
  const profile = out as unknown as Profile;
  if (input.flags?.footingConfig)
    profile.footingConfig = resolve(input.cwd ?? process.cwd(), input.flags.footingConfig);
  else if (profile.footingConfig && !isAbsolute(profile.footingConfig)) {
    profile.footingConfig = resolve(input.profileDir, profile.footingConfig);
  }
  if (input.flags?.azureDevOpsIdentity) profile.azureDevOpsIdentityId = input.flags.azureDevOpsIdentity.trim();
  profile.azureDevOpsIdentityId = profile.azureDevOpsIdentityId.replace(/\/+$/, "");
  profile.agentPlaneIdentityId = profile.agentPlaneIdentityId.replace(/\/+$/, "");
  // The URL can come from FOOTING_STORE_URL (a secret of the deploy workflow), as agentPlaneUrl from its variable: a
  // public profile then does not name the host of the database. The profile field wins.
  const envUrl = input.env.FOOTING_STORE_URL?.trim();
  const store = storeSettings(fromProfile.store ?? (envUrl ? { url: envUrl } : undefined));
  if (store) profile.store = store;
  return profile;
}

/** The required values that are missing, as one message; null when none is. */
export function missingValues(profile: Profile, baseOnly: boolean): string | null {
  const missing = (Object.entries(PROFILE_FIELDS) as [Field, (typeof PROFILE_FIELDS)[Field]][]).filter(
    ([name, spec]) =>
      (spec.required === "always" || (spec.required === "app" && !baseOnly)) && profile[name].length === 0,
  );
  if (missing.length === 0) return null;
  return [
    `missing ${missing.length === 1 ? "a required value" : "required values"} (docs/deploy.md#the-profile):`,
    ...missing.map(
      ([name, spec]) => `  - "${name}" in the profile${spec.env ? ` (or ${spec.env})` : ""}: ${spec.what}`,
    ),
  ].join("\n");
}

/**
 * The command of a local build and push (`--build local`): `docker buildx` for linux/amd64, one image manifest (no
 * provenance or SBOM attestation, so the image is one manifest with one tag).
 */
export function localBuildCommand(image: string): string[] {
  const flags = ["--platform", "linux/amd64", "--provenance=false", "--sbom=false"];
  return ["docker", "buildx", "build", ...flags, "--tag", image, "--push", "."];
}

/** The text of a missing image: how to get it. */
export function missingImageMessage(image: string): string {
  return [
    `the image ${image} is not in the GitHub Container Registry (or it is private). The deploy builds no image unless asked. Get it one of two ways:`,
    "  - this computer, with Docker and buildx: run docker login ghcr.io, then the deploy again with --build local (it builds and pushes it);",
    `  - the POC's GitHub Actions workflow deploy.yml (a tag push, or a manual run for the tag; job "image").`,
  ].join("\n");
}

/** The names with a suffix: the first 8 hex of sha256("<subscription>/<group>"), as the platform's products. */
export function resourceNames(subscription: string, resourceGroup: string) {
  const suffix = createHash("sha256").update(`${subscription}/${resourceGroup}`).digest("hex").slice(0, 8);
  return { storage: `footingst${suffix}`, keyVault: `footingkv${suffix}` };
}
export type Names = ReturnType<typeof resourceNames>;

/** The image repository in the GitHub Container Registry. The same as imageRepository in infra/main.bicep. */
export const IMAGE_REPOSITORY = "ghcr.io/nquandt/footing";

/**
 * True when GHCR has the tag. The image is public, so an anonymous token reads it; a private image answers no token
 * and counts as missing (the deploy then stops with the message below).
 */
export async function imageInRegistry(tag: string): Promise<boolean> {
  const repository = IMAGE_REPOSITORY.slice("ghcr.io/".length);
  const token = await fetch(`https://ghcr.io/token?scope=repository:${repository}:pull`).then(
    (response) => (response.ok ? (response.json() as Promise<{ token?: string }>) : null),
    () => null,
  );
  if (!token?.token) return false;
  return fetch(`https://ghcr.io/v2/${repository}/manifests/${tag}`, {
    method: "HEAD",
    headers: {
      Authorization: `Bearer ${token.token}`,
      Accept:
        "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.index.v1+json",
    },
  }).then(
    (response) => response.status === 200,
    () => false,
  );
}

export interface GitHubApp {
  appId: string;
  /** The Key Vault key id of the App's private key (not the key). */
  keyId: string;
  installationId: string;
}

/**
 * The GitHub App settings of the profile, all identifiers (none is a secret). None set: Footing reads with
 * GITHUB_READ_TOKEN. Set: the App ID and the key id are both needed.
 */
export function githubAppSettings(
  profile: Pick<Profile, "githubAppId" | "githubAppKeyId" | "githubAppInstallationId">,
): GitHubApp {
  const app = {
    appId: profile.githubAppId.trim(),
    keyId: profile.githubAppKeyId.trim(),
    installationId: profile.githubAppInstallationId.trim(),
  };
  if (!app.appId && !app.keyId && !app.installationId) return app;
  if (!/^[0-9]{1,20}$/.test(app.appId)) throw new Error('"githubAppId" must be the App ID (a number)');
  if (!/^https:\/\/[a-z0-9-]+\.vault\.azure\.net\/keys\/[A-Za-z0-9-]{1,127}(\/[0-9a-f]{32})?$/.test(app.keyId)) {
    throw new Error(
      '"githubAppKeyId" must be a Key Vault key id: https://<vault>.vault.azure.net/keys/<name>/<version>',
    );
  }
  if (app.installationId && !/^[0-9]{1,20}$/.test(app.installationId)) {
    throw new Error('"githubAppInstallationId" must be a number');
  }
  return app;
}

const IDENTITY_ID =
  /^\/subscriptions\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/resourceGroups\/[-\w._()]{1,90}\/providers\/Microsoft\.ManagedIdentity\/userAssignedIdentities\/[-\w]{3,128}$/i;

/**
 * The user-assigned managed identity that reads Azure DevOps, as a resource ID; it may be in another resource group
 * or subscription of the tenant. Empty: Footing's own identity footing-id reads Azure DevOps.
 */
export function azureDevOpsIdentityId(id: string): string {
  const value = id.trim().replace(/\/+$/, "");
  if (value && !IDENTITY_ID.test(value)) {
    throw new Error(
      "the Azure DevOps identity must be the resource ID of a user-assigned managed identity: " +
        "/subscriptions/<sub>/resourceGroups/<group>/providers/Microsoft.ManagedIdentity/userAssignedIdentities/<name>",
    );
  }
  return value;
}

/** The user-assigned identity for Agent Plane calls, as an optional resource ID. */
export function agentPlaneIdentityId(id: string): string {
  const value = id.trim().replace(/\/+$/, "");
  if (value && !IDENTITY_ID.test(value)) {
    throw new Error(
      "the Agent Plane identity must be the resource ID of a user-assigned managed identity: " +
        "/subscriptions/<sub>/resourceGroups/<group>/providers/Microsoft.ManagedIdentity/userAssignedIdentities/<name>",
    );
  }
  return value;
}

/** The admins, as JSON: Entra object ids (GUIDs), or UPNs (deprecated: the server warns at startup). */
export function adminsJson(list: string[]): string {
  const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const bad = list.filter((s) => !guid.test(s) && !s.includes("@"));
  if (bad.length > 0) {
    throw new Error(`"admins" (FOOTING_ADMINS) must be Entra object ids (GUIDs), not "${bad.join('", "')}"`);
  }
  return JSON.stringify(list);
}

/** Client IDs (GUIDs) of the services that may call Footing's hooks. */
export function webhookCallers(list: string[]): string[] {
  const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  for (const id of list) {
    if (!guid.test(id)) throw new Error(`"webhookCallerClientIds" must be client IDs (GUIDs), not "${id}"`);
  }
  return list;
}

/** The host of a placeholder URL: a config in the repository names no live endpoint (RFC 2606 `.invalid`). */
const isPlaceholder = (url: string) => {
  try {
    return new URL(url).hostname.endsWith(".invalid");
  } catch {
    return false;
  }
};

/** Agent Plane's base URL for the app (agentPlaneUrl): an https URL, or empty (the config's own value). */
export function agentPlaneUrl(value: string): string {
  if (value === "") return "";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`"agentPlaneUrl" must be an https URL, not "${value}"`);
  }
  if (url.protocol !== "https:") throw new Error(`"agentPlaneUrl" must be an https URL, not "${value}"`);
  return value;
}

/**
 * The Footing config the container app gets: the file's text, checked with Footing's own loader. With `agentPlaneUrl`
 * the check sees the URL the app gets (FOOTING_AGENT__CLIENT__BASE_URL); without it, a placeholder Agent Plane URL
 * (a `.invalid` host) stops the deploy.
 */
export async function readFootingConfig(
  path: string,
  options: { agentPlaneUrl?: string } = {},
): Promise<{ text: string; sha256: string }> {
  const file = Bun.file(path);
  if (!(await file.exists())) throw new Error(`the Footing config ${path} does not exist`);
  // Imported here: the workflow's image job imports this module for resourceNames without installing packages.
  const { loadConfig } = await import("@footing/config");
  const url = agentPlaneUrl(options.agentPlaneUrl ?? "");
  let baseUrl: string | undefined;
  try {
    const { config } = loadConfig({ path, env: url ? { FOOTING_AGENT__CLIENT__BASE_URL: url } : {} });
    const client = (config as { agent?: { client?: { baseUrl?: unknown } } }).agent?.client;
    baseUrl = typeof client?.baseUrl === "string" ? client.baseUrl : undefined;
  } catch (error) {
    throw new Error(`the Footing config ${path} is not valid: ${(error as Error).message}`);
  }
  if (baseUrl !== undefined && isPlaceholder(baseUrl)) {
    throw new Error(
      `the Footing config ${path} has a placeholder agent.client.baseUrl (${baseUrl}): give Agent Plane's URL as "agentPlaneUrl" in the profile (or FOOTING_AGENT_PLANE_URL)`,
    );
  }
  const text = await file.text();
  return { text, sha256: createHash("sha256").update(text).digest("hex") };
}

/**
 * The platform dashboard's status settings (nquandt/platform ADR 0009), from PLATFORM_STATUS_KEY and
 * PLATFORM_DASHBOARD_IDS: lower case, no spaces. Both valid: on. Neither: off. One missing or not valid: off, with a
 * warning (the status is optional; it never stops a deploy).
 */
export function statusSettings(
  key: string | undefined,
  ids: string | undefined,
): { key: string; ids: string } | { warning?: string } {
  if (!key && !ids) return {};
  const clean = (text: string | undefined) => (text ?? "").replace(/\s/g, "").toLowerCase();
  const k = clean(key);
  const i = clean(ids);
  if (/^[0-9a-f]{64}$/.test(k) && /^[0-9a-f]{64}(,[0-9a-f]{64})*$/.test(i)) return { key: k, ids: i };
  return {
    warning:
      "PLATFORM_STATUS_KEY (64 hex) and PLATFORM_DASHBOARD_IDS (64 hex each, commas) are both needed and valid; platform status off",
  };
}

/** An object id (a GUID) or empty. */
export function principalId(id: string): string {
  if (id !== "" && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    throw new Error(`cliUploaderPrincipalId must be the object id (a GUID) of a service principal, not "${id}"`);
  }
  return id.toLowerCase();
}

/** The parameters of infra/main.bicep, as an ARM parameters file. */
export function templateParameters(input: {
  profile: Profile;
  names: Names;
  baseOnly: boolean;
  keyVault?: boolean;
  tag: string;
  githubToken: string;
  /** The Footing config the app reads (app deploy only): its text and sha256. */
  footingConfig?: { text: string; sha256: string };
  /** The platform dashboard's status (statusSettings): null or absent is off. */
  status?: { key: string; ids: string } | null;
  /** The token of profile.store (FOOTING_DB_TOKEN); required with it on an app deploy. */
  storeToken?: string;
}): Record<string, { value: string | boolean | string[] }> {
  const { profile, names, baseOnly } = input;
  const githubApp = baseOnly ? { appId: "", keyId: "", installationId: "" } : githubAppSettings(profile);
  const parameters: Record<string, string | boolean | string[]> = {
    location: profile.location,
    storageName: names.storage,
    deployBase: baseOnly,
    deployApp: !baseOnly,
    imageTag: input.tag,
    tenantId: profile.tenantId,
    clientId: profile.clientId,
    admins: adminsJson(profile.admins),
    githubToken: baseOnly ? "" : input.githubToken,
    keyVaultName: names.keyVault,
    deployKeyVault: baseOnly && (input.keyVault ?? false),
    githubAppId: githubApp.appId,
    githubAppKeyId: githubApp.keyId,
    githubAppInstallationId: githubApp.installationId,
    azureDevOpsIdentityId: baseOnly ? "" : azureDevOpsIdentityId(profile.azureDevOpsIdentityId),
    agentPlaneIdentityId: baseOnly ? "" : agentPlaneIdentityId(profile.agentPlaneIdentityId),
    webhookCallerClientIds: baseOnly ? [] : webhookCallers(profile.webhookCallerClientIds),
    footingConfig: baseOnly ? "" : (input.footingConfig?.text ?? ""),
    footingConfigSha256: baseOnly ? "" : (input.footingConfig?.sha256 ?? ""),
    agentPlaneUrl: baseOnly ? "" : agentPlaneUrl(profile.agentPlaneUrl),
    platformStatusKey: baseOnly ? "" : (input.status?.key ?? ""),
    platformDashboardIds: baseOnly ? "" : (input.status?.ids ?? ""),
    cliUploaderPrincipalId: baseOnly ? principalId(profile.cliUploaderPrincipalId) : "",
  };
  // The sqliteless store: two more parameters, only then (a profile without store sends what it sent before).
  if (profile.store && !baseOnly) {
    if (!input.storeToken) throw new Error("store.url needs FOOTING_DB_TOKEN");
    parameters.storeUrl = profile.store.url;
    parameters.storeToken = input.storeToken;
  }
  return Object.fromEntries(Object.entries(parameters).map(([name, value]) => [name, { value }]));
}

/** The profile of the options: the file (required), then the flags. */
export async function loadProfile(options: Options, env: Record<string, string | undefined>): Promise<Profile> {
  if (!options.profile) {
    throw new Error(
      "give the deployment's profile: --profile <file> (docs/deploy.md#the-profile; the POC's is deploy/poc/profile.json)",
    );
  }
  const path = resolve(options.profile);
  const file = Bun.file(path);
  if (!(await file.exists())) throw new Error(`the profile ${path} does not exist`);
  const profile = resolveProfile({
    profile: await file.json(),
    profileDir: dirname(path),
    env,
    flags: { footingConfig: options.footingConfig, azureDevOpsIdentity: options.azureDevOpsIdentity },
  });
  const missing = missingValues(profile, options.baseOnly);
  if (missing) throw new Error(missing);
  return profile;
}

async function run(command: string[], options: { allowFailure?: boolean } = {}): Promise<string> {
  const full = process.platform === "win32" && command[0] === "az" ? ["cmd", "/c", ...command] : command;
  const child = Bun.spawn(full, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, MSYS_NO_PATHCONV: "1" },
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0 && !options.allowFailure) throw new Error(`${command.slice(0, 4).join(" ")} failed:\n${err.trim()}`);
  return code === 0 ? out.trim() : "";
}
const az = (args: string[], options?: { allowFailure?: boolean }) => run(["az", ...args], options);

async function main(argv: string[]): Promise<number> {
  const options = parseArgs(argv);
  const profile = await loadProfile(options, process.env);
  // Before any change and any az call: a store with no token stops the deploy (exit 2).
  const token = options.baseOnly ? null : storeToken(profile, process.env);
  if (token && "missing" in token) {
    console.error(`deploy: ${token.missing}`);
    return 2;
  }
  // Checked before any change: the config, the GitHub App, the identities.
  const footingConfig = options.baseOnly
    ? undefined
    : await readFootingConfig(profile.footingConfig, { agentPlaneUrl: profile.agentPlaneUrl });
  process.chdir(join(import.meta.dir, ".."));
  const rg = ["--resource-group", profile.resourceGroup];

  if (!options.dryRun && (await run(["git", "status", "--porcelain", "--untracked-files=no"])) !== "") {
    throw new Error("the checkout has uncommitted changes; commit them first");
  }
  const subscription = await az(["account", "show", "--query", "id", "-o", "tsv"]);
  const names = resourceNames(subscription, profile.resourceGroup);
  const version = ((await Bun.file("package.json").json()) as { version: string }).version;
  const tag = options.tag ?? `v${version}-${await run(["git", "rev-parse", "--short", "HEAD"])}`;
  const what = options.baseOnly ? "base resources" : `app ${tag}`;
  console.log(`deploy: ${what} in ${profile.resourceGroup} (storage ${names.storage})`);
  const githubToken = options.baseOnly ? "" : (process.env.GITHUB_READ_TOKEN ?? "");
  const status = statusSettings(process.env.PLATFORM_STATUS_KEY, process.env.PLATFORM_DASHBOARD_IDS);
  if ("warning" in status && status.warning) console.error(`deploy: ${status.warning}`);
  const statusOn = "key" in status ? status : null;
  // Validates every value before any change (throws on a bad one).
  const parameters = templateParameters({
    profile,
    names,
    baseOnly: options.baseOnly,
    keyVault: options.keyVault,
    tag,
    githubToken,
    footingConfig,
    status: statusOn,
    ...(token ? { storeToken: token.token } : {}),
  });
  if (!options.baseOnly) {
    console.log(`deploy: config ${profile.footingConfig} (sha256 ${footingConfig?.sha256.slice(0, 12)})`);
    console.log(
      profile.githubAppId
        ? `deploy: GitHub as the App ${profile.githubAppId} (key in Key Vault)`
        : "deploy: GitHub with GITHUB_READ_TOKEN (no githubAppId)",
    );
    const ado = profile.azureDevOpsIdentityId;
    console.log(`deploy: Azure DevOps as ${ado ? `the identity ${ado}` : "footing-id"}`);
    console.log(
      profile.store
        ? `deploy: store sqliteless ${profile.store.url} (token from FOOTING_DB_TOKEN; no SQLite file, no Litestream)`
        : "deploy: store a SQLite file with Litestream (no store in the profile)",
    );
    if (profile.webhookCallerClientIds.length > 0) {
      console.log(`deploy: hooks accept tokens of ${profile.webhookCallerClientIds.join(", ")}`);
    }
    console.log(
      statusOn
        ? `deploy: platform status on (dashboard IDs: ${statusOn.ids})`
        : "deploy: platform status off (PLATFORM_STATUS_KEY or PLATFORM_DASHBOARD_IDS is not set)",
    );
  }

  if (options.baseOnly) {
    if (!options.dryRun) {
      const group = ["group", "create", "-n", profile.resourceGroup, "-l", profile.location];
      await az([...group, "--tags", "product=footing", "-o", "none"]);
    }
  } else if (!options.dryRun) {
    const image = `${IMAGE_REPOSITORY}:${tag}`;
    if (await imageInRegistry(tag)) {
      console.log(`deploy: the image ${image} is in GHCR`);
    } else if (options.build === "local") {
      console.log(`deploy: --build local: build ${image} with docker buildx and push it (docker login ghcr.io first)`);
      const child = Bun.spawn(localBuildCommand(image), { stdin: "ignore", stdout: "inherit", stderr: "inherit" });
      if ((await child.exited) !== 0) throw new Error(`the local build of ${image} failed (docker buildx)`);
    } else {
      throw new Error(missingImageMessage(image));
    }
  }

  // A relative path: az on Windows does not read a POSIX path. It holds the GitHub token, the config and the store
  // token: deleted below.
  const parametersFile = `.deploy-parameters-${crypto.randomUUID()}.json`;
  const schema = "https://schema.management.azure.com/schemas/2019-04-01/deploymentParameters.json#";
  await Bun.write(parametersFile, JSON.stringify({ $schema: schema, contentVersion: "1.0.0.0", parameters }));
  try {
    const name = options.baseOnly ? "footing-base" : "footing-app";
    const deployment = [
      ...rg,
      "--name",
      name,
      "--template-file",
      "infra/main.bicep",
      "--parameters",
      `@${parametersFile}`,
    ];
    if (options.dryRun) {
      const query = "changes[].{change:changeType, resource:resourceId}";
      console.log(
        await az([
          "deployment",
          "group",
          "what-if",
          ...deployment,
          "--no-pretty-print",
          "--query",
          query,
          "-o",
          "table",
        ]),
      );
      return 0;
    }
    const fqdn = await az([
      "deployment",
      "group",
      "create",
      ...deployment,
      "--query",
      "properties.outputs.fqdn.value",
      "-o",
      "tsv",
    ]);
    if (options.baseOnly) {
      console.log("deploy: base resources are ready");
      if (options.keyVault)
        console.log(`deploy: Key Vault ${names.keyVault}: import the GitHub App key (docs/deploy.md)`);
      if (!profile.cliUploaderPrincipalId) {
        console.log(
          "deploy: no cliUploaderPrincipalId: the release workflow cannot upload the CLI until its deploy app has " +
            "Storage Blob Data Contributor on the container cli (docs/deploy.md#the-cli-release)",
        );
      }
      return 0;
    }
    console.log(`deploy: https://${fqdn} (${tag})`);
    for (let attempt = 0; attempt < 36; attempt++) {
      const health = await fetch(`https://${fqdn}/healthz`).then(
        (response) => (response.ok ? (response.json() as Promise<{ version?: string }>) : null),
        () => null,
      );
      if (health?.version === tag) {
        console.log(`deploy: healthy: ${tag}`);
        return 0;
      }
      await Bun.sleep(5000);
    }
    console.error(`deploy: /healthz did not answer with ${tag}`);
    return 1;
  } finally {
    await Bun.file(parametersFile).delete();
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(`deploy: ${(error as Error).message}`);
      process.exit(1);
    },
  );
}
