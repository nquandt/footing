import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  adminsJson,
  agentPlaneIdentityId,
  azureDevOpsIdentityId,
  githubAppSettings,
  loadProfile,
  missingImageMessage,
  missingValues,
  type Profile,
  parseArgs,
  readFootingConfig,
  resolveProfile,
  resourceNames,
  statusSettings,
  storeSettings,
  storeToken,
  templateParameters,
  webhookCallers,
} from "./deploy.ts";

const dir = mkdtempSync(join(tmpdir(), "footing-deploy-"));
const NAMES = { storage: "footingstabc", keyVault: "footingkvabc" };
const BASE = { resourceGroup: "rg-x", location: "westeurope", tenantId: "t-1" };
const profileOf = (given: Record<string, unknown>, env: Record<string, string> = {}): Profile =>
  resolveProfile({ profile: given, profileDir: dir, env, cwd: dir });

test("parses the options", () => {
  expect(parseArgs(["--profile", "p.json", "--tag", "v0.2.0", "--dry-run"])).toEqual({
    profile: "p.json",
    tag: "v0.2.0",
    baseOnly: false,
    keyVault: false,
    dryRun: true,
  });
  expect(parseArgs(["--config", "p.json"]).profile).toBe("p.json"); // the earlier name
  expect(parseArgs(["--footing-config", "f.yaml"]).footingConfig).toBe("f.yaml");
  expect(parseArgs(["--build", "local"]).build).toBe("local");
  expect(() => parseArgs(["--build", "acr"])).toThrow("--build must be local");
  expect(parseArgs(["--base-only"]).baseOnly).toBe(true);
  expect(parseArgs(["--base-only", "--key-vault"]).keyVault).toBe(true);
  expect(() => parseArgs(["--key-vault"])).toThrow("goes with --base-only");
  expect(() => parseArgs(["--tag"])).toThrow("needs a value");
  expect(() => parseArgs(["--nope"])).toThrow("unknown option");
});

test("no profile: the deploy stops and says how to give one; there are no defaults", async () => {
  await expect(loadProfile(parseArgs([]), {})).rejects.toThrow("--profile <file>");
  await expect(loadProfile(parseArgs(["--profile", join(dir, "nope.json")]), {})).rejects.toThrow("does not exist");
  const empty = profileOf({});
  expect(empty.resourceGroup).toBe("");
  expect(empty.tenantId).toBe("");
  const message = missingValues(empty, false) ?? "";
  for (const field of ["resourceGroup", "location", "tenantId", "clientId", "footingConfig"]) {
    expect(message).toContain(`"${field}"`);
  }
  expect(message).toContain("FOOTING_CLIENT_ID");
  // Base mode needs no sign-in app and no config.
  expect(missingValues(profileOf(BASE), true)).toBeNull();
  expect(missingValues(profileOf(BASE), false)).toContain('"clientId"');
});

test("each value: the flag, else the profile, else the environment; unknown fields and wrong types are refused", () => {
  const p = profileOf(
    { ...BASE, clientId: "c-profile", footingConfig: "footing.config.yaml", admins: ["a@x.com"] },
    { FOOTING_CLIENT_ID: "c-env", FOOTING_ADMINS: "b@x.com", FOOTING_WEBHOOK_CALLER_CLIENT_IDS: "w-1, w-2" },
  );
  expect(p.clientId).toBe("c-profile");
  expect(p.admins).toEqual(["a@x.com"]);
  expect(p.webhookCallerClientIds).toEqual(["w-1", "w-2"]);
  expect(p.footingConfig).toBe(join(dir, "footing.config.yaml")); // relative to the profile
  expect(profileOf(BASE, { FOOTING_CLIENT_ID: "c-env", FOOTING_ADMINS: '["b@x.com"]' })).toMatchObject({
    clientId: "c-env",
    admins: ["b@x.com"],
  });
  const flagged = resolveProfile({
    profile: { ...BASE, footingConfig: "a.yaml", azureDevOpsIdentityId: "x" },
    profileDir: join(dir, "profiles"),
    env: {},
    cwd: dir,
    flags: { footingConfig: "b.yaml", azureDevOpsIdentity: `${MI}/` },
  });
  expect(flagged.footingConfig).toBe(join(dir, "b.yaml")); // a flag: relative to the cwd
  expect(flagged.azureDevOpsIdentityId).toBe(MI);
  expect(profileOf({ $comment: "notes", ...BASE }).resourceGroup).toBe("rg-x");
  expect(() => profileOf({ region: "x" })).toThrow('unknown field "region"');
  expect(() => profileOf({ clientId: "" })).toThrow("not empty");
  expect(() => profileOf({ admins: "a@x.com" })).toThrow("list of strings");
  expect(() => profileOf({ webhookCallerClientIds: [1] })).toThrow("list of strings");
  expect(() => resolveProfile({ profile: [], profileDir: dir, env: {} })).toThrow("JSON object");
});

