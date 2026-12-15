import { beforeEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { type Clock, type ConnectorContext, type RepoRef, silentLogger } from "@footing/ports";
import { type FakeRoute, fakeHttp, json } from "@footing/ports/testing";
import {
  type AppSigner,
  clearInstallationTokenCache,
  createGitHubConnector,
  GitHubConfig,
  githubConnector,
  JWT_SECONDS,
  JWT_SKEW_SECONDS,
  parseKeyVaultKeyId,
  pemSigner,
} from "../src/index.ts";

// GitHub App auth against a fake GitHub (and a fake Key Vault and identity endpoint). No network, no sleeps:
// the clock is a variable the tests move.
const API = "https://api.github.com";
const START = Date.parse("2026-12-08T10:00:00Z");
const HOUR = 60 * 60 * 1000;
const KEY_ID = "https://footing-kv.vault.azure.net/keys/github-app/0123456789abcdef0123456789abcdef";

function ghRepo(owner: string, name: string) {
  return {
    node_id: `R_${name}`,
    name,
    full_name: `${owner}/${name}`,
    html_url: `https://github.com/${owner}/${name}`,
    default_branch: "main",
    private: true,
    visibility: "private",
    pushed_at: "2026-11-30T12:00:00Z",
    size: 1,
  };
}

/** A fake GitHub: installations, tokens numbered ghs_1, ghs_2, … that live one hour from the clock. */
function fakeGitHub(clock: { t: number }, opts: { refuse?: Set<string> } = {}) {
  let minted = 0;
  const routes: FakeRoute[] = [
    { match: `GET ${API}/users/nquandt/installation`, respond: () => json({ id: 42 }) },
    { match: `GET ${API}/orgs/contoso/installation`, respond: () => json({ id: 77 }) },
    { match: `GET ${API}/users/stranger/installation`, respond: () => json({ message: "Not Found" }, { status: 404 }) },
    {
      match: /^POST https:\/\/api\.github\.com\/app\/installations\/(42|77)\/access_tokens$/,
      respond: () => {
        minted++;
        return json({ token: `ghs_${minted}`, expires_at: new Date(clock.t + HOUR).toISOString() }, { status: 201 });
      },
    },
    { match: `GET ${API}/users/nquandt`, respond: () => json({ login: "nquandt", node_id: "U_nq" }) },
    {
      match: `GET ${API}/installation/repositories`,
      respond: (req) => {
        if (opts.refuse?.has(req.headers.authorization ?? ""))
          return json({ message: "Bad credentials" }, { status: 401 });
        return req.url.includes("page=2")
          ? json({ total_count: 3, repositories: [ghRepo("nquandt", "footing-test-c")] })
          : json(
              { total_count: 3, repositories: [ghRepo("nquandt", "footing-test-a"), ghRepo("other", "elsewhere")] },
              { headers: { link: `<${API}/installation/repositories?per_page=100&page=2>; rel="next"` } },
            );
      },
    },
  ];
  return { routes, minted: () => minted };
}

/** Records what it signs; returns a fixed signature. */
function fakeSigner(): AppSigner & { signed: string[] } {
  const signed: string[] = [];
  return {
    signed,
    sign: async (data) => {
      signed.push(new TextDecoder().decode(data));
      return new Uint8Array([1, 2, 3]);
    },
  };
}

function setup(
  config: Record<string, unknown>,
  o: {
    env?: Record<string, string>;
    signer?: AppSigner;
    extraRoutes?: FakeRoute[];
    refuse?: Set<string>;
    credentialRef?: string | null;
  } = {},
) {
  const time = { t: START };
  const gh = fakeGitHub(time, { refuse: o.refuse });
  const http = fakeHttp([...(o.extraRoutes ?? []), ...gh.routes]);
  const clock: Clock = { now: () => new Date(time.t) };
  const env = o.env ?? {};
  const ctx: ConnectorContext = {
    connectionId: "gh-test",
    credentialRef: o.credentialRef ?? null,
    secrets: { get: async (ref) => env[ref.replace(/^(env|kv):(\/\/)?/, "")] ?? null },
    http,
    clock,
    log: silentLogger,
  };
  const make = () => createGitHubConnector(GitHubConfig.parse(config), ctx, o.signer ? { signer: o.signer } : {});
  return { make, http, time, minted: gh.minted };
}

async function all<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
const APP = { type: "app", appId: 123456 };
const NS = { kind: "user", path: "nquandt", externalId: "U_nq" } as const;
const repo: RepoRef = {
  connectionId: "gh-test",
  key: "github:github.com/nquandt/footing-test-a",
  externalId: "R_footing-test-a",
  name: "footing-test-a",
  path: "nquandt/footing-test-a",
  defaultBranch: "main",
  namespace: NS,
};

beforeEach(() => clearInstallationTokenCache());

describe("github connector: GitHub App auth", () => {
  test("config: app auth with a numeric or env App id; key and installation optional", () => {
    const c = GitHubConfig.parse({ user: "nquandt", auth: { type: "app", appId: 123456, installationId: 42 } });
    expect(c.auth).toEqual({ type: "app", appId: "123456", installationId: "42", fallbackToPat: false });
    expect(GitHubConfig.safeParse({ user: "nquandt", auth: { type: "app" } }).success).toBe(false);
    expect(parseKeyVaultKeyId(`${KEY_ID}/`)).toBe(KEY_ID);
    expect(() => parseKeyVaultKeyId("http://footing-kv.vault.azure.net/keys/x")).toThrow("Key Vault key id");
    expect(() => parseKeyVaultKeyId("https://footing-kv.vault.azure.net/secrets/x")).toThrow("Key Vault key id");
  });

  test("JWT: RS256, iss is the App id, iat 60 s back, exp 9 min ahead", async () => {
    const signer = fakeSigner();
    const { make, http } = setup({ user: "nquandt", auth: APP }, { signer });
    await all(make().discoverNamespaces());
    const lookup = http.requests.find((r) => r.url === `${API}/users/nquandt/installation`);
    const jwt = (lookup?.headers.authorization ?? "").replace(/^Bearer /, "");
    const [header, claims, signature] = jwt.split(".");
    expect(decode(header as string)).toEqual({ alg: "RS256", typ: "JWT" });
    const now = START / 1000;
    expect(decode(claims as string)).toEqual({ iat: now - JWT_SKEW_SECONDS, exp: now + JWT_SECONDS, iss: "123456" });
    expect(JWT_SECONDS + JWT_SKEW_SECONDS).toBeLessThanOrEqual(600);
    expect(signature).toBe(Buffer.from([1, 2, 3]).toString("base64url"));
    expect(signer.signed).toEqual([`${header}.${claims}`]);
  });

  test("installation: looked up for the user, a read-only token requested, REST reads with it", async () => {
    const { make, http } = setup({ user: "nquandt", auth: APP }, { signer: fakeSigner() });
    const [ns] = await all(make().discoverNamespaces());
    expect(ns).toEqual({ kind: "user", path: "nquandt", externalId: "U_nq" });
    expect(http.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      `GET ${API}/users/nquandt/installation`,
      `POST ${API}/app/installations/42/access_tokens`,
      `GET ${API}/users/nquandt`,
    ]);
    expect(JSON.parse(http.requests[1]?.body ?? "{}")).toEqual({
      permissions: { contents: "read", metadata: "read", pull_requests: "read" },
    });
    expect(http.requests[2]?.headers.authorization).toBe("Bearer ghs_1");
  });

  test("installation: an App without Pull requests (422) gets a token for Contents and Metadata only", async () => {
    const { make, http } = setup(
      { user: "nquandt", auth: APP },
      {
        signer: fakeSigner(),
        extraRoutes: [
          {
            match: `POST ${API}/app/installations/42/access_tokens`,
            respond: (req) =>
              JSON.parse(req.body ?? "{}").permissions?.pull_requests
                ? json({ message: "The permissions requested are not granted to this installation." }, { status: 422 })
                : json(
                    { token: "ghs_narrow", expires_at: new Date(Date.now() + 3_600_000).toISOString() },
                    { status: 201 },
                  ),
          },
        ],
      },
    );
    const [ns] = await all(make().discoverNamespaces());
    expect(ns?.path).toBe("nquandt");
    const asks = http.requests.filter((r) => r.url.endsWith("/access_tokens")).map((r) => JSON.parse(r.body ?? "{}"));
    expect(asks).toEqual([
      { permissions: { contents: "read", metadata: "read", pull_requests: "read" } },
      { permissions: { contents: "read", metadata: "read" } },
    ]);
    expect(http.requests.at(-1)?.headers.authorization).toBe("Bearer ghs_narrow");
  });

  test("installation: an org uses /orgs/{org}/installation; a set installationId skips the lookup", async () => {
    const org = setup(
      { org: "contoso", auth: APP },
      {
        signer: fakeSigner(),
        extraRoutes: [{ match: `GET ${API}/orgs/contoso`, respond: () => json({ login: "contoso", node_id: "O_c" }) }],
      },
    );
    await all(org.make().discoverNamespaces());
    expect(org.http.requests[0]?.url).toBe(`${API}/orgs/contoso/installation`);
    expect(org.http.requests[1]?.url).toBe(`${API}/app/installations/77/access_tokens`);

    const fixed = setup(
      { user: "nquandt", auth: { ...APP, installationId: "env:GH_INSTALLATION" } },
      {
        signer: fakeSigner(),
        env: { GH_INSTALLATION: "42" },
      },
    );
    await all(fixed.make().discoverNamespaces());
    expect(fixed.http.requests[0]?.url).toBe(`${API}/app/installations/42/access_tokens`);
  });

  test("installation: not installed is a clear error with no token in it", async () => {
    const { make } = setup({ user: "stranger", auth: APP }, { signer: fakeSigner() });
    await expect(all(make().discoverNamespaces())).rejects.toThrow(
      "the GitHub App 123456 is not installed on stranger (HTTP 404)",
    );
  });

  test("listing: /installation/repositories across pages, only the namespace's repos, never /user/repos", async () => {
    const { make, http } = setup({ user: "nquandt", auth: APP }, { signer: fakeSigner() });
    const repos = await all(make().listRepositories(NS));
    expect(repos.map((r) => r.path)).toEqual(["nquandt/footing-test-a", "nquandt/footing-test-c"]);
    expect(repos[0]).toMatchObject({ visibility: "private", defaultBranch: "main", externalId: "R_footing-test-a" });
    const urls = http.requests.map((r) => r.url);
    expect(urls.filter((u) => u.startsWith(`${API}/installation/repositories`))).toHaveLength(2);
    expect(urls.some((u) => /\/user(\/|\?|$)/.test(u))).toBe(false);
  });

  test("token cache: shared across connector instances, renewed 5 minutes before it ends", async () => {
    const { make, time, minted, http } = setup({ user: "nquandt", auth: APP }, { signer: fakeSigner() });
    await all(make().discoverNamespaces());
    time.t = START + 54 * 60 * 1000; // 6 minutes left: still good
    await all(make().discoverNamespaces());
    expect(minted()).toBe(1);
    time.t = START + 55 * 60 * 1000 + 1; // under 5 minutes left: renew
    await all(make().discoverNamespaces());
    expect(minted()).toBe(2);
    expect(http.requests.at(-1)?.headers.authorization).toBe("Bearer ghs_2");
  });

  test("token cache: concurrent reads mint one token", async () => {
    const { make, minted } = setup({ user: "nquandt", auth: APP }, { signer: fakeSigner() });
    const c = make();
    await Promise.all([all(c.discoverNamespaces()), all(c.discoverNamespaces()), all(make().discoverNamespaces())]);
    expect(minted()).toBe(1);
  });

  test("a token GitHub refuses (401) is dropped and a new one is used, once", async () => {
    const refuse = new Set(["Bearer ghs_1"]);
    const { make, minted } = setup({ user: "nquandt", auth: APP }, { signer: fakeSigner(), refuse });
    const repos = await all(make().listRepositories(NS));
    expect(repos).toHaveLength(2);
    expect(minted()).toBe(2);
  });

  test("clone: Basic x-access-token with the installation token; expiry capped at the token's end", async () => {
    const { make, http, time } = setup({ user: "nquandt", auth: APP }, { signer: fakeSigner() });
    const spec = await make().clone?.cloneSpec(repo, { ttlSeconds: 600 });
    expect(spec?.url).toBe("https://github.com/nquandt/footing-test-a.git");
    expect(spec?.url).not.toContain("ghs_");
    expect(spec?.headers).toEqual({ Authorization: `Basic ${btoa("x-access-token:ghs_1")}` });
    expect(spec?.expiresAt.getTime()).toBe(START + 600_000);
    expect(http.requests.map((r) => r.method)).toEqual(["GET", "POST"]); // lookup + token, no repo API call
    time.t = START + 50 * 60 * 1000; // the cached token has 10 minutes left
    const late = await make().clone?.cloneSpec(repo, { ttlSeconds: 3600 });
    expect(late?.expiresAt.getTime()).toBe(START + HOUR);
  });

  test("PEM key from a secret ref: a real RS256 signature GitHub can verify", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs1", format: "pem" }) as string; // the form GitHub hands out
    const { make, http } = setup(
      { user: "nquandt", auth: APP },
      {
        env: { GH_APP_KEY: pem },
        credentialRef: "env:GH_APP_KEY",
      },
    );
    await all(make().discoverNamespaces());
    const jwt = (http.requests[0]?.headers.authorization ?? "").replace(/^Bearer /, "");
    const [h, c, s] = jwt.split(".") as [string, string, string];
    expect(verify("sha256", Buffer.from(`${h}.${c}`), publicKey, Buffer.from(s, "base64url"))).toBe(true);
    expect(() => pemSigner("not a key")).toThrow("not a PEM private key");
  });

  test("Key Vault key: the managed identity's token, then Key Vault signs the JWT digest", async () => {
    const vault: FakeRoute[] = [
      {
        match: /^GET http:\/\/localhost:42356\/msi\/token\?/,
        respond: () => json({ access_token: "mi-token", expires_on: String(START / 1000 + 24 * 3600) }),
      },
      {
        match: `POST ${KEY_ID}/sign?api-version=7.4`,
        respond: () => json({ kid: KEY_ID, value: Buffer.from([9, 9, 9]).toString("base64url") }),
      },
    ];
    const { make, http, time } = setup(
      { user: "nquandt", auth: { type: "app", appId: "env:FOOTING_GITHUB_APP_ID", key: "env:FOOTING_GITHUB_APP_KEY" } },
      {
        extraRoutes: vault,
        env: {
          FOOTING_GITHUB_APP_ID: "123456",
          FOOTING_GITHUB_APP_KEY: `keyvault:${KEY_ID}`,
          IDENTITY_ENDPOINT: "http://localhost:42356/msi/token",
          IDENTITY_HEADER: "identity-secret",
          AZURE_CLIENT_ID: "11111111-2222-3333-4444-555555555555",
        },
      },
    );
    await all(make().discoverNamespaces());
    const [mi, sign, lookup] = http.requests;
    const miUrl = new URL(mi?.url ?? "");
    expect(miUrl.searchParams.get("resource")).toBe("https://vault.azure.net");
    expect(miUrl.searchParams.get("client_id")).toBe("11111111-2222-3333-4444-555555555555");
    expect(miUrl.searchParams.get("api-version")).toBe("2019-08-01");
    expect(mi?.headers["x-identity-header"]).toBe("identity-secret");
    expect(sign?.headers.authorization).toBe("Bearer mi-token");
    const jwt = (lookup?.headers.authorization ?? "").replace(/^Bearer /, "");
    const [h, c, s] = jwt.split(".") as [string, string, string];
    const digest = createHash("sha256").update(`${h}.${c}`).digest("base64url");
    expect(JSON.parse(sign?.body ?? "{}")).toEqual({ alg: "RS256", value: digest });
    expect(s).toBe(Buffer.from([9, 9, 9]).toString("base64url"));
    expect(decode(c).iss).toBe("123456");

    // The next token (after renewal) signs again but reuses the identity token.
    time.t = START + 56 * 60 * 1000;
    await all(make().discoverNamespaces());
    expect(http.requests.filter((r) => r.url.includes("/msi/token"))).toHaveLength(1);
    expect(http.requests.filter((r) => r.url.includes("/sign?"))).toHaveLength(2);
  });

  test("Key Vault refusal is reported without a token", async () => {
    const { make } = setup(
      { user: "nquandt", auth: { ...APP, key: `keyvault:${KEY_ID}` } },
      {
        extraRoutes: [
          { match: /^GET http:\/\/msi\/token\?/, respond: () => json({ access_token: "mi-token", expires_on: "0" }) },
          {
            match: `POST ${KEY_ID}/sign?api-version=7.4`,
            respond: () => json({ error: { code: "Forbidden" } }, { status: 403 }),
          },
        ],
        env: { IDENTITY_ENDPOINT: "http://msi/token", IDENTITY_HEADER: "h" },
      },
    );
    const err = await all(make().discoverNamespaces()).catch((e: Error) => e);
    expect(String(err)).toContain("Key Vault refused to sign: HTTP 403 Forbidden");
    expect(String(err)).not.toContain("mi-token");
  });

  test("no App settings: fallbackToPat reads with the token; without it, a clear error", async () => {
    const config = { user: "nquandt", auth: { type: "app", appId: "env:FOOTING_GITHUB_APP_ID", fallbackToPat: true } };
    const withPat = setup(config, {
      env: { GITHUB_TOKEN: "ghp_test" },
      extraRoutes: [
        { match: `GET ${API}/user`, respond: () => json({ login: "nquandt" }) },
        { match: `GET ${API}/user/repos`, respond: () => json([ghRepo("nquandt", "footing-test-a")]) },
      ],
    });
    const repos = await all(withPat.make().listRepositories(NS));
    expect(repos.map((r) => r.name)).toEqual(["footing-test-a"]);
    expect(withPat.http.requests.every((r) => r.headers.authorization === "Bearer ghp_test")).toBe(true);
    const spec = await withPat.make().clone?.cloneSpec(repo, { ttlSeconds: 60 });
    expect(spec?.headers).toEqual({ Authorization: `Basic ${btoa("x-access-token:ghp_test")}` });

    const strict = setup({ user: "nquandt", auth: { type: "app", appId: "env:FOOTING_GITHUB_APP_ID" } });
    await expect(all(strict.make().discoverNamespaces())).rejects.toThrow(
      "no GitHub App id: set env:FOOTING_GITHUB_APP_ID",
    );
    const noKey = setup({ user: "nquandt", auth: APP });
    await expect(all(noKey.make().discoverNamespaces())).rejects.toThrow("no GitHub App key");
  });

  test("the module's create accepts app auth", () => {
    const parsed = githubConnector.configSchema.parse({ user: "nquandt", auth: { type: "app", appId: "Iv1.abc" } });
    expect(parsed.auth.type).toBe("app");
  });
});
