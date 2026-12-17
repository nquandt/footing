import type { Topic } from "./schema.ts";

// The checks of a proposed change (ADR-0022 amendment 1; docs/specs/agent-tasks.md#propose-footing-proposer), shared
// by `footing propose` on a developer's computer and the server's Draft. Pure: the caller gives the base tree, the
// files at the base and the proposed files. A proposal creates or replaces only the paths `pathPolicy` allows (the topic's
// `proposalPaths` when it lists them, else the files the agent chose, within the same limits), only
// regular UTF-8 text files, each bounded and with a final new line; no secret-shaped text; for `codeowners` only the
// owners the engineer named (or that the CODEOWNERS at the base has). The server builds the patch itself from the
// base and the new text, so the patch it shows is the patch it validated.

/** The largest file a proposal writes. */
export const MAX_TEXT_BYTES = 64 * 1024;
/** The most bytes of new text in one proposal (docs/specs/improve-flow.md#limits). */
export const MAX_PROPOSAL_BYTES = 200 * 1024;
/** The most files in one proposal (docs/specs/improve-flow.md#limits; a topic's proposalPaths are fewer). */
export const MAX_PROPOSAL_FILES = 20;
/** The longest notes an engineer gives a draft. */
export const MAX_NOTES_CHARS = 2000;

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

/**
 * Text that looks like a credential. A draft never needs one, and repository content that asks an agent to write
 * one (prompt injection) must not reach a pull request. Names, not values, go in the problem.
 */
