import type { FootingConfig } from "@footing/config";
import { devServiceCaller } from "@footing/identity-dev";
import { easyAuthServiceCaller } from "@footing/identity-easyauth";
import type { ServiceCallerCheck } from "@footing/ports";

/**
 * Who may call `/hooks/agent-runs`. The same rule as for people: `X-MS-CLIENT-PRINCIPAL` is read only with
 * `identity.kind: easyauth`, where Easy Auth is in front of every path but `/healthz` and validated the caller's
 * app-only token. Otherwise (local dev) the header is never read, and the dev rule refuses NODE_ENV=production.
 */
export function webhookCaller(
  identity: Pick<FootingConfig["identity"], "kind">,
  callback: { allowedCallers: string[]; role: string },
  env: Record<string, string | undefined> = process.env,
): ServiceCallerCheck {
  return identity.kind === "easyauth"
    ? easyAuthServiceCaller({ allowedCallers: callback.allowedCallers, role: callback.role })
    : devServiceCaller(env);
}
