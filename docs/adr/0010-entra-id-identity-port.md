# ADR-0010: Entra ID sign-in through an IdentityProvider port

- Status: Proposed
- Date: 2026-12-07

## Context

Internal users sign in with Entra ID. The app needs a user identity (for attribution on PRs and
audit), group membership (for team mapping and admin roles), and a no-Azure path for local dev.

## Decision

- In Azure, use **Container Apps built-in authentication** with the Entra provider. The server reads
  the `X-MS-CLIENT-PRINCIPAL` header that the platform injects on authenticated paths. Machine paths
  (`/internal/*` for runners, `/api/events/*`, `/api/webhooks/*`) are listed in the auth config's
  `excludedPaths`; the server authenticates them itself and ignores any principal header on them.
- The server depends on an **`IdentityProvider` port** returning `{userId, upn, displayName, groups}`.
  Adapters: `identity-easyauth` (Azure), `identity-dev` (fixed user from env, local only, refuses to
  start when `NODE_ENV=production`).
- **Roles** in the POC: `viewer` (all employees), `contributor` (can start proposals and open PRs for
  repos their team owns or where they're a recent contributor), `admin` (connections, policies),
  `rule-author` (publish rule packs). Roles map from Entra groups via configuration.

*Amended 2026-12-10 (release 0.3.0):* signing in gives no role. A person's roles come from the sign-in app's
app roles (`Footing.Viewer`; `Footing.Contributor`: viewer and contributor; `Footing.Admin`: all three) or from
config allow lists: `identity.allowedPrincipals` (object ids) and `identity.allowedGroups` (group ids) give viewer and
contributor, `identity.admins` (object ids; UPNs deprecated) and `identity.adminGroups` give admin.
`identity.allowAnyTenantUser: true` (default `false`) makes every person of the tenant viewer and contributor. App-only
tokens get no role on `/api/*`. `rule-author` is not built. Current rules:
[deploy](../deploy.md#who-can-use-footing), [configuration](../specs/configuration.md#identity-and-schedule-in-a-deployment-built-2026-12-08).

## Consequences

- No auth code to write or maintain for the POC; swapping to in-app OIDC later only changes the
  adapter.
- Group claims can overflow for users in many groups; the adapter falls back to Microsoft Graph
  lookups (requires `GroupMember.Read.All` consent), an
  [open question](../open-questions.md) for the tenant admins.

## Alternatives considered

- **In-app OIDC (e.g. `openid-client`):** more control, more code, more secrets to rotate.
