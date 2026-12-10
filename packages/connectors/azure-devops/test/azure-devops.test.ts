import { describe, expect, test } from "bun:test";
import { type ConnectorContext, fixedClock, type RepoRef, silentLogger } from "@footing/ports";
import { checkConnectorContract, type FakeRoute, fakeHttp, json } from "@footing/ports/testing";
import { AzureDevOpsConfig, azureDevOpsConnector } from "../src/index.ts";

// Recorded-shape responses from Azure DevOps REST 7.1 (trimmed). No network.
const ORG = "https://dev.azure.com/contoso";
const PAYMENTS = { id: "p-1", name: "Payments", visibility: "private" };
const SANDBOX = { id: "p-2", name: "Sandbox", visibility: "private" };

function adoRepo(id: string, name: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    name,
    webUrl: `${ORG}/Payments/_git/${name}`,
    remoteUrl: `${ORG}/Payments/_git/${name}`,
    defaultBranch: "refs/heads/main",
    isDisabled: false,
    size: 20480,
    project: PAYMENTS,
    ...extra,
  };
}

const ROUTES: FakeRoute[] = [
  {
    match: /^GET https:\/\/dev\.azure\.com\/contoso\/_apis\/projects\?/,
    respond: (req) =>
      req.url.includes("continuationToken=next1")
        ? json({ count: 1, value: [SANDBOX] })
        : json({ count: 1, value: [PAYMENTS] }, { headers: { "x-ms-continuationtoken": "next1" } }),
  },
  {
    match: /^GET https:\/\/dev\.azure\.com\/contoso\/p-1\/_apis\/git\/repositories\?/,
    respond: () =>
      json({
        count: 2,
        value: [
          adoRepo("r-1", "payments-api"),
          adoRepo("r-2", "old-batch", { isDisabled: true, defaultBranch: undefined }),
        ],
      }),
  },
  {
    match:
      /^GET https:\/\/dev\.azure\.com\/contoso\/Payments\/_apis\/git\/repositories\/r-1\/items\?.*recursionLevel=Full/,
    respond: () =>
      json({
        count: 4,
        value: [
          { path: "/", isFolder: true, gitObjectType: "tree", objectId: "t0" },
          { path: "/AGENTS.md", gitObjectType: "blob", objectId: "b1" },
          { path: "/src", isFolder: true, gitObjectType: "tree", objectId: "t1" },
          { path: "/src/Program.cs", gitObjectType: "blob", objectId: "b2" },
        ],
      }),
  },
  {
    match:
      /^GET https:\/\/dev\.azure\.com\/contoso\/Payments\/_apis\/git\/repositories\/r-1\/items\?path=%2FAGENTS\.md/,
    respond: () => new Response("# Payments API\n"),
  },
  {
    match: /^GET https:\/\/dev\.azure\.com\/contoso\/Payments\/_apis\/git\/repositories\/r-1\/items\?path=/,
    respond: () => json({ message: "TF401174: The item could not be found" }, { status: 404 }),
  },
  {
    match: /^GET https:\/\/dev\.azure\.com\/contoso\/Payments\/_apis\/git\/repositories\/r-1\/commits\?/,
    respond: () => json({ count: 1, value: [{ commitId: "c0ffee", committer: { date: "2026-10-01T08:30:00Z" } }] }),
  },
  {
    match: /^GET https:\/\/dev\.azure\.com\/contoso\/Payments\/_apis\/git\/repositories\/r-1\?/,
    respond: () => json(adoRepo("r-1", "payments-api")),
  },
  {
    match: /^GET https:\/\/dev\.azure\.com\/contoso\/Payments\/_apis\/git\/repositories\/r-2\?/,
    respond: () => json(adoRepo("r-2", "old-batch", { isDisabled: true, defaultBranch: undefined })),
  },
];

function setup(
  config: Record<string, unknown>,
  env: Record<string, string> = { AZURE_DEVOPS_PAT: "pat123", AZURE_DEVOPS_TOKEN: "eyJ.entra" },
  routes = ROUTES,
) {
  const http = fakeHttp(routes);
  const ctx: ConnectorContext = {
    connectionId: "ado-contoso",
    credentialRef: null,
    secrets: { get: async (ref) => env[ref.replace(/^env:/, "")] ?? null },
    http,
    clock: fixedClock("2026-12-08T10:00:00Z"),
    log: silentLogger,
  };
  return { connector: azureDevOpsConnector.create(AzureDevOpsConfig.parse(config), ctx), http };
}

async function all<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

const ref = (id: string, name: string): RepoRef => ({
  connectionId: "ado-contoso",
  key: `azure-devops:dev.azure.com/contoso/Payments/${name}`,
  externalId: id,
  name,
  path: `contoso/Payments/${name}`,
  defaultBranch: "main",
  namespace: { kind: "project", path: "contoso/Payments", externalId: "p-1" },
});

