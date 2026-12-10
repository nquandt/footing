#!/usr/bin/env bun
/**
 * Deploy Footing to the POC in its own resource group (ADR-0021): infra/main.bicep declares the Azure resources;
 * this script drives it, as the platform's products do.
 *
 *   bun scripts/deploy.ts                     build the image if it is missing, then deploy the app
 *   bun scripts/deploy.ts --tag v0.2.0        the release tag (the image tag)
 *   bun scripts/deploy.ts --base-only         make or update the base resources only (the owner; the first time)
 *   bun scripts/deploy.ts --base-only --key-vault   also the Key Vault for the GitHub App key (docs/deploy.md)
 *   bun scripts/deploy.ts --dry-run           print the plan and run `az deployment group what-if`; change nothing
 *   bun scripts/deploy.ts --config <file>     a profile (JSON, outside the repository) over the defaults below
 *   bun scripts/deploy.ts --azure-devops-identity <resource id>
 *                                             attach an existing user-assigned managed identity that reads Azure DevOps
 *                                             (e.g. a shared one of the team); default FOOTING_AZURE_DEVOPS_IDENTITY_ID,
 *                                             else footing-id reads Azure DevOps (docs/deploy.md)
 *
 * The app deploy needs FOOTING_CLIENT_ID (or "clientId" in the profile): the Entra app "Footing (POC)" (docs/deploy.md). The app
 * deploy reads FOOTING_ADMINS (JSON list of UPNs) and how Footing reads GitHub: the GitHub App "Footing Reader"
 * (FOOTING_GITHUB_APP_ID, FOOTING_GITHUB_APP_KEY_ID: the Key Vault key id, optional FOOTING_GITHUB_APP_INSTALLATION_ID),
 * or else GITHUB_READ_TOKEN (a token; the fallback while the App is not set up).
 * Needs: az (signed in), bun, git. The app deploy needs Contributor of the group; --base-only makes the group
 * and the AcrPull role assignment, so it needs Owner of the group (or of the subscription, the first time).
 */
import { createHash } from "node:crypto";
import { join } from "node:path";

/** The POC. A profile (--config) can replace any of these; it has identifiers only, never a credential. */
export const DEFAULTS = {
  resourceGroup: "rg-footing",
  location: "centralus",
  tenantId: "aaece457-d7cf-42f5-8442-90cd75395c78",
  clientId: process.env.FOOTING_CLIENT_ID ?? "",
};
export type Profile = typeof DEFAULTS;

