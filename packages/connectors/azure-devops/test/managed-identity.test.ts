import { beforeEach, describe, expect, test } from "bun:test";
import type { Clock, ConnectorContext, Logger, RepoRef } from "@footing/ports";
import { type FakeRoute, fakeHttp, json } from "@footing/ports/testing";
import {
  AZURE_DEVOPS_RESOURCE,
  AzureDevOpsConfig,
  azureDevOpsConnector,
  clearManagedIdentityTokenCache,
  NO_IDENTITY_ENDPOINT,
} from "../src/index.ts";

// Managed-identity auth: tokens from a fake Container Apps identity endpoint, a fake Azure DevOps, a clock the test
// moves. No network, no timers.

const ENDPOINT = "http://localhost:42356/msi/token";
const IDENTITY_HEADER = "identity-header-secret";
const CLIENT_ID = "0b6f9a3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
const START = Date.parse("2026-12-09T10:00:00Z");
const HOUR = 60 * 60 * 1000;
const TOKEN_LIFE_S = 24 * 60 * 60;

const PROJECTS = { count: 1, value: [{ id: "p-1", name: "Payments", visibility: "private" }] };

/** A clock the test sets. */
function movingClock(start: number): Clock & { set(ms: number): void } {
  let now = start;
  return { now: () => new Date(now), set: (ms) => (now = ms) };
}

function setup(
  config: Record<string, unknown>,
  opts: {
    env?: Record<string, string>;
    identity?: FakeRoute["respond"];
    ado?: FakeRoute["respond"];
  } = {},
) {
  const clock = movingClock(START);
  const logged: string[] = [];
  const log: Logger = {
    debug: (m, d) => logged.push(`${m} ${JSON.stringify(d ?? {})}`),
    info: (m, d) => logged.push(`${m} ${JSON.stringify(d ?? {})}`),
    warn: (m, d) => logged.push(`${m} ${JSON.stringify(d ?? {})}`),
    error: (m, d) => logged.push(`${m} ${JSON.stringify(d ?? {})}`),
  };
  let issued = 0;
  const routes: FakeRoute[] = [
    {
      match: /^GET http:\/\/localhost:42356\/msi\/token\?/,
      respond:
        opts.identity ??
        (() => {
          issued++;
          const expiresOn = Math.floor(clock.now().getTime() / 1000) + TOKEN_LIFE_S;
          return json({
            access_token: `mi-token-${issued}`,
            expires_on: String(expiresOn),
            resource: AZURE_DEVOPS_RESOURCE,
            token_type: "Bearer",
          });
        }),
    },
    {
      match: /^GET https:\/\/dev\.azure\.com\/contoso\/_apis\/projects\?/,
      respond: opts.ado ?? (() => json(PROJECTS)),
    },
  ];
  const http = fakeHttp(routes);
  const env = opts.env ?? { IDENTITY_ENDPOINT: ENDPOINT, IDENTITY_HEADER };
  const ctx: ConnectorContext = {
    connectionId: "ado-contoso",
    credentialRef: null,
    secrets: { get: async (ref) => env[ref.replace(/^env:/, "")] ?? null },
    http,
    clock,
    log,
  };
  const make = () => azureDevOpsConnector.create(AzureDevOpsConfig.parse(config), ctx);
  return { connector: make(), make, http, clock, logged };
}

async function all<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

const identityCalls = (http: ReturnType<typeof fakeHttp>) => http.requests.filter((r) => r.url.startsWith(ENDPOINT));
const adoCalls = (http: ReturnType<typeof fakeHttp>) =>
  http.requests.filter((r) => r.url.startsWith("https://dev.azure.com/"));

const repo: RepoRef = {
  connectionId: "ado-contoso",
  key: "azure-devops:dev.azure.com/contoso/Payments/payments-api",
  externalId: "r-1",
  name: "payments-api",
  path: "contoso/Payments/payments-api",
  defaultBranch: "main",
  namespace: { kind: "project", path: "contoso/Payments", externalId: "p-1" },
};

beforeEach(() => clearManagedIdentityTokenCache());

