import { join } from "node:path";
import type { StagedWorkspace, WorkspaceRunner } from "@footing/agent-run-local";
import { type PackSource, stagePack } from "./assets.ts";
import { type Exec, git } from "./proc.ts";

// The `worktree` runner: the agent works in a git worktree of the developer's repository, on this computer, next to
// a copy of the rule pack. Read-only personas (reader) get a detached worktree at the run's `ref`, removed at the
// end. A writing persona (author) works in a worktree on a new branch that `footing propose` made and commits.

export interface WorktreeRunnerOptions {
  run: Exec;
  /** The repository's working tree. */
  repoRoot: string;
  packs: PackSource[];
  /** Allow any shell command (default: read-only commands only). */
  shell: boolean;
  /** For the author: the worktree `footing propose` made (on its new branch); the runner neither makes nor removes it. */
  existing?: string;
}

const packOf = (packs: PackSource[], rulePackId: string): PackSource => {
  const found = packs.find((p) => `${p.pack.manifest.metadata.id}@${p.pack.manifest.metadata.version}` === rulePackId);
  if (!found) throw new Error(`rule pack ${rulePackId} is not bundled with this CLI`);
  return found;
};

export function worktreeRunner(opts: WorktreeRunnerOptions): WorkspaceRunner {
  return {
    name: "worktree",
    async stage({ run, persona, dir }): Promise<StagedWorkspace> {
      const input = run.input as { rulePackId: string; ref: string };
      const pack = packOf(opts.packs, input.rulePackId);
      const id = pack.pack.manifest.metadata.id;
      const write = persona.id !== "reader";
      let repoDir: string;
      let cleanup: (() => Promise<void>) | undefined;
      if (opts.existing) {
        repoDir = join(opts.existing, "repo");
        stagePack(pack, join(opts.existing, "rulepack"));
      } else {
        repoDir = join(dir, "repo");
        await git(opts.run, opts.repoRoot, ["worktree", "add", "--detach", repoDir, input.ref]);
        stagePack(pack, join(dir, "rulepack"));
        cleanup = async () => {
          await git(opts.run, opts.repoRoot, ["worktree", "remove", "--force", repoDir]);
        };
      }
      const notes = [
        `- The repository (\`repoUrl\`) is in \`./repo\`, checked out at \`ref\`${write ? " on a new branch" : ""}.${
          write ? " Make your change there." : " Do not change it."
        }`,
        `- The rule pack (\`rulePackId\`) is in \`./rulepack/rulepacks/${id}/\`, at the version the input names.`,
        ...(write
          ? [
              "- Change a file that exists with the edit tool, in place (to rewrite it all, replace its whole text); make" +
                " a new file with the create tool. Never write a scratch or copy file: shell commands that change, move" +
                " or delete files are denied unless the developer allowed them, so you could not remove it.",
              "- Footing commits only the files you list in `files` (paths relative to `./repo`): do not list a file" +
                " that should not be committed.",
            ]
          : []),
      ].join("\n");
      return {
        cwd: opts.existing ?? dir,
        notes,
        permissions: { write, shell: opts.shell },
        ...(cleanup ? { cleanup } : {}),
      };
    },
  };
}
