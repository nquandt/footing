import { describe, expect, test } from "bun:test";
import { type ConnectorContext, fixedClock, type RepoRef, silentLogger } from "@footing/ports";
import { checkConnectorContract, type FakeRoute, fakeHttp, json } from "@footing/ports/testing";
import { apiUrlOf, GitHubConfig, githubConnector } from "../src/index.ts";

// Recorded-shape responses (trimmed to the fields the connector reads). No network.
const API = "https://api.github.com";

function ghRepo(name: string, extra: Record<string, unknown> = {}) {
  return {
    node_id: `R_${name}`,
    name,
    full_name: `contoso/${name}`,
    html_url: `https://github.com/contoso/${name}`,
    default_branch: "main",
    archived: false,
    disabled: false,
    fork: false,
    private: true,
    visibility: "private",
    created_at: "2024-01-01T00:00:00Z",
    pushed_at: "2026-11-30T12:00:00Z",
    size: 120,
    ...extra,
  };
}

const ROUTES: FakeRoute[] = [
  {
    match: `GET ${API}/repos/contoso/web/pulls/7`,
    respond: () => json({ number: 7, state: "closed", merged: true, merged_at: "2026-12-10T00:00:00Z" }),
  },
  {
    match: `GET ${API}/repos/contoso/web/pulls/8`,
    respond: () => json({ number: 8, state: "closed", merged_at: null }),
  },
  { match: `GET ${API}/repos/contoso/web/pulls/9`, respond: () => json({ number: 9, state: "open", merged_at: null }) },
  { match: `GET ${API}/repos/contoso/web/pulls/10`, respond: () => json({ message: "Not Found" }, { status: 404 }) },
  { match: `GET ${API}/orgs/contoso`, respond: () => json({ login: "contoso", node_id: "O_contoso" }) },
  {
    match: `GET ${API}/orgs/contoso/repos`,
    respond: (req) =>
      req.url.includes("page=2")
        ? json([ghRepo("legacy", { archived: true, pushed_at: "2023-01-01T00:00:00Z" })])
        : json([ghRepo("web"), ghRepo("api")], {
            headers: {
              link: `<${API}/orgs/contoso/repos?type=all&per_page=100&page=2>; rel="next", <${API}/orgs/contoso/repos?page=2>; rel="last"`,
            },
          }),
  },
  { match: `GET ${API}/users/octo-dev`, respond: () => json({ login: "octo-dev", node_id: "U_octo" }) },
  { match: `GET ${API}/user`, respond: () => json({ login: "octo-dev" }) },
  { match: `GET ${API}/user/repos`, respond: () => json([ghRepo("private-one")]) },
  { match: `GET ${API}/users/someone-else`, respond: () => json({ login: "someone-else", node_id: "U_else" }) },
  {
    match: `GET ${API}/users/someone-else/repos`,
    respond: () => json([ghRepo("public-one", { private: false, visibility: "public" })]),
  },
  {
    match: `GET ${API}/repos/contoso/web/git/trees/main`,
    respond: () =>
      json({
        sha: "abc",
        truncated: false,
        tree: [
          { path: "AGENTS.md", type: "blob", sha: "b1", size: 10 },
          { path: ".github", type: "tree", sha: "t1" },
          { path: ".github/CODEOWNERS", type: "blob", sha: "b2", size: 20 },
          { path: "vendor/lib", type: "commit", sha: "c1" },
        ],
      }),
  },
  {
    match: `GET ${API}/repos/contoso/empty/git/trees/main`,
    respond: () => json({ message: "Git Repository is empty." }, { status: 409 }),
  },
  { match: `GET ${API}/repos/contoso/web/contents/AGENTS.md`, respond: () => new Response("# Agents\n") },
  {
    match: `GET ${API}/repos/contoso/web/contents/.github/CODEOWNERS`,
    respond: () => new Response("* @contoso/web\n"),
  },
  {
    match: /^GET https:\/\/api\.github\.com\/repos\/contoso\/web\/contents\//,
    respond: () => json({ message: "Not Found" }, { status: 404 }),
  },
  { match: `GET ${API}/repos/contoso/web`, respond: () => json(ghRepo("web")) },
  { match: `GET ${API}/repos/contoso/api`, respond: () => json(ghRepo("api", { pushed_at: null })) },
  { match: `GET ${API}/orgs/forbidden`, respond: () => json({ message: "Bad credentials" }, { status: 401 }) },
];

