import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { CLI_FILES, CLI_VERSION_PATTERN, type CliInfoDto, CliManifest, type CliTicketDto } from "@footing/api-contract";
import type { Context, Env, Hono } from "hono";

// The Footing CLI release (docs/specs/api.md#the-cli-release): the release workflow uploads the programs to a private
// Blob container, and the server hands them out to people with a Footing role. Nothing but a known file of a valid
// version is ever read from the store, so no path a client sends reaches it. The ticket lets a terminal command
// (curl, Invoke-WebRequest) download one file without the browser's sign-in, as Sand does.

/** One file of the store: its bytes as a stream, and its size when the store knows it. */
export interface CliObject {
  body: ReadableStream<Uint8Array>;
  size: number | null;
}

/** Where the release folders and latest.json are: a Blob container when deployed, a folder locally and in tests. */
export interface CliStore {
  /** The object at `path` (`latest.json` or `<version>/<file>`), or null when there is none. */
  open(path: string): Promise<CliObject | null>;
}

/** The path of a release file in the store, or null when the version or the file name is not a valid one. */
export function cliPath(version: string, file: string): string | null {
  if (!CLI_VERSION_PATTERN.test(version) || !CLI_FILES.includes(file)) return null;
  return `${version}/${file}`;
}

/** A folder with the same layout as the container (FOOTING_CLI_DIR): local runs and tests. */
export function dirCliStore(dir: string): CliStore {
  return {
    async open(path) {
      const file = Bun.file(join(dir, ...path.split("/")));
      if (!(await file.exists())) return null;
      return { body: file.stream(), size: file.size };
    },
  };
}

/** The Blob service API version the server reads with. */
export const BLOB_API_VERSION = "2023-11-03";
/** The audience of an Entra token for Blob Storage. */
export const STORAGE_RESOURCE = "https://storage.azure.com/";

/**
 * A private Blob container, read with an Entra token of the app's managed identity (Storage Blob Data Reader on the
 * container; docs/deploy.md#the-cli-release). No account key: the token is the only credential.
 */
export function blobCliStore(opts: {
  account: string;
  container: string;
  token: { get(): Promise<{ token: string }>; forget(token: string): Promise<void> };
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}): CliStore {
  if (!/^[a-z0-9]{3,24}$/.test(opts.account)) throw new Error(`not a storage account name: ${opts.account}`);
  if (!/^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){2,62}$/.test(opts.container)) {
    throw new Error(`not a blob container name: ${opts.container}`);
  }
  const doFetch = opts.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  const base = `https://${opts.account}.blob.core.windows.net/${opts.container}`;
  return {
    async open(path) {
      const { token } = await opts.token.get();
      const url = `${base}/${path.split("/").map(encodeURIComponent).join("/")}`;
      const res = await doFetch(url, {
        headers: { authorization: `Bearer ${token}`, "x-ms-version": BLOB_API_VERSION },
      });
      if (res.status === 404) {
        await res.body?.cancel();
        return null;
      }
      if (!res.ok || !res.body) {
        await res.body?.cancel();
        if (res.status === 401 || res.status === 403) await opts.token.forget(token);
        throw new Error(`blob storage refused ${path}: HTTP ${res.status}`);
      }
      const length = Number(res.headers.get("content-length") ?? "");
      return { body: res.body, size: Number.isFinite(length) && length >= 0 ? length : null };
    },
  };
}