test("names carry a stable suffix within Azure's limits", () => {
  const a = resourceNames("sub-1", "rg-footing");
  expect(a).toEqual(resourceNames("sub-1", "rg-footing"));
  expect(a.storage).toMatch(/^footingst[0-9a-f]{8}$/);
  expect(a.storage.length).toBeLessThanOrEqual(24);
  expect(a.keyVault).toMatch(/^footingkv[0-9a-f]{8}$/);
  expect(a.keyVault.length).toBeLessThanOrEqual(24);
  expect(resourceNames("sub-2", "rg-footing").storage).not.toBe(a.storage);
});

test("admins are UPNs; webhook callers are client IDs", () => {
  expect(adminsJson([])).toBe("[]");
  expect(adminsJson(["a@x.com", "b@x.com"])).toBe('["a@x.com","b@x.com"]');
  const id = "0b6f9a3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
  expect(adminsJson([id, "a@x.com"])).toBe(`["${id}","a@x.com"]`);
  expect(() => adminsJson(["not-an-id"])).toThrow("object ids");
  expect(webhookCallers([id])).toEqual([id]);
  expect(() => webhookCallers(["agentplane"])).toThrow("GUIDs");
});

const CONFIG = `identity: { kind: easyauth }
agent:
  client: { kind: http, baseUrl: https://agentplane.example.com, auth: { type: none } }
  judge: { rulePacks: { repo: "https://github.com/contoso/footing" } }
`;

test("the Footing config: read and checked with Footing's loader; a bad one stops the deploy", async () => {
  const good = join(dir, "good.yaml");
  writeFileSync(good, CONFIG);
  const read = await readFootingConfig(good);
  expect(read.text).toBe(CONFIG);
  expect(read.sha256).toMatch(/^[0-9a-f]{64}$/);
  const bad = join(dir, "bad.yaml");
  writeFileSync(
    bad,
    "agent: { client: { kind: http, baseUrl: https://agentplane.example.com, auth: { type: none } } }\n",
  );
  await expect(readFootingConfig(bad)).rejects.toThrow("agent.judge.rulePacks.repo");
  await expect(readFootingConfig(join(dir, "missing.yaml"))).rejects.toThrow("does not exist");
});

test("the Agent Plane URL: a placeholder in the config needs agentPlaneUrl, which replaces it", async () => {
  const placeholder = join(dir, "placeholder.yaml");
  writeFileSync(placeholder, CONFIG.replace("https://agentplane.example.com", "https://agentplane.example.invalid"));
  await expect(readFootingConfig(placeholder)).rejects.toThrow("FOOTING_AGENT_PLANE_URL");
  await expect(readFootingConfig(placeholder, { agentPlaneUrl: "https://ap.example.com" })).resolves.toBeDefined();
  await expect(readFootingConfig(placeholder, { agentPlaneUrl: "http://ap.example.com" })).rejects.toThrow("https");
  await expect(readFootingConfig(placeholder, { agentPlaneUrl: "https://ap.example.invalid" })).rejects.toThrow(
    "placeholder",
  );
  const profile = profileOf(BASE, { FOOTING_AGENT_PLANE_URL: "https://ap.example.com" });
  expect(profile.agentPlaneUrl).toBe("https://ap.example.com");
  const input = { names: NAMES, tag: "v0.1.0", githubToken: "" };
  expect(templateParameters({ ...input, profile, baseOnly: false }).agentPlaneUrl?.value).toBe(
    "https://ap.example.com",
  );
  expect(templateParameters({ ...input, profile, baseOnly: true }).agentPlaneUrl?.value).toBe("");
  expect(templateParameters({ ...input, profile: profileOf(BASE), baseOnly: false }).agentPlaneUrl?.value).toBe("");
});

