import type { SecretStore } from "@footing/ports";

/**
 * SecretStore over environment variables (local dev). Refs:
 * - `env:NAME` or `env://NAME` → `$NAME`
 * - `kv://github-reader-token` → `$GITHUB_READER_TOKEN`, so a config written for Key Vault also
 *   runs locally.
 */
export function envSecretStore(env: Record<string, string | undefined> = process.env): SecretStore {
  return {
    async get(ref: string): Promise<string | null> {
      const name = envNameFor(ref);
      const v = name ? env[name] : undefined;
      return v && v.length > 0 ? v : null;
    },
  };
}

export function envNameFor(ref: string): string | null {
  const m = /^(env|kv):(?:\/\/)?(.+)$/.exec(ref.trim());
  if (!m) return null;
  const name = m[2] as string;
  return m[1] === "env" ? name : name.replace(/[^A-Za-z0-9]/g, "_").toUpperCase();
}