describe("azure devops connector", () => {
  test("projects across continuation pages, filtered by config", async () => {
    const everything = await all(setup({ organization: "contoso" }).connector.discoverNamespaces());
    expect(everything.map((n) => n.path)).toEqual(["contoso/Payments", "contoso/Sandbox"]);
    const only = await all(setup({ organization: "contoso", projects: ["payments"] }).connector.discoverNamespaces());
    expect(only).toEqual([{ kind: "project", path: "contoso/Payments", externalId: "p-1", displayName: "Payments" }]);
  });

  test("repos normalized with org/project/repo paths", async () => {
    const { connector, http } = setup({ organization: "contoso", projects: ["Payments"] });
    const [ns] = await all(connector.discoverNamespaces());
    const repos = await all(connector.listRepositories(ns as never));
    expect(repos.map((r) => r.path)).toEqual(["contoso/Payments/payments-api", "contoso/Payments/old-batch"]);
    expect(repos[0]).toMatchObject({
      externalId: "r-1",
      defaultBranch: "main",
      archived: false,
      disabled: false,
      visibility: "private",
      sizeKb: 20,
    });
    expect(repos[1]).toMatchObject({ disabled: true, defaultBranch: null });
    expect(http.requests.every((r) => r.url.includes("api-version=7.1"))).toBe(true);
  });

  test("auth: PAT as Basic, Entra token as Bearer", async () => {
    const pat = setup({ organization: "contoso" });
    await all(pat.connector.discoverNamespaces());
    expect(pat.http.requests[0]?.headers.authorization).toBe(`Basic ${btoa(":pat123")}`);
    const bearer = setup({ organization: "contoso", auth: { type: "bearer" } });
    await all(bearer.connector.discoverNamespaces());
    expect(bearer.http.requests[0]?.headers.authorization).toBe("Bearer eyJ.entra");
    const missing = setup({ organization: "contoso", auth: { type: "bearer" } }, {});
    await expect(all(missing.connector.discoverNamespaces())).rejects.toThrow("set env:AZURE_DEVOPS_TOKEN");
  });

  test("a sign-in redirect (bad credential) is an error, not an empty result", async () => {
    const { connector } = setup({ organization: "contoso" }, undefined, [
      { match: /_apis\/projects/, respond: () => new Response("<html>sign in</html>", { status: 203 }) },
    ]);
    await expect(all(connector.discoverNamespaces())).rejects.toThrow("rejected the credential");
  });

  test("content: tree without the root entry, file reads, missing files are null", async () => {
    const { connector } = setup({ organization: "contoso" });
    const tree = await connector.content?.tree(ref("r-1", "payments-api"), "main");
    expect(tree?.map((e) => `${e.type}:${e.path}`)).toEqual(["blob:AGENTS.md", "tree:src", "blob:src/Program.cs"]);
    const bytes = await connector.content?.read(ref("r-1", "payments-api"), "main", "AGENTS.md");
    expect(new TextDecoder().decode(bytes ?? new Uint8Array())).toBe("# Payments API\n");
    expect(await connector.content?.read(ref("r-1", "payments-api"), "main", "CODEOWNERS")).toBeNull();
  });

  test("platform facts: last change from the default branch head commit", async () => {
    const { connector } = setup({ organization: "contoso" });
    const facts = Object.fromEntries(
      (await connector.collectPlatformFacts(ref("r-1", "payments-api"))).map((f) => [f.key, f]),
    );
    expect(facts["git.default_branch.last_commit_at"]).toMatchObject({
      value: "2026-10-01T08:30:00.000Z",
      confidence: "exact",
    });
    expect(facts["git.default_branch.head_sha"]?.value).toBe("c0ffee");
    expect(facts["repo.archived"]).toMatchObject({ value: false, confidence: "derived" });
    const empty = Object.fromEntries(
      (await connector.collectPlatformFacts(ref("r-2", "old-batch"))).map((f) => [f.key, f]),
    );
    expect(empty["repo.disabled"]?.value).toBe(true);
    expect(empty["git.default_branch.last_commit_at"]).toMatchObject({ value: null, confidence: "unavailable" });
  });

  test("cloneSpec: the _git URL with no credential in it; bearer or Basic :<pat> as a header", async () => {
    const r: RepoRef = {
      connectionId: "ado-contoso",
      key: "azure-devops:dev.azure.com/contoso/Payments/billing api",
      externalId: "r-1",
      name: "billing api",
      path: "contoso/Payments/billing api",
      defaultBranch: "main",
      namespace: { kind: "project", path: "contoso/Payments", externalId: "p-1" },
    };
    const pat = await setup({ organization: "contoso" }).connector.clone?.cloneSpec(r, { ttlSeconds: 60 });
    expect(pat?.url).toBe("https://dev.azure.com/contoso/Payments/_git/billing%20api");
    expect(pat?.url).not.toContain("pat123");
    expect(pat?.headers).toEqual({ Authorization: `Basic ${btoa(":pat123")}` });
    const bearer = await setup({ organization: "contoso", auth: { type: "bearer" } }).connector.clone?.cloneSpec(r, {
      ttlSeconds: 60,
    });
    expect(bearer?.headers).toEqual({ Authorization: "Bearer eyJ.entra" });
    expect(bearer?.blobLimitFilter).toBe(false); // the server refuses blob:limit with HTTP 400
    expect(azureDevOpsConnector.capabilities).toContain("clone");
  });

  test("passes the connector contract suite", async () => {
    const { connector } = setup({ organization: "contoso", projects: ["Payments"] });
    expect(await checkConnectorContract(connector, { missingPath: "nope.txt" })).toEqual([]);
  });
});