test("parameters: the CLI uploader's object id goes to the base deploy only, and must be a GUID", () => {
  const id = "0B6F9A3E-1C2D-4E5F-8A9B-0C1D2E3F4A5B";
  const input = { names: NAMES, tag: "v0.1.0", githubToken: "" };
  const profile = profileOf(BASE, { FOOTING_CLI_UPLOADER_PRINCIPAL_ID: id });
  expect(profile.cliUploaderPrincipalId).toBe(id);
  expect(templateParameters({ ...input, profile, baseOnly: true }).cliUploaderPrincipalId?.value).toBe(
    id.toLowerCase(),
  );
  expect(templateParameters({ ...input, profile, baseOnly: false }).cliUploaderPrincipalId?.value).toBe("");
  expect(templateParameters({ ...input, profile: profileOf(BASE), baseOnly: true }).cliUploaderPrincipalId?.value).toBe(
    "",
  );
  expect(() =>
    templateParameters({
      ...input,
      profile: profileOf({ ...BASE, cliUploaderPrincipalId: "footing-deploy" }),
      baseOnly: true,
    }),
  ).toThrow("object id");
});

test("parameters: base mode deploys no app, no token, no config", () => {
  const params = templateParameters({
    profile: profileOf({ ...BASE, clientId: "c-1", githubAppId: "123", webhookCallerClientIds: ["nope"] }),
    names: NAMES,
    baseOnly: true,
    keyVault: true,
    tag: "v0.1.0",
    githubToken: "tok",
    footingConfig: { text: CONFIG, sha256: "abc" },
  });
  expect(params.deployBase?.value).toBe(true);
  expect(params.deployApp?.value).toBe(false);
  expect(params.githubToken?.value).toBe("");
  expect(params.clientId?.value).toBe("c-1");
  expect(params.deployKeyVault?.value).toBe(true);
  expect(params.keyVaultName?.value).toBe("footingkvabc");
  expect(params.githubAppId?.value).toBe("");
  expect(params.webhookCallerClientIds?.value).toEqual([]);
  expect(params.footingConfig?.value).toBe("");
  expect(params.location?.value).toBe("westeurope");
  expect(params.tenantId?.value).toBe("t-1");
});

test("parameters: an app deploy carries the config, its hash, and the webhook callers through to the Bicep", () => {
  const caller = "0b6f9a3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
  const params = templateParameters({
    profile: profileOf({ ...BASE, clientId: "c-1", admins: ["a@x.com"], webhookCallerClientIds: [caller] }),
    names: NAMES,
    baseOnly: false,
    tag: "v0.2.0",
    githubToken: "",
    footingConfig: { text: CONFIG, sha256: "abc" },
  });
  expect(params.deployApp?.value).toBe(true);
  expect(params.footingConfig?.value).toBe(CONFIG);
  expect(params.footingConfigSha256?.value).toBe("abc");
  expect(params.webhookCallerClientIds?.value).toEqual([caller]);
  expect(params.admins?.value).toBe('["a@x.com"]');
  expect(() =>
    templateParameters({
      profile: profileOf({ ...BASE, webhookCallerClientIds: ["agentplane"] }),
      names: NAMES,
      baseOnly: false,
      tag: "v0.2.0",
      githubToken: "",
    }),
  ).toThrow("GUIDs");
});

