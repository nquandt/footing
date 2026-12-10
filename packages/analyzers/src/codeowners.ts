import type { Analyzer, FactInput } from "@footing/ports";

// GitHub's precedence: .github/, root, docs/. ADO has no CODEOWNERS semantics, but a file there is
// still parsed (docs/specs/connectors.md).
export const CODEOWNERS_PATHS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"] as const;

export interface CodeownersEntry {
  pattern: string;
  owners: string[];
}

export interface ParsedCodeowners {
  entries: CodeownersEntry[];
  errors: Array<{ line: number; message: string }>;
  defaultOwners: string[];
}

const OWNER = /^(@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\/[A-Za-z0-9._-]+)?|[^@\s]+@[^@\s]+\.[^@\s]+)$/;

/** Syntax-level parse. Unknown users/teams need a connector lookup (teams.read), not in Phase 0.5. */
export function parseCodeowners(text: string): ParsedCodeowners {
  const entries: CodeownersEntry[] = [];
  const errors: Array<{ line: number; message: string }> = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((raw, i) => {
    const line = raw.replace(/(^|\s)#.*$/, "").trim();
    if (!line) return;
    const [pattern, ...owners] = line.split(/\s+/) as [string, ...string[]];
    for (const o of owners) {
      if (!OWNER.test(o)) errors.push({ line: i + 1, message: `invalid owner "${o}"` });
    }
    if (pattern.startsWith("!")) errors.push({ line: i + 1, message: "negation patterns are not supported" });
    entries.push({ pattern, owners: owners.filter((o) => OWNER.test(o)) });
  });
  // Last matching pattern wins, so the default owners are those of the last `*` entry.
  const star = [...entries].reverse().find((e) => e.pattern === "*" || e.pattern === "/*" || e.pattern === "**");
  return { entries, errors, defaultOwners: star?.owners ?? [] };
}

export const codeownersAnalyzer: Analyzer = {
  id: "codeowners",
  version: "0.1.0",
  produces: ["codeowners.path", "codeowners.entries", "codeowners.errors", "codeowners.default_owners"],
  wantsPaths: (tree) => tree.filter((e) => (CODEOWNERS_PATHS as readonly string[]).includes(e.path)).map((e) => e.path),
  async run({ files }) {
    const tree = await files.tree();
    const present = new Set(tree.filter((e) => e.type === "blob").map((e) => e.path));
    const path = CODEOWNERS_PATHS.find((p) => present.has(p)) ?? null;
    const bytes = path ? await files.read(path) : null;
    const parsed = bytes
      ? parseCodeowners(new TextDecoder().decode(bytes))
      : { entries: [], errors: [], defaultOwners: [] };
    const facts: FactInput[] = [
      { key: "codeowners.path", value: bytes ? path : null, confidence: "exact" },
      { key: "codeowners.entries", value: parsed.entries, confidence: "exact" },
      { key: "codeowners.errors", value: parsed.errors, confidence: "exact" },
      { key: "codeowners.default_owners", value: parsed.defaultOwners, confidence: "exact" },
    ];
    return facts;
  },
};
