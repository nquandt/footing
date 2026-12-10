import { expect, test } from "bun:test";
import {
  adminsJson,
  azureDevOpsIdentityId,
  DEFAULTS,
  githubAppSettings,
  mergeProfile,
  parseArgs,
  resourceNames,
  templateParameters,
} from "./deploy.ts";

test("parses the options", () => {
  expect(parseArgs(["--tag", "v0.2.0", "--dry-run"])).toEqual({
    tag: "v0.2.0",
    baseOnly: false,
    keyVault: false,
    dryRun: true,
  });
  expect(parseArgs(["--base-only"]).baseOnly).toBe(true);
  expect(parseArgs(["--base-only", "--key-vault"]).keyVault).toBe(true);
  expect(() => parseArgs(["--key-vault"])).toThrow("goes with --base-only");
  expect(() => parseArgs(["--tag"])).toThrow("needs a value");
  expect(() => parseArgs(["--nope"])).toThrow("unknown option");
});

test("a profile replaces defaults and refuses unknown fields", () => {
  const p = mergeProfile({ clientId: "c-1", resourceGroup: "rg-other" });
  expect(p).toEqual({ ...DEFAULTS, clientId: "c-1", resourceGroup: "rg-other" });
  expect(() => mergeProfile({ clientId: "c", region: "x" })).toThrow('unknown field "region"');
  expect(() => mergeProfile({ clientId: "" })).toThrow("not empty");
  expect(() => mergeProfile([])).toThrow("JSON object");
});

test("names carry a stable suffix within Azure's limits", () => {
  const a = resourceNames("sub-1", "rg-footing");
  expect(a).toEqual(resourceNames("sub-1", "rg-footing"));
  expect(a.registry).toMatch(/^footing[0-9a-f]{8}$/);
  expect(a.storage).toMatch(/^footingst[0-9a-f]{8}$/);
  expect(a.storage.length).toBeLessThanOrEqual(24);
  expect(a.keyVault).toMatch(/^footingkv[0-9a-f]{8}$/);
  expect(a.keyVault.length).toBeLessThanOrEqual(24);
  expect(resourceNames("sub-2", "rg-footing").registry).not.toBe(a.registry);
});

test("admins: JSON or comma-separated UPNs", () => {
  expect(adminsJson(undefined)).toBe("[]");
  expect(adminsJson("a@x.com, b@x.com")).toBe('["a@x.com","b@x.com"]');
  expect(adminsJson('["a@x.com"]')).toBe('["a@x.com"]');
  expect(() => adminsJson("not-an-upn")).toThrow("UPNs");
});

test("parameters: base mode deploys no app and no token", () => {
  const params = templateParameters({
    profile: { ...DEFAULTS, clientId: "c-1" },
    names: { registry: "footingabc", storage: "footingstabc", keyVault: "footingkvabc" },
    baseOnly: true,
    keyVault: true,
    tag: "v0.1.0",
    admins: "[]",
    githubToken: "",
  });
  expect(params.deployBase?.value).toBe(true);
  expect(params.deployApp?.value).toBe(false);
  expect(params.githubToken?.value).toBe("");
  expect(params.clientId?.value).toBe("c-1");
  expect(params.deployKeyVault?.value).toBe(true);
  expect(params.keyVaultName?.value).toBe("footingkvabc");
  expect(params.githubAppId?.value).toBe("");
});

const KEY_ID = "https://footingkvabc.vault.azure.net/keys/footing-reader/0123456789abcdef0123456789abcdef";

test("GitHub App settings: none (the token path), or the App ID with a Key Vault key id", () => {
  expect(githubAppSettings({})).toEqual({ appId: "", keyId: "", installationId: "" });
  const app = githubAppSettings({ FOOTING_GITHUB_APP_ID: "123456", FOOTING_GITHUB_APP_KEY_ID: KEY_ID });
  expect(app).toEqual({ appId: "123456", keyId: KEY_ID, installationId: "" });
  expect(() => githubAppSettings({ FOOTING_GITHUB_APP_ID: "123456" })).toThrow("Key Vault key id");
  expect(() => githubAppSettings({ FOOTING_GITHUB_APP_KEY_ID: KEY_ID })).toThrow("the App ID");
  expect(() =>
    githubAppSettings({
      FOOTING_GITHUB_APP_ID: "1",
      FOOTING_GITHUB_APP_KEY_ID: KEY_ID,
      FOOTING_GITHUB_APP_INSTALLATION_ID: "x",
    }),
  ).toThrow("must be a number");
  const params = templateParameters({
    profile: { ...DEFAULTS, clientId: "c-1" },
    names: { registry: "footingabc", storage: "footingstabc", keyVault: "footingkvabc" },
    baseOnly: false,
    keyVault: true,
    tag: "v0.1.0",
    admins: "[]",
    githubToken: "",
    githubApp: app,
  });
  expect(params.githubAppId?.value).toBe("123456");
  expect(params.githubAppKeyId?.value).toBe(KEY_ID);
  expect(params.deployKeyVault?.value).toBe(false); // only in base mode
});

const MI =
  "/subscriptions/0b6f9a3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b/resourceGroups/rg-shared/providers/Microsoft.ManagedIdentity/userAssignedIdentities/team-ado-reader";

test("Azure DevOps identity: the flag, else the environment, as a resource ID; empty is footing-id", () => {
  expect(parseArgs(["--azure-devops-identity", MI]).azureDevOpsIdentity).toBe(MI);
  expect(() => parseArgs(["--base-only", "--azure-devops-identity", MI])).toThrow("not --base-only");
  expect(azureDevOpsIdentityId(undefined, {})).toBe("");
  expect(azureDevOpsIdentityId(undefined, { FOOTING_AZURE_DEVOPS_IDENTITY_ID: ` ${MI}/ ` })).toBe(MI);
  expect(azureDevOpsIdentityId(MI, { FOOTING_AZURE_DEVOPS_IDENTITY_ID: "other" })).toBe(MI);
  expect(() => azureDevOpsIdentityId("0b6f9a3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b", {})).toThrow("resource ID");
  expect(() => azureDevOpsIdentityId(MI.replace("userAssignedIdentities", "vaults"), {})).toThrow("resource ID");
  const input = {
    profile: { ...DEFAULTS, clientId: "c-1" },
    names: { registry: "footingabc", storage: "footingstabc", keyVault: "footingkvabc" },
    tag: "v0.1.0",
    admins: "[]",
    githubToken: "",
    azureDevOpsIdentityId: MI,
  };
  expect(templateParameters({ ...input, baseOnly: false }).azureDevOpsIdentityId?.value).toBe(MI);
  expect(templateParameters({ ...input, baseOnly: true }).azureDevOpsIdentityId?.value).toBe("");
  expect(
    templateParameters({ ...input, baseOnly: false, azureDevOpsIdentityId: undefined }).azureDevOpsIdentityId?.value,
  ).toBe("");
});