test("platform status: both valid is on (lower case, no spaces); none is off; one or a bad one is off with a warning", () => {
  const key = "A".repeat(64);
  const ids = `${"b".repeat(64)}, ${"c".repeat(64)}`;
  expect(statusSettings(key, ids)).toEqual({ key: "a".repeat(64), ids: `${"b".repeat(64)},${"c".repeat(64)}` });
  expect(statusSettings(undefined, undefined)).toEqual({});
  expect(statusSettings("", "")).toEqual({});
  expect(statusSettings(key, "")).toHaveProperty("warning");
  expect(statusSettings("", ids)).toHaveProperty("warning");
  expect(statusSettings("abc", ids)).toHaveProperty("warning");
  expect(statusSettings(key, "nope")).toHaveProperty("warning");

  const input = { names: NAMES, tag: "v0.4.0", githubToken: "", status: { key: "a".repeat(64), ids: "b".repeat(64) } };
  const app = templateParameters({ ...input, profile: profileOf(BASE), baseOnly: false });
  expect(app.platformStatusKey?.value).toBe("a".repeat(64));
  expect(app.platformDashboardIds?.value).toBe("b".repeat(64));
  const base = templateParameters({ ...input, profile: profileOf(BASE), baseOnly: true });
  expect(base.platformStatusKey?.value).toBe("");
  const off = templateParameters({ ...input, status: null, profile: profileOf(BASE), baseOnly: false });
  expect(off.platformStatusKey?.value).toBe("");
  expect(off.platformDashboardIds?.value).toBe("");
});

test("infra/main.bicep opens only /healthz, /v1/version and the ticket download /cli/download", async () => {
  const bicep = await Bun.file(join(import.meta.dir, "../infra/main.bicep")).text();
  expect(bicep).toContain("excludedPaths: ['/healthz', '/v1/version', '/cli/download']");
});

test("infra/main.bicep declares every parameter the deploy sends", async () => {
  const bicep = await Bun.file(join(import.meta.dir, "../infra/main.bicep")).text();
  const params = templateParameters({
    profile: profileOf(BASE),
    names: NAMES,
    baseOnly: false,
    tag: "v0.2.0",
    githubToken: "",
  });
  for (const name of Object.keys(params)) expect(bicep).toMatch(new RegExp(`^param ${name} `, "m"));
});

const KEY_ID = "https://footingkvabc.vault.azure.net/keys/footing-reader/0123456789abcdef0123456789abcdef";
const NO_APP = { githubAppId: "", githubAppKeyId: "", githubAppInstallationId: "" };

test("GitHub App settings: none (the token path), or the App ID with a Key Vault key id", () => {
  expect(githubAppSettings(NO_APP)).toEqual({ appId: "", keyId: "", installationId: "" });
  const app = githubAppSettings({ ...NO_APP, githubAppId: "123456", githubAppKeyId: KEY_ID });
  expect(app).toEqual({ appId: "123456", keyId: KEY_ID, installationId: "" });
  expect(() => githubAppSettings({ ...NO_APP, githubAppId: "123456" })).toThrow("Key Vault key id");
  expect(() => githubAppSettings({ ...NO_APP, githubAppKeyId: KEY_ID })).toThrow("the App ID");
  expect(() => githubAppSettings({ githubAppId: "1", githubAppKeyId: KEY_ID, githubAppInstallationId: "x" })).toThrow(
    "must be a number",
  );
  const fromEnv = profileOf(BASE, { FOOTING_GITHUB_APP_ID: "123456", FOOTING_GITHUB_APP_KEY_ID: KEY_ID });
  const params = templateParameters({
    profile: fromEnv,
    names: NAMES,
    baseOnly: false,
    keyVault: true,
    tag: "v0.1.0",
    githubToken: "",
  });
  expect(params.githubAppId?.value).toBe("123456");
  expect(params.githubAppKeyId?.value).toBe(KEY_ID);
  expect(params.deployKeyVault?.value).toBe(false); // only in base mode
});

const MI =
  "/subscriptions/0b6f9a3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b/resourceGroups/rg-shared/providers/Microsoft.ManagedIdentity/userAssignedIdentities/team-ado-reader";