function setup(
  config: Record<string, unknown>,
  env: Record<string, string> = { GITHUB_TOKEN: "ghp_test" },
  credentialRef: string | null = null,
) {
  const http = fakeHttp(ROUTES);
  const ctx: ConnectorContext = {
    connectionId: "gh-contoso",
    credentialRef,
    secrets: { get: async (ref) => env[ref.replace(/^env:/, "")] ?? null },
    http,
    clock: fixedClock("2026-12-08T10:00:00Z"),
    log: silentLogger,
  };
  return { connector: githubConnector.create(GitHubConfig.parse(config), ctx), http };
}

async function all<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

const ref = (name: string): RepoRef => ({
  connectionId: "gh-contoso",
  key: `github:github.com/contoso/${name}`,
  externalId: `R_${name}`,
  name,
  path: `contoso/${name}`,
  defaultBranch: "main",
  namespace: { kind: "org", path: "contoso", externalId: "O_contoso" },
});

describe("github connector", () => {
  test("config: exactly one of org or user; GHES api url", () => {
    expect(GitHubConfig.safeParse({}).success).toBe(false);
    expect(GitHubConfig.safeParse({ org: "a", user: "b" }).success).toBe(false);
    expect(apiUrlOf(GitHubConfig.parse({ org: "contoso" }))).toBe("https://api.github.com");
    expect(apiUrlOf(GitHubConfig.parse({ org: "contoso", host: "ghe.example.com" }))).toBe(
      "https://ghe.example.com/api/v3",
    );
    expect(
      apiUrlOf(GitHubConfig.parse({ org: "contoso", host: "contoso.ghe.com", apiUrl: "https://api.contoso.ghe.com/" })),
    ).toBe("https://api.contoso.ghe.com");
  });

  test("org: namespaces and repos across pages, normalized", async () => {
    const { connector, http } = setup({ org: "contoso" });
    const [ns] = await all(connector.discoverNamespaces());
    expect(ns).toEqual({ kind: "org", path: "contoso", externalId: "O_contoso" });
    const repos = await all(connector.listRepositories(ns as never));
    expect(repos.map((r) => r.path)).toEqual(["contoso/web", "contoso/api", "contoso/legacy"]);
    expect(repos[2]).toMatchObject({
      archived: true,
      visibility: "private",
      defaultBranch: "main",
      pushedAt: "2023-01-01T00:00:00Z",
      sizeKb: 120,
    });
    expect(http.requests[0]?.headers.authorization).toBe("Bearer ghp_test");
    expect(http.requests[0]?.headers["x-github-api-version"]).toBe("2022-11-28");
  });

  test("user account: the token's own account lists private repos via /user/repos", async () => {
    const { connector, http } = setup({ user: "octo-dev" });
    const [ns] = await all(connector.discoverNamespaces());
    expect(ns?.kind).toBe("user");
    const repos = await all(connector.listRepositories(ns as never));
    expect(repos.map((r) => r.name)).toEqual(["private-one"]);
    expect(http.requests.some((r) => r.url.startsWith(`${API}/user/repos?affiliation=owner`))).toBe(true);
  });

  test("another user account: public repos via /users/{u}/repos", async () => {
    const { connector } = setup({ user: "someone-else" });
    const [ns] = await all(connector.discoverNamespaces());
    const repos = await all(connector.listRepositories(ns as never));
    expect(repos.map((r) => [r.name, r.visibility])).toEqual([["public-one", "public"]]);
  });

  test("content: tree skips submodules; read returns bytes or null; empty repo has an empty tree", async () => {
    const { connector, http } = setup({ org: "contoso" });
    const tree = await connector.content?.tree(ref("web"), "main");
    expect(tree?.map((e) => `${e.type}:${e.path}`)).toEqual([
      "blob:AGENTS.md",
      "tree:.github",
      "blob:.github/CODEOWNERS",
    ]);
    const bytes = await connector.content?.read(ref("web"), "main", "AGENTS.md");
    expect(new TextDecoder().decode(bytes ?? new Uint8Array())).toBe("# Agents\n");
    expect(http.requests.at(-1)?.headers.accept).toBe("application/vnd.github.raw+json");
    expect(await connector.content?.read(ref("web"), "main", "CLAUDE.md")).toBeNull();
    expect(await connector.content?.tree(ref("empty"), "main")).toEqual([]);
  });

  test("pulls.read: merged, closed, open, or null when there is no such pull request", async () => {
    const { connector } = setup({ org: "contoso" });
    expect(githubConnector.capabilities).toContain("pulls.read");
    expect(await connector.pulls?.state(ref("web"), 7)).toBe("merged");
    expect(await connector.pulls?.state(ref("web"), 8)).toBe("closed");
    expect(await connector.pulls?.state(ref("web"), 9)).toBe("open");
    expect(await connector.pulls?.state(ref("web"), 10)).toBeNull();
  });

  test("platform facts: pushedAt stands in for the last commit (heuristic) until history.read", async () => {
    const { connector } = setup({ org: "contoso" });
    const facts = Object.fromEntries((await connector.collectPlatformFacts(ref("web"))).map((f) => [f.key, f]));
    expect(facts["repo.archived"]).toEqual({ key: "repo.archived", value: false, confidence: "exact" });
    expect(facts["git.default_branch.last_commit_at"]).toEqual({
      key: "git.default_branch.last_commit_at",
      value: "2026-11-30T12:00:00Z",
      confidence: "heuristic",
    });
    const noPush = Object.fromEntries((await connector.collectPlatformFacts(ref("api"))).map((f) => [f.key, f]));
    expect(noPush["git.default_branch.last_commit_at"]?.confidence).toBe("unavailable");
  });

  test("errors: missing token and HTTP failures throw without leaking the token", async () => {
    const { connector } = setup({ org: "contoso" }, {});
    await expect(all(connector.discoverNamespaces())).rejects.toThrow("no GitHub token: set env:GITHUB_TOKEN");
    const custom = setup({ org: "contoso" }, {}, "env:MY_GH_PAT").connector;
    await expect(all(custom.discoverNamespaces())).rejects.toThrow("set env:MY_GH_PAT");
    const bad = setup({ org: "forbidden" }).connector;
    const err = await all(bad.discoverNamespaces()).catch((e: Error) => e);
    expect(String(err)).toContain("GitHub 401");
    expect(String(err)).not.toContain("ghp_test");
  });

  test("cloneSpec: Basic x-access-token header, the token never in the URL; GHES host", async () => {
    const r: RepoRef = {
      connectionId: "gh-contoso",
      key: "github:github.com/contoso/web",
      externalId: "R_web",
      name: "web",
      path: "contoso/web",
      defaultBranch: "main",
      namespace: { kind: "org", path: "contoso", externalId: "O_contoso" },
    };
    const { connector, http } = setup({ org: "contoso" });
    expect(githubConnector.capabilities).toContain("clone");
    const spec = await connector.clone?.cloneSpec(r, { ttlSeconds: 600 });
    expect(spec?.url).toBe("https://github.com/contoso/web.git");
    expect(spec?.url).not.toContain("ghp_test");
    expect(spec?.headers).toEqual({ Authorization: `Basic ${btoa("x-access-token:ghp_test")}` });
    expect(spec?.expiresAt.toISOString()).toBe("2026-12-08T10:10:00.000Z");
    expect(http.requests).toHaveLength(0); // no API call
    const ghes = await setup({ org: "contoso", host: "ghe.example.com" }).connector.clone?.cloneSpec(r, {
      ttlSeconds: 60,
    });
    expect(ghes?.url).toBe("https://ghe.example.com/contoso/web.git");
    const anon = await setup({ org: "contoso", auth: { type: "none" } }, {}).connector.clone?.cloneSpec(r, {
      ttlSeconds: 60,
    });
    expect(anon?.headers).toEqual({});
  });

  test("passes the connector contract suite", async () => {
    const { connector } = setup({ org: "contoso" });
    expect(await checkConnectorContract(connector, { missingPath: "nope.txt" })).toEqual([]);
  });
});
