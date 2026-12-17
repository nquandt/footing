import { z } from "zod";

// Fact catalog v1 (docs/specs/facts.md#catalog-v1): the keys Phase 0.5 produces. Adding a key is a
// minor bump of FACT_CATALOG_VERSION; changing a key's schema is forbidden (add `key.v2`).

export const FACT_CATALOG_VERSION = "1.2.0";

const datetime = z.iso.datetime({ offset: true });
const stringList = z.array(z.string());

export const factCatalog = {
  "repo.archived": z.boolean(),
  "repo.disabled": z.boolean(),
  "repo.fork": z.boolean(),
  "repo.visibility": z.enum(["public", "internal", "private"]),
  "repo.size_kb": z.number().nonnegative(),
  "git.default_branch": z.string(),
  "git.default_branch.last_commit_at": datetime,
  "git.default_branch.head_sha": z.string(),
  "files.tree_digest": z.string(),
  "files.present": z.record(z.string(), stringList),
  /** Bytes of each file in `files.present`; null: over the clone's blob limit (a large file). */
  "files.sizes": z.record(z.string(), z.number().int().nonnegative().nullable()),
  "files.content_probes": z.record(
    z.string(),
    z.object({
      files: stringList,
      matches: z.array(z.object({ path: z.string(), line: z.number().int(), text: z.string() })),
    }),
  ),
  /** The text of files agent-judgment checks grade (≤ 64 KiB each, cut and flagged above). */
  "files.content_ref": z.record(
    z.string(),
    z.object({ hash: z.string(), size: z.number().int().nonnegative(), text: z.string(), truncated: z.boolean() }),
  ),
  "tech.languages": z.array(z.object({ name: z.string(), bytes: z.number().nonnegative() })),
  "tech.frameworks": stringList,
  "tech.build_tools": stringList,
  "tech.package_managers": stringList,
  "codeowners.path": z.string().nullable(),
  "codeowners.entries": z.array(z.object({ pattern: z.string(), owners: stringList })),
  "codeowners.errors": z.array(z.object({ line: z.number().int(), message: z.string() })),
  "codeowners.default_owners": stringList,
} as const satisfies Record<string, z.ZodType>;

export type FactKey = keyof typeof factCatalog;
export type FactValue<K extends FactKey> = z.infer<(typeof factCatalog)[K]>;

export function isFactKey(key: string): key is FactKey {
  return Object.hasOwn(factCatalog, key);
}

/**
 * Validates a fact value against the catalog. `unavailable` facts carry `null`.
 * Returns an error message, or null when valid.
 */
export function validateFactValue(key: string, value: unknown, confidence?: string): string | null {
  if (!isFactKey(key)) return `unknown fact key: ${key}`;
  if (confidence === "unavailable") return value === null ? null : `${key}: unavailable facts must be null`;
  const r = factCatalog[key].safeParse(value);
  return r.success ? null : `${key}: ${r.error.issues.map((i) => i.message).join("; ")}`;
}