test("Azure DevOps identity: a resource ID, in any group; empty is footing-id", () => {
  expect(parseArgs(["--azure-devops-identity", MI]).azureDevOpsIdentity).toBe(MI);
  expect(() => parseArgs(["--base-only", "--azure-devops-identity", MI])).toThrow("not --base-only");
  expect(azureDevOpsIdentityId("")).toBe("");
  expect(azureDevOpsIdentityId(` ${MI}/ `)).toBe(MI);
  expect(() => azureDevOpsIdentityId("0b6f9a3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b")).toThrow("resource ID");
  expect(() => azureDevOpsIdentityId(MI.replace("userAssignedIdentities", "vaults"))).toThrow("resource ID");
  expect(profileOf(BASE, { FOOTING_AZURE_DEVOPS_IDENTITY_ID: MI }).azureDevOpsIdentityId).toBe(MI);
  const input = { names: NAMES, tag: "v0.1.0", githubToken: "" };
  const withMi = profileOf({ ...BASE, azureDevOpsIdentityId: MI });
  expect(templateParameters({ ...input, profile: withMi, baseOnly: false }).azureDevOpsIdentityId?.value).toBe(MI);
  expect(templateParameters({ ...input, profile: withMi, baseOnly: true }).azureDevOpsIdentityId?.value).toBe("");
  expect(templateParameters({ ...input, profile: profileOf(BASE), baseOnly: false }).azureDevOpsIdentityId?.value).toBe(
    "",
  );
});

test("Agent Plane identity: optional resource ID from the profile or environment; empty uses footing-id", () => {
  const agentMi = MI.replace("team-ado-reader", "footing-agentplane-id");
  expect(agentPlaneIdentityId("")).toBe("");
  expect(agentPlaneIdentityId(` ${agentMi}/ `)).toBe(agentMi);
  expect(() => agentPlaneIdentityId("0b6f9a3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b")).toThrow("resource ID");
  expect(() => agentPlaneIdentityId(agentMi.replace("userAssignedIdentities", "vaults"))).toThrow("resource ID");
  expect(profileOf(BASE, { FOOTING_AGENT_PLANE_IDENTITY_ID: `${agentMi}/` }).agentPlaneIdentityId).toBe(agentMi);
  expect(
    profileOf({ ...BASE, agentPlaneIdentityId: agentMi }, { FOOTING_AGENT_PLANE_IDENTITY_ID: MI }).agentPlaneIdentityId,
  ).toBe(agentMi);

  const input = { names: NAMES, tag: "v0.1.0", githubToken: "" };
  const withMi = profileOf({ ...BASE, agentPlaneIdentityId: agentMi });
  expect(templateParameters({ ...input, profile: withMi, baseOnly: false }).agentPlaneIdentityId?.value).toBe(agentMi);
  expect(templateParameters({ ...input, profile: withMi, baseOnly: true }).agentPlaneIdentityId?.value).toBe("");
  expect(templateParameters({ ...input, profile: profileOf(BASE), baseOnly: false }).agentPlaneIdentityId?.value).toBe(
    "",
  );
});

test("the POC profile: identifiers only, its config valid; the sign-in app and the GitHub App from the environment", async () => {
  const poc = join(import.meta.dir, "../deploy/poc/profile.json");
  const env = {
    FOOTING_CLIENT_ID: "c-poc",
    FOOTING_TENANT_ID: "t-poc",
    FOOTING_AGENT_PLANE_URL: "https://agentplane.example.com",
  };
  const profile = await loadProfile(parseArgs(["--profile", poc]), env);
  expect(profile).toMatchObject({ resourceGroup: "rg-footing", location: "centralus", clientId: "c-poc" });
  expect(profile).toMatchObject({ tenantId: "t-poc", agentPlaneUrl: "https://agentplane.example.com" });
  expect(profile.footingConfig).toBe(join(import.meta.dir, "../deploy/poc/footing.config.yaml"));
  const config = await readFootingConfig(profile.footingConfig, { agentPlaneUrl: profile.agentPlaneUrl });
  expect(config.text).toContain("https://github.com/nquandt/footing");
  // The config in the repository names no live Agent Plane: without the URL the deploy stops.
  await expect(readFootingConfig(profile.footingConfig)).rejects.toThrow("placeholder");
  await expect(loadProfile(parseArgs(["--profile", poc]), {})).rejects.toThrow('"clientId"');
  await expect(loadProfile(parseArgs(["--profile", poc]), {})).rejects.toThrow('"tenantId"');
});

