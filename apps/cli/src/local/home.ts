import { homedir } from "node:os";
import { join } from "node:path";

/** Footing's folder on the developer's computer: `$FOOTING_HOME`, else `~/.footing`. */
export function footingHome(env: Record<string, string | undefined> = process.env): string {
  return env.FOOTING_HOME || join(homedir(), ".footing");
}

/**
 * How to start this CLI again (the output tools' MCP server is `footing __run-tools <dir>`): the compiled binary
 * alone, or `bun <main.ts>` from a checkout.
 */
export function selfCommand(): { command: string; args: string[] } {
  const script = process.argv[1];
  const fromSource = script !== undefined && /\.(ts|js|mjs)$/.test(script) && !script.includes("~BUN");
  return fromSource ? { command: process.execPath, args: [script] } : { command: process.execPath, args: [] };
}
