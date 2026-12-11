// `footing update`: the CLI cannot download a new version by itself. The downloads of a deployed Footing need the
// browser's Entra sign-in (Easy Auth), and the CLI has no sign-in to a Footing server (it runs judge and propose with
// no server at all). So it compares its version with the deployment's open `GET /v1/version` and points to the
// "Install the CLI" page, whose one-line command installs the new version (docs/specs/api.md#the-cli-release).

/** The page of a deployed Footing that installs the CLI. */
export const INSTALL_PAGE_PATH = "/cli";

export interface UpdateDeps {
  /** The running version. */
  version: string;
  /** `--url`, else FOOTING_URL. */
  url?: string;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  out: (line: string) => void;
}

/** The base URL of a Footing deployment, or null when it is not an http(s) URL. */
export function footingBaseUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname))) {
    return null;
  }
  return u.origin;
}

/** Exit codes: 0 the same version, 10 a different one (as `sand update --check`), 1 no answer, 2 no or a bad URL. */
export async function updateCmd(deps: UpdateDeps): Promise<number> {
  const { out } = deps;
  if (!deps.url) {
    out(`footing ${deps.version}`);
    out(
      'To install a new version, open the "Install the CLI" page of your Footing (<your Footing address>/cli) and run ' +
        "its command. To compare versions first: footing update --url <your Footing address> (or set FOOTING_URL).",
    );
    return 2;
  }
  const base = footingBaseUrl(deps.url);
  if (!base) {
    out(`footing update: ${deps.url} is not the https address of a Footing`);
    return 2;
  }
  const doFetch = deps.fetch ?? ((url: string, init?: RequestInit) => fetch(url, init));
  let deployed: string;
  try {
    const res = await doFetch(`${base}/v1/version`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => null)) as { version?: unknown } | null;
    if (!res.ok || typeof body?.version !== "string") throw new Error(`HTTP ${res.status}`);
    deployed = body.version;
  } catch (err) {
    out(`footing update: no version from ${base}/v1/version (${err instanceof Error ? err.message : String(err)})`);
    return 1;
  }
  if (deployed === deps.version) {
    out(`footing ${deps.version} is the version of ${base}: nothing to do`);
    return 0;
  }
  out(`${base} has Footing ${deployed}; this CLI is ${deps.version}.`);
  out(`Install it: open ${base}${INSTALL_PAGE_PATH}, sign in, and run the command for your computer.`);
  return 10;
}