describe("azure devops: managed-identity auth", () => {
  test("config: the type with an optional client id (a GUID or a ref)", () => {
    const parse = (auth: unknown) => AzureDevOpsConfig.parse({ organization: "contoso", auth }).auth;
    expect(parse({ type: "managed-identity" })).toEqual({ type: "managed-identity" });
    expect(parse({ type: "managed-identity", clientId: CLIENT_ID })).toEqual({
      type: "managed-identity",
      clientId: CLIENT_ID,
    });
    expect(parse({ type: "managed-identity", clientId: "env:FOOTING_AZURE_DEVOPS_CLIENT_ID" })).toEqual({
      type: "managed-identity",
      clientId: "env:FOOTING_AZURE_DEVOPS_CLIENT_ID",
    });
    expect(() => parse({ type: "managed-identity", clientId: "footing-id" })).toThrow("GUID");
    expect(() => parse({ type: "managed-identity", clientId: "" })).toThrow();
    expect(AzureDevOpsConfig.parse({ organization: "contoso" }).auth).toEqual({ type: "pat" });
  });

  test("asks the identity endpoint with its header, the API version, the resource and the client id", async () => {
    const { connector, http } = setup({
      organization: "contoso",
      auth: { type: "managed-identity", clientId: CLIENT_ID },
    });
    await all(connector.discoverNamespaces());
    const [call] = identityCalls(http);
    const url = new URL(call?.url ?? "");
    expect(`${url.origin}${url.pathname}`).toBe(ENDPOINT);
    expect(url.searchParams.get("api-version")).toBe("2019-08-01");
    expect(url.searchParams.get("resource")).toBe("499b84ac-1321-427f-aa17-267ca6975798");
    expect(url.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(call?.headers["x-identity-header"]).toBe(IDENTITY_HEADER);
    expect(adoCalls(http)[0]?.headers.authorization).toBe("Bearer mi-token-1");
  });

  test("no client id: the system-assigned identity (no client_id in the request)", async () => {
    const { connector, http } = setup({ organization: "contoso", auth: { type: "managed-identity" } });
    await all(connector.discoverNamespaces());
    expect(new URL(identityCalls(http)[0]?.url ?? "").searchParams.has("client_id")).toBe(false);
  });

  test("a client id ref is resolved; unset or not a GUID is a clear error", async () => {
    const ref = { type: "managed-identity", clientId: "env:FOOTING_AZURE_DEVOPS_CLIENT_ID" };
    const env = { IDENTITY_ENDPOINT: ENDPOINT, IDENTITY_HEADER };
    const ok = setup(
      { organization: "contoso", auth: ref },
      { env: { ...env, FOOTING_AZURE_DEVOPS_CLIENT_ID: CLIENT_ID } },
    );
    await all(ok.connector.discoverNamespaces());
    expect(new URL(identityCalls(ok.http)[0]?.url ?? "").searchParams.get("client_id")).toBe(CLIENT_ID);
    const unset = setup({ organization: "contoso", auth: ref }, { env });
    await expect(all(unset.connector.discoverNamespaces())).rejects.toThrow("set env:FOOTING_AZURE_DEVOPS_CLIENT_ID");
    const bad = setup({ organization: "contoso", auth: ref }, { env: { ...env, FOOTING_AZURE_DEVOPS_CLIENT_ID: "x" } });
    await expect(all(bad.connector.discoverNamespaces())).rejects.toThrow("is not a GUID");
  });

  test("the token is cached across calls and connectors, and renewed 5 minutes before it ends", async () => {
    const { connector, make, http, clock } = setup({
      organization: "contoso",
      auth: { type: "managed-identity", clientId: CLIENT_ID },
    });
    await all(connector.discoverNamespaces());
    await all(make().discoverNamespaces()); // collect makes a connector per job
    expect(identityCalls(http)).toHaveLength(1);

    clock.set(START + TOKEN_LIFE_S * 1000 - 6 * 60 * 1000); // 6 minutes left: still good
    await all(connector.discoverNamespaces());
    expect(identityCalls(http)).toHaveLength(1);

    clock.set(START + TOKEN_LIFE_S * 1000 - 4 * 60 * 1000); // 4 minutes left: renew
    await all(connector.discoverNamespaces());
    expect(identityCalls(http)).toHaveLength(2);
    expect(adoCalls(http).map((r) => r.headers.authorization)).toEqual([
      "Bearer mi-token-1",
      "Bearer mi-token-1",
      "Bearer mi-token-1",
      "Bearer mi-token-2",
    ]);
  });

  test("parallel calls share one token request", async () => {
    const { connector, http } = setup({
      organization: "contoso",
      auth: { type: "managed-identity", clientId: CLIENT_ID },
    });
    await Promise.all([all(connector.discoverNamespaces()), all(connector.discoverNamespaces())]);
    expect(identityCalls(http)).toHaveLength(1);
  });

  test("expires_in is used when expires_on is missing", async () => {
    let n = 0;
    const { connector, http, clock } = setup(
      { organization: "contoso", auth: { type: "managed-identity", clientId: CLIENT_ID } },
      { identity: () => json({ access_token: `in-token-${++n}`, expires_in: "3600" }) },
    );
    await all(connector.discoverNamespaces());
    clock.set(START + HOUR - 6 * 60 * 1000);
    await all(connector.discoverNamespaces());
    expect(identityCalls(http)).toHaveLength(1);
    clock.set(START + HOUR - 4 * 60 * 1000);
    await all(connector.discoverNamespaces());
    expect(identityCalls(http)).toHaveLength(2);
  });

  test("a token Azure DevOps refuses is dropped; the next call asks for a new one", async () => {
    let refuse = true;
    const { connector, http } = setup(
      { organization: "contoso", auth: { type: "managed-identity", clientId: CLIENT_ID } },
      { ado: () => (refuse ? new Response("<html>sign in</html>", { status: 203 }) : json(PROJECTS)) },
    );
    const err = await all(connector.discoverNamespaces()).catch((e: Error) => e);
    expect(String(err)).toContain("rejected the credential");
    expect(String(err)).not.toContain("mi-token");
    refuse = false;
    await all(connector.discoverNamespaces());
    expect(identityCalls(http)).toHaveLength(2);
    expect(adoCalls(http).at(-1)?.headers.authorization).toBe("Bearer mi-token-2");
  });

  test("no identity endpoint (a laptop): a clear error that names bearer and pat", async () => {
    const { connector, http } = setup(
      { organization: "contoso", auth: { type: "managed-identity", clientId: CLIENT_ID } },
      { env: {} },
    );
    await expect(all(connector.discoverNamespaces())).rejects.toThrow(NO_IDENTITY_ENDPOINT);
    expect(NO_IDENTITY_ENDPOINT).toContain('"bearer"');
    expect(NO_IDENTITY_ENDPOINT).toContain('"pat"');
    expect(NO_IDENTITY_ENDPOINT).toContain("IDENTITY_ENDPOINT");
    expect(http.requests).toHaveLength(0);
    // The endpoint without its header is not enough either.
    const half = setup(
      { organization: "contoso", auth: { type: "managed-identity" } },
      { env: { IDENTITY_ENDPOINT: ENDPOINT } },
    );
    await expect(all(half.connector.discoverNamespaces())).rejects.toThrow("IDENTITY_HEADER");
  });

  test("a refusal from the endpoint: the status and Entra's code, never the body or the header", async () => {
    const { connector, logged } = setup(
      { organization: "contoso", auth: { type: "managed-identity", clientId: CLIENT_ID } },
      {
        identity: () =>
          json(
            { error: "invalid_request", error_description: "Identity not found leaked-detail access_token=abc" },
            { status: 400 },
          ),
      },
    );
    const err = await all(connector.discoverNamespaces()).catch((e: Error) => e);
    expect(String(err)).toContain("HTTP 400 invalid_request");
    expect(String(err)).toContain(CLIENT_ID);
    expect(String(err)).not.toContain("leaked-detail");
    expect(String(err)).not.toContain(IDENTITY_HEADER);
    expect(logged.join("\n")).not.toContain(IDENTITY_HEADER);
  });

  test("a 200 with no token or no expiry is an error", async () => {
    const noToken = setup(
      { organization: "contoso", auth: { type: "managed-identity" } },
      { identity: () => json({ expires_on: "1" }) },
    );
    await expect(all(noToken.connector.discoverNamespaces())).rejects.toThrow("refused a token");
    const noExpiry = setup(
      { organization: "contoso", auth: { type: "managed-identity" } },
      { identity: () => json({ access_token: "secret-no-expiry" }) },
    );
    const err = await all(noExpiry.connector.discoverNamespaces()).catch((e: Error) => e);
    expect(String(err)).toContain("no expiry");
    expect(String(err)).not.toContain("secret-no-expiry");
  });

  test("the token is never logged", async () => {
    const { connector, logged } = setup({
      organization: "contoso",
      auth: { type: "managed-identity", clientId: CLIENT_ID },
    });
    await all(connector.discoverNamespaces());
    await connector.clone?.cloneSpec(repo, { ttlSeconds: 600 });
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.join("\n")).not.toContain("mi-token");
    expect(logged.join("\n")).not.toContain(IDENTITY_HEADER);
  });

  test("cloneSpec: bearer header with the identity token, none in the URL, not past the token's end", async () => {
    const { connector, clock } = setup({
      organization: "contoso",
      auth: { type: "managed-identity", clientId: CLIENT_ID },
    });
    const spec = await connector.clone?.cloneSpec(repo, { ttlSeconds: 600 });
    expect(spec?.url).toBe("https://dev.azure.com/contoso/Payments/_git/payments-api");
    expect(spec?.url).not.toContain("mi-token");
    expect(spec?.headers).toEqual({ Authorization: "Bearer mi-token-1" });
    expect(spec?.blobLimitFilter).toBe(false);
    expect(spec?.expiresAt.getTime()).toBe(START + 600 * 1000);
    // 6 minutes left on the token, a 1-hour clone: the spec ends with the token.
    clock.set(START + TOKEN_LIFE_S * 1000 - 6 * 60 * 1000);
    const late = await connector.clone?.cloneSpec(repo, { ttlSeconds: 3600 });
    expect(late?.headers).toEqual({ Authorization: "Bearer mi-token-1" });
    expect(late?.expiresAt.getTime()).toBe(START + TOKEN_LIFE_S * 1000);
  });
});