/** The manifest at `path` (latest.json or `<version>/manifest.json`), or null when there is none. Throws on a bad one. */
export async function readManifest(store: CliStore, path: string): Promise<CliManifest | null> {
  const object = await store.open(path);
  if (!object) return null;
  const text = await new Response(object.body).text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${path} is not JSON`);
  }
  const parsed = CliManifest.safeParse(json);
  if (!parsed.success) {
    throw new Error(`${path} is not a CLI manifest: ${parsed.error.issues.map((i) => i.path.join(".")).join(", ")}`);
  }
  return parsed.data;
}

/** A download ticket is good for this long. */
export const CLI_TICKET_MS = 10 * 60 * 1000;

interface TicketClaims {
  /** The version. */
  v: string;
  /** The file name. */
  f: string;
  /** The end, in milliseconds since 1970. */
  exp: number;
}

/**
 * Sealed download tickets: `<claims>.<HMAC-SHA256>`, both base64url. The key lives only in this process (one replica,
 * docs/deploy.md): the server keeps no list of tickets, and a restart ends the open ones (the page makes a new one).
 */
export function cliTickets(key: Uint8Array = randomBytes(32)) {
  const mac = (data: string) => createHmac("sha256", key).update(`footing-cli-ticket\u0000${data}`).digest();
  return {
    seal(claims: TicketClaims): string {
      const data = Buffer.from(JSON.stringify(claims)).toString("base64url");
      return `${data}.${mac(data).toString("base64url")}`;
    },
    /** The claims of a good ticket at `now`, else null (a bad seal, an unknown file, or too old). */
    open(ticket: string, now: number): TicketClaims | null {
      const m = /^([A-Za-z0-9_-]{1,400})\.([A-Za-z0-9_-]{43})$/.exec(ticket);
      if (!m?.[1] || !m[2]) return null;
      const given = Buffer.from(m[2], "base64url");
      const want = mac(m[1]);
      if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
      let claims: Partial<TicketClaims>;
      try {
        claims = JSON.parse(Buffer.from(m[1], "base64url").toString("utf8")) as Partial<TicketClaims>;
      } catch {
        return null;
      }
      const { v, f, exp } = claims;
      if (typeof v !== "string" || typeof f !== "string" || typeof exp !== "number") return null;
      if (!cliPath(v, f) || now >= exp) return null;
      return { v, f, exp };
    },
  };
}
export type CliTickets = ReturnType<typeof cliTickets>;

function problem(status: number, title: string, detail?: string) {
  return new Response(JSON.stringify({ type: "about:blank", title, status, detail }), {
    status,
    headers: { "content-type": "application/problem+json" },
  });
}

/** The CLI download path that needs no sign-in (Easy Auth excludes it; infra/main.bicep). */
export const CLI_DOWNLOAD_PATH = "/cli/download";

/**
 * The routes: `GET /api/v1/cli`, `GET /api/v1/cli/<version>/<file>`, `POST /api/v1/cli/<version>/<file>/ticket` (all
 * behind the `/api/*` sign-in and role check of app.ts), and `GET /cli/download?ticket=` (the ticket is the only
 * permission; it reads no principal). `store` null: the deployment serves no CLI (404, `configured: false`).
 */
export function cliRoutes<E extends Env>(
  app: Hono<E>,
  deps: { store: CliStore | null; tickets: CliTickets; now: () => Date },
) {
  const { store, tickets } = deps;

  async function serve(c: Context<E>, version: string, file: string): Promise<Response> {
    const path = cliPath(version, file);
    if (!path) return problem(404, "Not found", "no such CLI file");
    if (!store) return problem(404, "Not found", "this Footing serves no CLI");
    const manifest = file === "manifest.json" ? null : await readManifest(store, `${version}/manifest.json`);
    const listed = manifest?.files.find((f) => f.name === file);
    if (file !== "manifest.json" && file !== "SHA256SUMS" && !listed) {
      return problem(404, "Not found", `no ${file} in release ${version}`);
    }
    const object = await store.open(path);
    if (!object) return problem(404, "Not found", `no ${file} in release ${version}`);
    const headers: Record<string, string> = {
      "content-type": file.endsWith(".json") ? "application/json" : listed ? "application/octet-stream" : "text/plain",
      "content-disposition": `attachment; filename="${file}"`,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    };
    if (object.size !== null) headers["content-length"] = String(object.size);
    if (listed) headers["x-footing-sha256"] = listed.sha256;
    return c.body(object.body, 200, headers);
  }

  app.get("/api/v1/cli", async (c) => {
    const body: CliInfoDto = {
      configured: store !== null,
      latest: store ? await readManifest(store, "latest.json") : null,
    };
    c.header("cache-control", "private, no-store");
    return c.json(body);
  });

  app.get("/api/v1/cli/:version/:file", (c) => serve(c, c.req.param("version"), c.req.param("file")));

  app.post("/api/v1/cli/:version/:file/ticket", (c) => {
    const version = c.req.param("version");
    const file = c.req.param("file");
    if (!cliPath(version, file)) return problem(404, "Not found", "no such CLI file");
    if (!store) return problem(404, "Not found", "this Footing serves no CLI");
    const exp = deps.now().getTime() + CLI_TICKET_MS;
    const body: CliTicketDto = {
      path: `${CLI_DOWNLOAD_PATH}?ticket=${tickets.seal({ v: version, f: file, exp })}`,
      expiresAt: new Date(exp).toISOString(),
    };
    return c.json(body, 201);
  });

  app.get(CLI_DOWNLOAD_PATH, (c) => {
    const claims = tickets.open(c.req.query("ticket") ?? "", deps.now().getTime());
    if (!claims) {
      return problem(
        401,
        "Unauthorized",
        "the ticket is not valid or too old: get a new command from the Install the CLI page",
      );
    }
    return serve(c, claims.v, claims.f);
  });
}

/**
 * The store of the environment: FOOTING_CLI_ACCOUNT and FOOTING_CLI_CONTAINER (the deploy sets them; read with the
 * managed identity), else FOOTING_CLI_DIR (a folder), else none.
 */
export function cliStoreFromEnv(
  env: Record<string, string | undefined>,
  blob: (account: string, container: string) => CliStore,
): CliStore | null {
  const account = env.FOOTING_CLI_ACCOUNT?.trim();
  const container = env.FOOTING_CLI_CONTAINER?.trim();
  if (account && container) return blob(account, container);
  if (account || container) throw new Error("FOOTING_CLI_ACCOUNT and FOOTING_CLI_CONTAINER go together");
  const dir = env.FOOTING_CLI_DIR?.trim();
  return dir ? dirCliStore(dir) : null;
}
