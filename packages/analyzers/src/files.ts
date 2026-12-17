import { createHash } from "node:crypto";
import type { Analyzer, FactInput } from "@footing/ports";
import { matchGlob } from "./glob.ts";

/**
 * `files` analyzer: `files.tree_digest`, `files.present` and `files.sizes`. The patterns come from the active rule
 * pack(s) (every `paths` pattern used by checks), so a new file-existence check needs no analyzer change.
 */
/** A line search from a `file-content` check; `key` is where its result is stored. */
export interface ContentProbeInput {
  key: string;
  paths: string[];
  regex: string;
  flags: string;
}

/** Captured text is cut at this size (agent-judgment files are short docs: AGENTS.md, CODEOWNERS). */
export const CAPTURE_MAX_BYTES = 64 * 1024;
const CAPTURE_MAX_FILES = 20;

/** Files above this size aren't searched (generated or vendored files, not config). */
export const PROBE_MAX_BYTES = 512 * 1024;
const PROBE_MAX_MATCHES = 20;

export function filesAnalyzer(opts: {
  patterns: string[];
  probes?: ContentProbeInput[];
  /** Patterns of files whose text the judge reads (agent-judgment checks): `files.content_ref`. */
  captures?: string[];
}): Analyzer {
  const patterns = [...new Set(opts.patterns)].sort();
  const probes = opts.probes ?? [];
  const captures = [...new Set(opts.captures ?? [])].sort();
  return {
    id: "files",
    version: "0.4.0",
    produces: ["files.tree_digest", "files.present", "files.sizes", "files.content_probes", "files.content_ref"],
    async run({ files }) {
      const tree = await files.tree();
      const blobs = tree.filter((e) => e.type === "blob").sort((a, b) => (a.path < b.path ? -1 : 1));
      const hash = createHash("sha256");
      for (const e of blobs) hash.update(`${e.path}\0${e.sha ?? ""}\0${e.size ?? ""}\n`);
      const present: Record<string, string[]> = {};
      const sizes: Record<string, number | null> = {};
      for (const p of patterns) {
        const hits = blobs.filter((e) => matchGlob(p, e.path));
        present[p] = hits.map((e) => e.path);
        // No size: a blob over the clone's blob limit (ports/git.ts), so a large file.
        for (const e of hits) sizes[e.path] = e.size ?? null;
      }
      const facts: FactInput[] = [
        { key: "files.tree_digest", value: `sha256:${hash.digest("hex")}`, confidence: "exact" },
        { key: "files.present", value: present, confidence: "exact" },
        { key: "files.sizes", value: sizes, confidence: "exact" },
      ];
      if (probes.length > 0) {
        const texts = new Map<string, string | null>();
        const text = async (path: string) => {
          if (!texts.has(path)) {
            const bytes = await files.read(path);
            texts.set(path, bytes ? new TextDecoder().decode(bytes) : null);
          }
          return texts.get(path) ?? null;
        };
        const results: Record<
          string,
          { files: string[]; matches: Array<{ path: string; line: number; text: string }> }
        > = {};
        for (const probe of probes) {
          const re = new RegExp(probe.regex, probe.flags.replace(/[gm]/g, ""));
          const targets = blobs
            .filter((e) => probe.paths.some((g) => matchGlob(g, e.path)) && (e.size ?? 0) <= PROBE_MAX_BYTES)
            .map((e) => e.path);
          const matches: Array<{ path: string; line: number; text: string }> = [];
          for (const path of targets) {
            const body = await text(path);
            if (body === null) continue;
            for (const [i, line] of body.split(/\r?\n/).entries()) {
              if (matches.length >= PROBE_MAX_MATCHES) break;
              if (re.test(line)) matches.push({ path, line: i + 1, text: line.trim().slice(0, 200) });
            }
          }
          results[probe.key] = { files: targets, matches };
        }
        facts.push({ key: "files.content_probes", value: results, confidence: "exact" });
      }
      if (captures.length > 0) {
        const refs: Record<string, { hash: string; size: number; text: string; truncated: boolean }> = {};
        const targets = blobs.filter((e) => captures.some((g) => matchGlob(g, e.path))).slice(0, CAPTURE_MAX_FILES);
        for (const e of targets) {
          const bytes = await files.read(e.path);
          if (!bytes) continue;
          const truncated = bytes.length > CAPTURE_MAX_BYTES;
          refs[e.path] = {
            hash: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
            size: bytes.length,
            text: new TextDecoder().decode(truncated ? bytes.subarray(0, CAPTURE_MAX_BYTES) : bytes),
            truncated,
          };
        }
        facts.push({ key: "files.content_ref", value: refs, confidence: "exact" });
      }
      return facts;
    },
  };
}