test("a missing image says how to get it, the local build first", () => {
  const text = missingImageMessage("ghcr.io/nquandt/footing:v1");
  expect(text.indexOf("--build local")).toBeLessThan(text.indexOf("deploy.yml"));
});

// The sqliteless store (docs/deploy.md#the-sqliteless-store).
const STORE = { url: "https://db.example.test/footing/" };

test("store.url: https, no credentials, query or fragment, a path that ends with /; a token in the profile is refused", () => {
  expect(storeSettings(undefined)).toBeUndefined();
  expect(storeSettings(STORE)).toEqual(STORE);
  expect(profileOf({ ...BASE, store: STORE }).store).toEqual(STORE);
  expect(profileOf(BASE).store).toBeUndefined();
  for (const [value, message] of [
    ["https://db.example.test/footing/", "must be an object"],
    [[STORE], "must be an object"],
    [{}, "store.url"],
    [{ url: "" }, "store.url"],
    [{ url: "not a url" }, "must be a URL"],
    [{ url: "http://db.example.test/footing/" }, "https"],
    [{ url: "https://u:p@db.example.test/footing/" }, "credentials"],
    [{ url: "https://db.example.test/footing/?x=1" }, "query"],
    [{ url: "https://db.example.test/footing/?" }, "query"],
    [{ url: "https://db.example.test/footing/#x" }, "fragment"],
    [{ url: "https://db.example.test/footing" }, 'ends with "/"'],
    [{ url: "https://db.example.test/" }, 'ends with "/"'],
    [{ ...STORE, token: "t" }, "FOOTING_DB_TOKEN"],
    [{ ...STORE, authToken: "t" }, "FOOTING_DB_TOKEN"],
    [{ ...STORE, kind: "sqliteless" }, 'unknown field "kind"'],
  ] as const) {
    expect(() => storeSettings(value), JSON.stringify(value)).toThrow(message);
    expect(() => profileOf({ ...BASE, store: value })).toThrow(message);
  }
});

test("store.url from FOOTING_STORE_URL when the profile has no store; the profile field wins", () => {
  expect(profileOf(BASE, { FOOTING_STORE_URL: ` ${STORE.url} ` }).store).toEqual(STORE);
  expect(profileOf(BASE, { FOOTING_STORE_URL: "" }).store).toBeUndefined();
  const other = { url: "https://other.example.test/footing/" };
  expect(profileOf({ ...BASE, store: other }, { FOOTING_STORE_URL: STORE.url }).store).toEqual(other);
  expect(() => profileOf(BASE, { FOOTING_STORE_URL: "http://db.example.test/footing/" })).toThrow("https");
});

test("the store token: only from FOOTING_DB_TOKEN, and required with store", () => {
  expect(storeToken(profileOf(BASE), { FOOTING_DB_TOKEN: "t" })).toBeNull();
  const withStore = profileOf({ ...BASE, store: STORE });
  expect(storeToken(withStore, { FOOTING_DB_TOKEN: " t " })).toEqual({ token: "t" });
  expect(storeToken(withStore, {})).toHaveProperty("missing");
  expect(storeToken(withStore, { FOOTING_DB_TOKEN: " " })).toHaveProperty("missing");
});

test("a profile with store and no FOOTING_DB_TOKEN: the deploy stops with exit 2 before any az call", async () => {
  const config = join(dir, "store-config.yaml");
  writeFileSync(config, "identity: { kind: easyauth }\n");
  const profile = join(dir, "store-profile.json");
  writeFileSync(profile, JSON.stringify({ ...BASE, clientId: "c-1", footingConfig: config, store: STORE }));
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && name !== "FOOTING_DB_TOKEN") env[name] = value;
  }
  // az is not on this PATH: a call to it would fail with exit 1, not 2.
  env.PATH = "";
  env.Path = "";
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "deploy.ts"), "--profile", profile], {
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  expect(stderr).toContain("FOOTING_DB_TOKEN");
  expect(code).toBe(2);
});

