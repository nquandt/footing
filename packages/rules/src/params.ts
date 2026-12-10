import type { PackManifest } from "./schema.ts";

const PARAM = /^\{\{\s*param\s+([\w.-]+)\s*\}\}$/;

/** Resolves a parameter for an archetype: byArchetype override, else default. `null` = not applicable. */
export function resolveParam(
  manifest: PackManifest,
  name: string,
  archetype: string | null,
  overrides?: Record<string, unknown>,
): { ok: true; value: unknown } | { ok: false; problem: string } {
  if (overrides && name in overrides) return { ok: true, value: overrides[name] };
  const p = manifest.parameters[name];
  if (!p) return { ok: false, problem: `unknown parameter ${name}` };
  if (archetype && p.byArchetype && archetype in p.byArchetype) return { ok: true, value: p.byArchetype[archetype] };
  return { ok: true, value: p.default };
}

/**
 * Substitutes `"{{param name}}"` values in a check's `with`. Returns value `null` when a parameter is
 * null for this archetype (the check is then `not_applicable`).
 */
export function resolveWith(
  w: Record<string, unknown>,
  manifest: PackManifest,
  archetype: string | null,
  overrides?: Record<string, unknown>,
): { ok: true; value: Record<string, unknown> | null; nullParam?: string } | { ok: false; problem: string } {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(w)) {
    const m = typeof v === "string" ? PARAM.exec(v) : null;
    if (!m) {
      out[k] = v;
      continue;
    }
    const name = m[1] as string;
    const r = resolveParam(manifest, name, archetype, overrides);
    if (!r.ok) return r;
    if (r.value === null) return { ok: true, value: null, nullParam: name };
    out[k] = r.value;
  }
  return { ok: true, value: out };
}
