import type { Topic } from "@footing/rules";
import { type Exec, git } from "./proc.ts";

// What `footing propose` may commit (ADR-0022 amendment 1): only the topic's `proposalPaths`, only regular text
// files, each checked before the commit; for `codeowners`, only owners the engineer named. Pure checks here, git
// plumbing in `headTree`.

/** The largest file a proposal writes. */
export const MAX_TEXT_BYTES = 64 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });

/** The problem of a proposed file's text, or null: bounded, UTF-8, no control characters, a final new line. */
export function checkText(path: string, bytes: Uint8Array): string | null {
  if (bytes.length === 0) return `${path}: empty`;
  if (bytes.length > MAX_TEXT_BYTES) return `${path}: ${bytes.length} bytes, more than ${MAX_TEXT_BYTES}`;
  let text: string;
  try {
    text = utf8.decode(bytes);
  } catch {
    return `${path}: not UTF-8 text`;
  }
  // Tab, line feed and CR LF only.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the check is for control characters
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]|\r(?!\n)/.test(text)) return `${path}: control characters`;
  if (!text.endsWith("\n")) return `${path}: no new line at the end`;
  if (!text.trim()) return `${path}: only white space`;
  return null;
}

/** One entry of HEAD's tree: `100644`/`100755` regular, `120000` symlink, `160000` submodule, `040000` tree. */
export interface TreeEntry {
  mode: string;
  path: string;
}

/** HEAD's tree (every path, trees included) of the repository at `cwd`. */
export async function headTree(run: Exec, cwd: string, ref: string): Promise<Map<string, TreeEntry>> {
  const out = await git(run, cwd, ["ls-tree", "-r", "-t", "-z", "--full-tree", ref]);
  const map = new Map<string, TreeEntry>();
  for (const rec of out.split("\0")) {
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const [mode] = rec.slice(0, tab).split(" ");
    const path = rec.slice(tab + 1);
    if (mode) map.set(path, { mode, path });
  }
  return map;
}

const regular = (mode: string) => mode === "100644" || mode === "100755";

/**
 * The paths this proposal may create or replace, from the topic's `proposalPaths` and HEAD's tree. Throws when the
 * topic has none, or when one is not a regular file in HEAD, sits under a file, or differs only in case from a path
 * in HEAD (it would clash on Windows and macOS). For `codeowners`, only the file GitHub reads (the first that
 * exists), else the first path: a second CODEOWNERS would be ignored.
 */
export function allowedPaths(topic: Topic, head: Map<string, TreeEntry>): string[] {
  const listed = topic.proposalPaths;
  if (!listed?.length) {
    throw new Error(`practice ${topic.id} has no proposalPaths in its topic: there is no proposal for it`);
  }
  const folded = new Map<string, string>();
  for (const p of head.keys()) folded.set(p.normalize("NFC").toLowerCase(), p);
  for (const p of listed) {
    const entry = head.get(p);
    if (entry && !regular(entry.mode)) throw new Error(`${p} is not a regular file at HEAD (mode ${entry.mode})`);
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) {
      const parent = head.get(parts.slice(0, i).join("/"));
      if (parent && parent.mode !== "040000") throw new Error(`${p}: ${parent.path} is not a folder at HEAD`);
    }
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join("/");
      const other = folded.get(prefix.toLowerCase());
      if (other && other !== prefix) throw new Error(`${p} differs only in case from ${other} at HEAD`);
    }
  }
  if (topic.id === "codeowners") return [listed.find((p) => head.has(p)) ?? (listed[0] as string)];
  return [...listed];
}

/** A repo-relative path as the agent wrote it, in Git's form. */
export function normalizePath(p: string): string {
  return p.replaceAll("\\", "/").replace(/^(\.\/)+/, "");
}

// ------------------------------------------------------------------------------------------------------ CODEOWNERS

const HANDLE = /@[A-Za-z0-9][A-Za-z0-9-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)?/g;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/** The owners named in free text (`--notes`): `@user`, `@org/team`, e-mail addresses; lower case. */
export function ownersIn(text: string): Set<string> {
  const emails = text.match(EMAIL) ?? [];
  const withoutEmails = emails.reduce((t, e) => t.replace(e, " "), text);
  // A sentence's full stop is not part of a team name.
  return new Set([...emails, ...(withoutEmails.match(HANDLE) ?? [])].map((o) => o.replace(/\.+$/, "").toLowerCase()));
}

/** CODEOWNERS rules: pattern and owners, comments and blank lines skipped. */
export function ownerRules(text: string): { pattern: string; owners: string[] }[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.replace(/(^|\s)#.*$/, "").trim())
    .filter(Boolean)
    .map((l) => {
      const [pattern = "", ...owners] = l.split(/(?<!\\)\s+/);
      return { pattern, owners };
    });
}

/**
 * The problem of a proposed CODEOWNERS, or null: the last `*` rule must name an owner from `--notes`, and every
 * owner must come from `--notes` or the CODEOWNERS at HEAD.
 */
export function checkCodeowners(proposed: string, before: string, notes: string): string | null {
  const named = ownersIn(notes);
  const known = new Set([...named, ...ownerRules(before).flatMap((r) => r.owners.map((o) => o.toLowerCase()))]);
  const rules = ownerRules(proposed);
  const star = rules.filter((r) => r.pattern === "*").at(-1);
  if (!star?.owners.some((o) => named.has(o.toLowerCase()))) {
    return "CODEOWNERS: the `*` rule must name a default owner given in --notes";
  }
  const unknown = [...new Set(rules.flatMap((r) => r.owners).filter((o) => !known.has(o.toLowerCase())))];
  if (unknown.length) return `CODEOWNERS: ${unknown.join(", ")} not in --notes or the CODEOWNERS at HEAD`;
  return null;
}

/** What a topic needs before a proposal starts (`remedy: draft-with-input`: notes; `codeowners`: an owner in them). */
export function checkNotes(topic: Topic, notes: string | undefined): string | null {
  const text = notes?.trim() ?? "";
  if (topic.remedy === "outside-repo") return `practice ${topic.id} is outside the repository: there is no proposal`;
  if (topic.remedy === "draft-with-input" && !text) {
    return `practice ${topic.id} needs your input: --notes "<what only your team knows>"${
      topic.id === "codeowners" ? ' (e.g. --notes "Default owner: @your-org/your-team")' : ""
    }`;
  }
  if (topic.id === "codeowners" && ownersIn(text).size === 0) {
    return 'practice codeowners: --notes must name the default owner (e.g. "Default owner: @your-org/your-team")';
  }
  return null;
}
