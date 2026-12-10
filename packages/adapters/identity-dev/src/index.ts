import type { IdentityProvider, Principal, ServiceCaller } from "@footing/ports";

/** Cookie the web app sets to pick a mock user (local dev only). */
export const DEV_USER_COOKIE = "footing_dev_user";

export interface DevUserSeed {
  userId: string;
  displayName: string;
  upn?: string;
  roles?: Principal["roles"];
  /** Team ids; they become `team:<id>` groups, the way Entra groups map to teams in a deployment. */
  teams?: string[];
}

function cookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}

/**
 * ADR-0010: a fixed user for local dev, or one of the configured mock users picked by a cookie. The mock
 * users all read with the same connections: they change what the web app shows, not what Footing can read.
 * Refuses to start when NODE_ENV=production.
 */
export function devIdentityProvider(
  user: Partial<Principal> = {},
  env: Record<string, string | undefined> = process.env,
  users: DevUserSeed[] = [],
): IdentityProvider {
  if (env.NODE_ENV === "production") throw new Error("identity-dev must not run with NODE_ENV=production");
  const principal: Principal = {
    userId: user.userId ?? "dev-user",
    upn: user.upn ?? "dev@example.com",
    displayName: user.displayName ?? "Local Developer",
    groups: user.groups ?? [],
    roles: user.roles ?? ["viewer", "contributor", "admin", "rule-author"],
  };
  const mocks: Principal[] = users.map((u) => ({
    userId: u.userId,
    upn: u.upn ?? `${u.userId}@example.com`,
    displayName: u.displayName,
    groups: (u.teams ?? []).map((t) => `team:${t}`),
    roles: u.roles ?? ["viewer", "contributor"],
  }));
  return {
    kind: "dev",
    async authenticate(req) {
      const picked = cookie(req, DEV_USER_COOKIE);
      return mocks.find((m) => m.userId === picked) ?? principal;
    },
    devUsers: () => [principal, ...mocks],
  };
}

/**
 * Local dev: a service hook (`/hooks/*`) is accepted as the caller `dev`, the way the dev identity accepts every
 * request as the dev user. `X-MS-CLIENT-PRINCIPAL` is never read: with no Easy Auth in front, anyone could send it.
 * Refuses to start when NODE_ENV=production.
 */
export function devServiceCaller(
  env: Record<string, string | undefined> = process.env,
): (headers: { get(name: string): string | null }) => ServiceCaller {
  if (env.NODE_ENV === "production") throw new Error("identity-dev must not run with NODE_ENV=production");
  return () => ({ ok: true, appId: "dev" });
}
