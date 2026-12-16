import type { ModeEntry } from "@footing/rules";
import { type Exec, git } from "./proc.ts";

// What `footing propose` may commit (ADR-0022 amendments 1 and 2): only the paths `pathPolicy` allows (the topic's
// `proposalPaths` when it lists them, else the files the agent chose within the limits), only regular text
// files, each checked before the commit; for `codeowners`, only owners the engineer named. The pure checks are in
// @footing/rules (proposal.ts), shared with the server's Draft; the git plumbing (`headTree`) is here.

export {
  allowedPaths,
  checkCodeowners,
  checkNotes,
  checkSecrets,
  checkText,
  MAX_TEXT_BYTES,
  normalizePath,
  ownerRules,
  ownersIn,
  type PathPolicy,
  pathPolicy,
} from "@footing/rules";

/** One entry of HEAD's tree: `100644`/`100755` regular, `120000` symlink, `160000` submodule, `040000` tree. */
export type TreeEntry = ModeEntry;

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