test("a profile without store sends the same parameters as before, byte for byte (app and base deploy)", () => {
  // scripts/fixtures/deploy-parameters-baseline.json was written by the deploy before the sqliteless store.
  const id = "0b6f9a3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
  const profile = resolveProfile({
    profile: {
      ...BASE,
      clientId: "c-1",
      footingConfig: "/cfg/footing.config.yaml",
      admins: [id],
      webhookCallerClientIds: [id],
      githubAppId: "123456",
      githubAppKeyId: KEY_ID,
      githubAppInstallationId: "42",
      azureDevOpsIdentityId: MI,
      agentPlaneIdentityId: MI.replace("team-ado-reader", "footing-agentplane-id"),
      agentPlaneUrl: "https://ap.example.com",
      cliUploaderPrincipalId: id,
    },
    profileDir: "/",
    env: { FOOTING_DB_TOKEN: "ignored without store" },
    cwd: "/",
  });
  const common = {
    profile,
    names: NAMES,
    tag: "v0.9.0",
    githubToken: "tok",
    footingConfig: { text: "identity: { kind: easyauth }\n", sha256: "abc" },
    status: { key: "a".repeat(64), ids: "b".repeat(64) },
  };
  const now = {
    app: templateParameters({ ...common, baseOnly: false }),
    base: templateParameters({ ...common, baseOnly: true, keyVault: true }),
  };
  const baseline = readFileSync(join(import.meta.dir, "fixtures/deploy-parameters-baseline.json"), "utf8");
  // The deploy writes the parameters with JSON.stringify (no spaces): compare that text, byte for byte.
  const was = JSON.parse(baseline) as typeof now;
  expect(JSON.stringify(now.app)).toBe(JSON.stringify(was.app));
  expect(JSON.stringify(now.base)).toBe(JSON.stringify(was.base));
});

test("parameters: store sends storeUrl and the token on an app deploy only", () => {
  const input = { names: NAMES, tag: "v0.9.0", githubToken: "" };
  const profile = profileOf({ ...BASE, store: STORE });
  const app = templateParameters({ ...input, profile, baseOnly: false, storeToken: "t" });
  expect(app.storeUrl?.value).toBe(STORE.url);
  expect(app.storeToken?.value).toBe("t");
  expect(() => templateParameters({ ...input, profile, baseOnly: false })).toThrow("FOOTING_DB_TOKEN");
  const base = templateParameters({ ...input, profile, baseOnly: true });
  expect(base.storeUrl).toBeUndefined();
  expect(base.storeToken).toBeUndefined();
});

test("infra/main.bicep: storeUrl swaps the file store for FOOTING_DB_URL and FOOTING_DB_TOKEN (a secret)", async () => {
  const bicep = await Bun.file(join(import.meta.dir, "../infra/main.bicep")).text();
  const params = templateParameters({
    profile: profileOf({ ...BASE, store: STORE }),
    names: NAMES,
    baseOnly: false,
    tag: "v0.9.0",
    githubToken: "",
    storeToken: "t",
  });
  for (const name of Object.keys(params)) expect(bicep).toMatch(new RegExp(`^param ${name} `, "m"));
  expect(bicep).toMatch(/@secure\(\)\n@description\([^\n]*\)\nparam storeToken string = ''/);
  expect(bicep).toContain("{ name: 'FOOTING_DB_TOKEN', secretRef: 'footing-db-token' }");
  // With storeUrl: no replica or Litestream settings, no storage key, no data volume or mount.
  expect(bicep).toContain("var storeEnv = sqliteless\n  ? [");
  expect(bicep).toMatch(/: replicaEnv\n/);
  expect(bicep).toContain("var storeVolumes = sqliteless ? [] :");
  expect(bicep).toContain("var storeMounts = sqliteless ? [] : dataMount");
  expect(bicep).not.toMatch(/^\s+replicaEnv,$/m);
});
