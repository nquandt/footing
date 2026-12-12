// ULIDs, prefixed by entity for readability in logs: repo_01J…, snap_01J…
// See docs/specs/domain-model.md#identifiers. Pure apart from randomness (Web Crypto).

const ENCODING = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export type IdPrefix =
  | "conn"
  | "ns"
  | "repo"
  | "snap"
  | "asmt"
  | "job"
  | "use"
  | "sug"
  | "audit"
  | "prop"
  | "run"
  | "claim";

export function ulid(timeMs: number = Date.now(), random: Uint8Array = randomBytes(10)): string {
  let time = "";
  let t = Math.floor(timeMs);
  for (let i = 0; i < 10; i++) {
    time = ENCODING[t % 32] + time;
    t = Math.floor(t / 32);
  }
  // 80 bits of randomness → 16 base32 chars (5 bits each).
  let bits = 0;
  let value = 0;
  let rand = "";
  for (const byte of random) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      rand += ENCODING[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return time + rand.slice(0, 16);
}

export function newId(prefix: IdPrefix, timeMs?: number): string {
  return `${prefix}_${ulid(timeMs)}`;
}

function randomBytes(n: number): Uint8Array {
  const bytes = new Uint8Array(n);
  crypto.getRandomValues(bytes);
  return bytes;
}

/**
 * Canonical repository key: `<connectionKind>:<host>/<path>`.
 * e.g. `github:github.com/contoso/footing`, `azure-devops:dev.azure.com/contoso/Payments/payments-api`.
 */
export function canonicalKey(connectionKind: string, host: string, path: string): string {
  const cleanPath = path.replace(/^\/+|\/+$/g, "");
  return `${connectionKind}:${host.toLowerCase()}/${cleanPath}`;
}

export function parseCanonicalKey(key: string): { kind: string; host: string; path: string } | null {
  const m = /^([a-z][a-z0-9-]*):([^/]+)\/(.+)$/.exec(key);
  if (!m) return null;
  return { kind: m[1] as string, host: m[2] as string, path: m[3] as string };
}