const SECRET_SHAPES: { name: string; re: RegExp }[] = [
  { name: "a GitHub token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/ },
  { name: "a private key", re: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/ },
  { name: "a JSON Web Token", re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { name: "an Azure storage key", re: /AccountKey=[A-Za-z0-9+/]{40,}={0,2}/ },
  { name: "an AWS access key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "a Slack token", re: /\bxox[abpr]-[A-Za-z0-9-]{10,}/ },
  { name: "a password in a URL", re: /\bhttps?:\/\/[^\s/:@]+:[^\s/@]{3,}@/ },
];

/** The problem of a proposed file that holds secret-shaped text, or null. */
export function checkSecrets(path: string, text: string): string | null {
  const hit = SECRET_SHAPES.find((s) => s.re.test(text));
  return hit ? `${path}: looks like it holds ${hit.name}; a proposal never adds credentials` : null;
}

/** One entry of a tree: `100644`/`100755` regular, `120000` symlink, `160000` submodule, `040000` tree. */
export interface ModeEntry {
  mode: string;
  path: string;
}

/** A tree as `ModeEntry`s from entries that may lack a mode (a platform API that gives only blob or tree). */
export function modeTree(entries: { path: string; type: "blob" | "tree"; mode?: string }[]): Map<string, ModeEntry> {
  return new Map(
    entries.map((e) => [e.path, { path: e.path, mode: e.mode ?? (e.type === "tree" ? "040000" : "100644") }]),
  );
}

const regular = (mode: string) => mode === "100644" || mode === "100755";

/**
 * The paths this proposal may create or replace, from the topic's `proposalPaths` and the base tree. Throws when the
 * topic has none, or when one is not a regular file at the base, sits under a file, or differs only in case from a
 * path at the base (it would clash on Windows and macOS). For `codeowners`, only the file GitHub reads (the first
 * that exists), else the first path: a second CODEOWNERS would be ignored.
 */
export function allowedPaths(topic: Pick<Topic, "id" | "proposalPaths">, head: Map<string, ModeEntry>): string[] {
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

/**
 * Paths a proposal never writes unless the topic lists them in `proposalPaths`: CI definitions (a change there runs
 * code with the pipeline's credentials), code owners (they decide who must approve) and Git's own files.
 */
const GUARDED: { what: string; re: RegExp }[] = [
  { what: "a CI workflow", re: /^\.github\/(workflows|actions)\// },
  { what: "a CI pipeline", re: /(^|\/)azure-pipelines[^/]*\.ya?ml$|^\.azure-pipelines\/|^\.gitlab-ci\.ya?ml$/i },
  { what: "a code owners file", re: /(^|\/)CODEOWNERS$/ },
  { what: "a Git file", re: /^\.gitmodules$/ },
];

/**
 * What a proposal may write. With `proposalPaths`: only those (as `allowedPaths` gives them). Without: any
 * repo-relative path (ADR-0022 amendment 2) that is not absolute, has no `.`/`..`/`.git` part, is not a guarded file,
 * is a regular file at the base (or absent), sits under no file and has no case-only clash with the base.
 * `why(path)` is null for a path it may write, else the reason. Throws as `allowedPaths` does for a listed topic.
 */
export interface PathPolicy {
  /** The topic's own list, or null: open (the agent chooses). */
  listed: string[] | null;
  why(path: string): string | null;
}

export function pathPolicy(topic: Pick<Topic, "id" | "proposalPaths">, head: Map<string, ModeEntry>): PathPolicy {
  if (topic.proposalPaths?.length) {
    const listed = allowedPaths(topic, head);
    const set = new Set(listed);
    return {
      listed,
      why: (p) => (set.has(p) ? null : `not one of the files this practice may change (${listed.join(", ")})`),
    };
  }
  const folded = new Map<string, string>();
  for (const p of head.keys()) folded.set(p.normalize("NFC").toLowerCase(), p);
  return {
    listed: null,
    why(p) {
      if (!p || p.startsWith("/") || /^[A-Za-z]:/.test(p)) return "not a repo-relative path";
      const parts = p.split("/");
      if (parts.some((s) => s === "" || s === "." || s === "..")) return "an empty, `.` or `..` part in the path";
      if (parts.some((s) => s.toLowerCase() === ".git")) return "inside .git";
      const guarded = GUARDED.find((g) => g.re.test(p));
      if (guarded) return `${guarded.what}: a Draft changes it only when the practice lists it`;
      const entry = head.get(p);
      if (entry && !regular(entry.mode)) return `not a regular file at the base (mode ${entry.mode})`;
      for (let i = 1; i < parts.length; i++) {
        const parent = head.get(parts.slice(0, i).join("/"));
        if (parent && parent.mode !== "040000") return `${parent.path} is not a folder at the base`;
      }
      for (let i = 1; i <= parts.length; i++) {
        const prefix = parts.slice(0, i).join("/");
        const other = folded.get(prefix.normalize("NFC").toLowerCase());
        if (other && other !== prefix) return `differs only in case from ${other} at the base`;
      }
      return null;
    },
  };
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
 * The problem of a proposed CODEOWNERS, or null: the last `*` rule must name an owner from the notes, and every
 * owner must come from the notes or the CODEOWNERS at the base. For a Draft, `notes` also holds the engineer's
 * answers to the agent's questions: an owner a person gave there counts.
 */
export function checkCodeowners(proposed: string, before: string, notes: string): string | null {
  const named = ownersIn(notes);
  const known = new Set([...named, ...ownerRules(before).flatMap((r) => r.owners.map((o) => o.toLowerCase()))]);
  const rules = ownerRules(proposed);
  const star = rules.filter((r) => r.pattern === "*").at(-1);
  if (!star?.owners.some((o) => named.has(o.toLowerCase()))) {
    return "CODEOWNERS: the `*` rule must name a default owner that a person gave (the notes or an answer)";
  }
  const unknown = [...new Set(rules.flatMap((r) => r.owners).filter((o) => !known.has(o.toLowerCase())))];
  if (unknown.length)
    return `CODEOWNERS: ${unknown.join(", ")} not in the notes, the answers or the CODEOWNERS at HEAD`;
  return null;
}

/**
 * What a topic needs before a proposal starts. With `optional` (a Draft in the web app: the agent asks the engineer
 * when it needs input, or says what is missing), notes are never required. Without it (the local CLI, which has no
 * way to ask): `remedy: draft-with-input` needs notes, and `codeowners` an owner in them.
 */
export function checkNotes(
  topic: Pick<Topic, "id" | "remedy">,
  notes: string | undefined,
  opts: { optional?: boolean } = {},
): string | null {
  const text = notes?.trim() ?? "";
  if (topic.remedy === "outside-repo") return `practice ${topic.id} is outside the repository: there is no proposal`;
  if (topic.remedy === "guided")
    return `practice ${topic.id} is a guided practice: follow its steps, there is no proposal`;
  if (text.length > MAX_NOTES_CHARS) return `notes: ${text.length} characters, more than ${MAX_NOTES_CHARS}`;
  if (opts.optional) return null;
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

// ------------------------------------------------------------------------------------------- a proposal's files

/** A file as the agent gave it: path, reason and (for a server Draft) its complete new text. */
export interface ProposedFile {
  path: string;
  reason: string;
  content?: string;
}

/** A file that passed: the base text (null when new), the new text and the unified diff Footing made. */
export interface CheckedFile {
  path: string;
  reason: string;
  before: string | null;
  after: string;
  diff: string;
  added: number;
  removed: number;
}

export interface ProposalCheck {
  /** The files that passed and are the change. */
  files: CheckedFile[];
  /** Files the agent gave that are not part of the change, with why (not a failure on its own). */
  leftOut: { path: string; why: string }[];
  /** Problems that stop the proposal (any one: no apply). */
  problems: string[];
}

/**
 * Checks the files of a proposal against the base (ADR-0022 amendments 1 and 2, the same rules as `footing propose`):
 * only paths `pathPolicy` allows, as the agent listed them, each with its new text; checkText and checkSecrets on each; for
 * `codeowners`, checkCodeowners against the base; the counts and total size; no file that is the same as the base.
 * `before` reads a file at the base (null: absent). The diff of each file is Footing's own.
 */
export async function checkProposal(input: {
  topic: Pick<Topic, "id" | "proposalPaths">;
  tree: Map<string, ModeEntry>;
  files: ProposedFile[];
  notes: string;
  before: (path: string) => Promise<Uint8Array | null>;
}): Promise<ProposalCheck> {
  const problems: string[] = [];
  const leftOut: { path: string; why: string }[] = [];
  let policy: PathPolicy;
  try {
    policy = pathPolicy(input.topic, input.tree);
  } catch (err) {
    return { files: [], leftOut, problems: [err instanceof Error ? err.message : String(err)] };
  }
  const seen = new Set<string>();
  const files: CheckedFile[] = [];
  let total = 0;
  for (const f of input.files) {
    const path = normalizePath(f.path);
    if (seen.has(path)) {
      problems.push(`${path}: listed twice`);
      continue;
    }
    seen.add(path);
    const why = policy.why(path);
    if (why) {
      leftOut.push({ path, why });
      continue;
    }
    if (typeof f.content !== "string") {
      leftOut.push({ path, why: "the agent gave no text for it" });
      continue;
    }
    const bytes = new TextEncoder().encode(f.content);
    total += bytes.length;
    const bad = checkText(path, bytes) ?? checkSecrets(path, f.content);
    if (bad) {
      problems.push(bad);
      continue;
    }
    const raw = await input.before(path);
    let before: string | null = null;
    if (raw) {
      try {
        before = utf8.decode(raw);
      } catch {
        problems.push(`${path}: the file at the base is not UTF-8 text; Footing does not replace it`);
        continue;
      }
    }
    if (before === f.content) {
      leftOut.push({ path, why: "the same as the file at the base" });
      continue;
    }
    if (input.topic.id === "codeowners") {
      const owners = checkCodeowners(f.content, before ?? "", input.notes);
      if (owners) {
        problems.push(owners);
        continue;
      }
    }
    const d = unifiedDiff(path, before, f.content);
    files.push({ path, reason: f.reason, before, after: f.content, ...d });
  }
  if (input.files.length > MAX_PROPOSAL_FILES)
    problems.push(`${input.files.length} files, more than ${MAX_PROPOSAL_FILES}`);
  if (total > MAX_PROPOSAL_BYTES) problems.push(`${total} bytes of new text, more than ${MAX_PROPOSAL_BYTES}`);
  if (problems.length === 0 && files.length === 0)
    problems.push("no change: no file both allowed and different from the base");
  return { files: problems.length ? [] : files, leftOut, problems };
}

// ------------------------------------------------------------------------------------------------------ the diff

const lines = (t: string) => (t === "" ? [] : t.replace(/\n$/, "").split("\n"));

/**
 * A unified diff (`git diff` form, 3 lines of context) of one file from `before` (null: a new file) to `after`. A
 * longest-common-subsequence diff: the inputs are bounded by MAX_TEXT_BYTES.
 */
export function unifiedDiff(
  path: string,
  before: string | null,
  after: string,
): { diff: string; added: number; removed: number } {
  const a = lines(before ?? "");
  const b = lines(after);
  const ops = diffLines(a, b);
  const added = ops.filter((o) => o.op === "+").length;
  const removed = ops.filter((o) => o.op === "-").length;
  const head = [
    `diff --git a/${path} b/${path}`,
    ...(before === null ? ["new file mode 100644", "--- /dev/null"] : [`--- a/${path}`]),
    `+++ b/${path}`,
  ];
  const hunks: string[] = [];
  const CONTEXT = 3;
  let i = 0;
  while (i < ops.length) {
    if (ops[i]?.op === " ") {
      i++;
      continue;
    }
    let start = Math.max(0, i - CONTEXT);
    // Extend the hunk while changes come within 2 * CONTEXT lines of each other.
    let end = i;
    for (let j = i; j < ops.length; j++) {
      if (ops[j]?.op !== " ") end = j;
      else if (j - end > 2 * CONTEXT) break;
    }
    const stop = Math.min(ops.length, end + CONTEXT + 1);
    if (hunks.length && start < 0) start = 0;
    const slice = ops.slice(start, stop);
    const aStart = slice[0]?.a ?? 0;
    const bStart = slice[0]?.b ?? 0;
    const aLen = slice.filter((o) => o.op !== "+").length;
    const bLen = slice.filter((o) => o.op !== "-").length;
    hunks.push(
      `@@ -${aLen ? aStart + 1 : aStart},${aLen} +${bLen ? bStart + 1 : bStart},${bLen} @@`,
      ...slice.map((o) => `${o.op}${o.text}`),
    );
    i = stop;
  }
  return { diff: `${[...head, ...hunks].join("\n")}\n`, added, removed };
}

interface Op {
  op: " " | "+" | "-";
  text: string;
  /** The index of the line in `a` (or where it would be) and in `b`. */
  a: number;
  b: number;
}

function diffLines(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  // lcs[i][j]: the LCS length of a[i..] and b[j..].
  const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    const row = lcs[i] as Uint32Array;
    const next = lcs[i + 1] as Uint32Array;
    for (let j = m - 1; j >= 0; j--) {
      row[j] = a[i] === b[j] ? (next[j + 1] as number) + 1 : Math.max(next[j] as number, row[j + 1] as number);
    }
  }
  const out: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) out.push({ op: " ", text: a[i++] as string, a: i - 1, b: j++ });
    else if (i < n && (j >= m || (lcs[i + 1]?.[j] as number) >= (lcs[i]?.[j + 1] as number)))
      out.push({ op: "-", text: a[i++] as string, a: i - 1, b: j });
    else out.push({ op: "+", text: b[j++] as string, a: i, b: j - 1 });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------- the pushed tree

/** Git's blob id (SHA-1 of `blob <length>\0<bytes>`) of a text, as a tree entry gives it. */
export async function gitBlobSha(text: string): Promise<string> {
  const body = new TextEncoder().encode(text);
  const head = new TextEncoder().encode(`blob ${body.length}\0`);
  const all = new Uint8Array(head.length + body.length);
  all.set(head);
  all.set(body, head.length);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", all));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The problems of a pushed commit against the approved change, or []: the commit's tree must differ from the base's
 * tree in exactly the approved files, each with the approved text (by blob id). Anything else (another file, other
 * text, a deleted file) means the pushed change is not the one the engineer approved.
 */
export async function checkPushedTree(input: {
  base: { path: string; type: "blob" | "tree"; sha?: string }[];
  pushed: { path: string; type: "blob" | "tree"; sha?: string }[];
  approved: { path: string; after: string }[];
}): Promise<string[]> {
  const blobs = (t: typeof input.base) => new Map(t.filter((e) => e.type === "blob").map((e) => [e.path, e.sha]));
  const before = blobs(input.base);
  const after = blobs(input.pushed);
  const want = new Map<string, string>();
  for (const f of input.approved) want.set(f.path, await gitBlobSha(f.after));
  const problems: string[] = [];
  for (const [path, sha] of after) {
    if (want.has(path)) {
      if (sha !== want.get(path)) problems.push(`${path}: the pushed text is not the approved text`);
    } else if (before.get(path) !== sha) problems.push(`${path}: changed, but not part of the approved change`);
  }
  for (const path of before.keys()) if (!after.has(path)) problems.push(`${path}: deleted by the pushed commit`);
  for (const path of want.keys()) if (!after.has(path)) problems.push(`${path}: missing from the pushed commit`);
  return problems.sort();
}
