import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CopilotCommand } from "@footing/agent-run-local";
import type { Exec } from "./proc.ts";

// Where the GitHub Copilot CLI is: `--copilot <path>` or `$FOOTING_COPILOT`, `copilot` on PATH, the copy the GitHub
// CLI downloads (`gh copilot`), or else none. Install: `npm install -g @github/copilot`, `winget install
// GitHub.Copilot`, `brew install copilot-cli`, or `gh copilot` (asks to download it once).

export interface CopilotLocation {
  command: CopilotCommand;
  source: "flag" | "env" | "path" | "gh";
}

export const COPILOT_INSTALL_HINT =
  "install the GitHub Copilot CLI: `npm install -g @github/copilot`, `winget install GitHub.Copilot`, `brew install copilot-cli`, or run `gh copilot` once";

export async function findCopilot(
  run: Exec,
  opts: { flag?: string; env?: Record<string, string | undefined>; which?: (cmd: string) => string | null } = {},
): Promise<CopilotLocation | null> {
  const env = opts.env ?? process.env;
  const which = opts.which ?? ((cmd: string) => Bun.which(cmd));
  if (opts.flag) return { command: [opts.flag], source: "flag" };
  if (env.FOOTING_COPILOT) return { command: [env.FOOTING_COPILOT], source: "env" };
  const onPath = which("copilot");
  if (onPath) return { command: [nativeCopilot(onPath)], source: "path" };
  // The GitHub CLI's copy (Windows: %LOCALAPPDATA%\GitHub CLI\copilot).
  if (env.LOCALAPPDATA) {
    const exe = join(env.LOCALAPPDATA, "GitHub CLI", "copilot", "copilot.exe");
    if (existsSync(exe)) return { command: [exe], source: "gh" };
  }
  if (which("gh")) {
    const r = await run(["gh", "copilot", "--", "--version"]);
    if (r.code === 0 && /copilot/i.test(r.stdout)) return { command: ["gh", "copilot", "--"], source: "gh" };
  }
  return null;
}

/**
 * On Windows, npm's `copilot.cmd` shim would pass the prompt through cmd.exe, which mangles quotes and new lines: use
 * the native `copilot.exe` of the npm package instead when it is there.
 */
export function nativeCopilot(path: string): string {
  if (!/\.(cmd|bat)$/i.test(path)) return path;
  const dir = dirname(path);
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  for (const p of [
    join(dir, "node_modules", "@github", "copilot", "node_modules", "@github", `copilot-win32-${arch}`, "copilot.exe"),
    join(dir, "node_modules", "@github", `copilot-win32-${arch}`, "copilot.exe"),
  ]) {
    if (existsSync(p)) return p;
  }
  return path;
}

export async function copilotVersion(run: Exec, loc: CopilotLocation): Promise<string | null> {
  const r = await run([...loc.command, "--version"]);
  if (r.code !== 0) return null;
  return r.stdout.match(/(\d+\.\d+\.\d+)/)?.[1] ?? r.stdout.trim().split("\n")[0] ?? null;
}