export interface Options {
  tag?: string;
  baseOnly: boolean;
  /** With --base-only: also make the Key Vault for the GitHub App key. */
  keyVault: boolean;
  dryRun: boolean;
  config?: string;
  /** The resource ID of a user-assigned managed identity that reads Azure DevOps. */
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
    else if (arg === "--config") options.config = value();
    else if (arg === "--azure-devops-identity") options.azureDevOpsIdentity = value();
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

/** The defaults, then the profile. An unknown field or a value that is not a string is refused. */
export function mergeProfile(profile: unknown): Profile {
  const given = profile ?? {};
  if (typeof given !== "object" || Array.isArray(given)) throw new Error("the profile must be a JSON object");
  const merged: Profile = { ...DEFAULTS };
  for (const [key, value] of Object.entries(given)) {
    if (!(key in DEFAULTS)) throw new Error(`the profile has an unknown field "${key}"`);
    if (typeof value !== "string" || value === "") {
      throw new Error(`the profile field "${key}" must be a string that is not empty`);
    }
    merged[key as keyof Profile] = value;
  }
  return merged;
}

/** The names with a suffix: the first 8 hex of sha256("<subscription>/<group>"), as the platform's products. */
export function resourceNames(subscription: string, resourceGroup: string) {
  const suffix = createHash("sha256").update(`${subscription}/${resourceGroup}`).digest("hex").slice(0, 8);
  return { registry: `footing${suffix}`, storage: `footingst${suffix}`, keyVault: `footingkv${suffix}` };
}
export type Names = ReturnType<typeof resourceNames>;

export interface GitHubApp {
  appId: string;
  /** The Key Vault key id of the App's private key (not the key). */
  keyId: string;
  installationId: string;
}

/**
 * The GitHub App settings from the environment, all identifiers (none is a secret). None set: Footing reads with
 * GITHUB_READ_TOKEN. Set: the App ID and the key id are both needed.
 */
export function githubAppSettings(env: Record<string, string | undefined>): GitHubApp {
  const app = {
    appId: (env.FOOTING_GITHUB_APP_ID ?? "").trim(),
    keyId: (env.FOOTING_GITHUB_APP_KEY_ID ?? "").trim(),
    installationId: (env.FOOTING_GITHUB_APP_INSTALLATION_ID ?? "").trim(),
  };
  if (!app.appId && !app.keyId && !app.installationId) return app;
  if (!/^[0-9]{1,20}$/.test(app.appId)) throw new Error("FOOTING_GITHUB_APP_ID must be the App ID (a number)");
  if (!/^https:\/\/[a-z0-9-]+\.vault\.azure\.net\/keys\/[A-Za-z0-9-]{1,127}(\/[0-9a-f]{32})?$/.test(app.keyId)) {
    throw new Error(
      "FOOTING_GITHUB_APP_KEY_ID must be a Key Vault key id: https://<vault>.vault.azure.net/keys/<name>/<version>",
    );
  }
  if (app.installationId && !/^[0-9]{1,20}$/.test(app.installationId)) {
    throw new Error("FOOTING_GITHUB_APP_INSTALLATION_ID must be a number");
  }
  return app;
}

const IDENTITY_ID =
  /^\/subscriptions\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/resourceGroups\/[-\w._()]{1,90}\/providers\/Microsoft\.ManagedIdentity\/userAssignedIdentities\/[-\w]{3,128}$/i;

/**
 * The user-assigned managed identity that reads Azure DevOps: the flag, else FOOTING_AZURE_DEVOPS_IDENTITY_ID, as a
 * resource ID. Empty: Footing's own identity footing-id reads Azure DevOps.
 */
export function azureDevOpsIdentityId(flag: string | undefined, env: Record<string, string | undefined>): string {
  const id = (flag ?? env.FOOTING_AZURE_DEVOPS_IDENTITY_ID ?? "").trim().replace(/\/+$/, "");
  if (id && !IDENTITY_ID.test(id)) {
    throw new Error(
      "the Azure DevOps identity must be the resource ID of a user-assigned managed identity: " +
        "/subscriptions/<sub>/resourceGroups/<group>/providers/Microsoft.ManagedIdentity/userAssignedIdentities/<name>",
    );
  }
  return id;
}

/** FOOTING_ADMINS: a JSON list of UPNs, or a comma-separated one. Returned as JSON. */
export function adminsJson(raw: string | undefined): string {
  const text = (raw ?? "").trim();
  if (text === "") return "[]";
  const list = text.startsWith("[") ? (JSON.parse(text) as unknown) : text.split(",").map((s) => s.trim());
  if (!Array.isArray(list) || !list.every((s) => typeof s === "string" && s.includes("@"))) {
    throw new Error("FOOTING_ADMINS must be UPNs: a JSON list or comma-separated");
  }
  return JSON.stringify(list);
}

/** The parameters of infra/main.bicep, as an ARM parameters file. */
export function templateParameters(input: {
  profile: Profile;
  names: Names;
  baseOnly: boolean;
  keyVault?: boolean;
  tag: string;
  admins: string;
  githubToken: string;
  githubApp?: GitHubApp;
  /** The resource ID of a user-assigned identity that reads Azure DevOps; empty: footing-id. */
  azureDevOpsIdentityId?: string;
}): Record<string, { value: string | boolean }> {
  const { profile, names } = input;
  const parameters: Record<string, string | boolean> = {
    location: profile.location,
    registryName: names.registry,
    storageName: names.storage,
    deployBase: input.baseOnly,
    deployApp: !input.baseOnly,
    imageTag: input.tag,
    tenantId: profile.tenantId,
    clientId: profile.clientId,
    admins: input.admins,
    githubToken: input.githubToken,
    keyVaultName: names.keyVault,
    deployKeyVault: input.baseOnly && (input.keyVault ?? false),
    githubAppId: input.githubApp?.appId ?? "",
    githubAppKeyId: input.githubApp?.keyId ?? "",
    githubAppInstallationId: input.githubApp?.installationId ?? "",
    azureDevOpsIdentityId: input.baseOnly ? "" : (input.azureDevOpsIdentityId ?? ""),
  };
  return Object.fromEntries(Object.entries(parameters).map(([name, value]) => [name, { value }]));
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
  const profile = mergeProfile(options.config ? await Bun.file(options.config).json() : undefined);
  if (!options.baseOnly && !profile.clientId) {
    throw new Error(
      'set FOOTING_CLIENT_ID (or "clientId" in the profile): the Entra app "Footing (POC)" (docs/deploy.md)',
    );
  }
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
  console.log(`deploy: ${what} in ${profile.resourceGroup} (registry ${names.registry}, storage ${names.storage})`);
  const githubApp = options.baseOnly ? githubAppSettings({}) : githubAppSettings(process.env);
  if (!options.baseOnly) {
    console.log(
      githubApp.appId
        ? `deploy: GitHub as the App ${githubApp.appId} (key in Key Vault)`
        : "deploy: GitHub with GITHUB_READ_TOKEN (no FOOTING_GITHUB_APP_ID)",
    );
  }
  const adoIdentity = options.baseOnly ? "" : azureDevOpsIdentityId(options.azureDevOpsIdentity, process.env);
  if (!options.baseOnly) {
    console.log(`deploy: Azure DevOps as ${adoIdentity ? `the identity ${adoIdentity}` : "footing-id"}`);
  }

  if (options.baseOnly) {
    if (!options.dryRun) {
      const group = ["group", "create", "-n", profile.resourceGroup, "-l", profile.location];
      await az([...group, "--tags", "product=footing", "-o", "none"]);
    }
  } else if (!options.dryRun) {
    const image = `footing:${tag}`;
    const show = ["acr", "repository", "show", "-n", names.registry, "--image", image];
    const digest = await az([...show, "--query", "digest", "-o", "tsv"], { allowFailure: true });
    if (digest === "") {
      console.log(`deploy: build ${names.registry}.azurecr.io/${image}`);
      await az(["acr", "build", "-r", names.registry, "-t", image, "--no-logs", "-o", "none", "."]);
    }
  }

  // A relative path: az on Windows does not read a POSIX path. It holds the GitHub token: deleted below.
  const parametersFile = `.deploy-parameters-${crypto.randomUUID()}.json`;
  const parameters = templateParameters({
    profile,
    names,
    baseOnly: options.baseOnly,
    keyVault: options.keyVault,
    tag,
    admins: adminsJson(process.env.FOOTING_ADMINS),
    githubToken: options.baseOnly ? "" : (process.env.GITHUB_READ_TOKEN ?? ""),
    githubApp,
    azureDevOpsIdentityId: adoIdentity,
  });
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
