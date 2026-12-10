import { expect, test } from "bun:test";
import { join } from "node:path";
import { loadConfig } from "@footing/config";
import { AzureDevOpsConfig } from "@footing/connector-azure-devops";
import { GitHubConfig } from "@footing/connector-github";

// The deployed config (deploy/poc/footing.config.yaml) must load, and its GitHub connection must read as the App.
test("the POC config reads GitHub as the App, with no token fallback", () => {
  const { config } = loadConfig({ path: join(import.meta.dir, "../../../deploy/poc/footing.config.yaml"), env: {} });
  const gh = config.connections.find((c) => c.id === "gh-test");
  expect(gh?.credentialRef ?? null).toBeNull();
  const parsed = GitHubConfig.parse(gh?.config);
  expect(parsed.auth).toEqual({
    type: "app",
    appId: "env:FOOTING_GITHUB_APP_ID",
    key: "env:FOOTING_GITHUB_APP_KEY",
    installationId: "env:FOOTING_GITHUB_APP_INSTALLATION_ID",
    fallbackToPat: false,
  });
  // The judge's runs read the rule packs from this repository, at the default tag scheme.
  expect(config.agent.judge.rulePacks).toEqual({
    repo: "https://github.com/nquandt/footing",
    tag: "rulepacks/{id}/v{version}",
  });
});

test("an azure-devops connection with managed-identity auth parses", () => {
  const parsed = AzureDevOpsConfig.parse({
    organization: "contoso",
    projects: ["Payments"],
    auth: { type: "managed-identity", clientId: "env:FOOTING_AZURE_DEVOPS_CLIENT_ID" },
  });
  expect(parsed.auth).toEqual({ type: "managed-identity", clientId: "env:FOOTING_AZURE_DEVOPS_CLIENT_ID" });
});
