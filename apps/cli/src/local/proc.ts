// Small process helpers for the local commands (git, gh, copilot). The runner is injectable so tests use a fake.

export interface ProcResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type Exec = (
  cmd: string[],
  opts?: { cwd?: string; env?: Record<string, string | undefined>; inherit?: boolean },
) => Promise<ProcResult>;

export const exec: Exec = async (cmd, opts = {}) => {
  try {
    const proc = Bun.spawn(cmd, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdin: opts.inherit ? "inherit" : "ignore",
      stdout: opts.inherit ? "inherit" : "pipe",
      stderr: opts.inherit ? "inherit" : "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      opts.inherit ? "" : new Response(proc.stdout as ReadableStream).text(),
      opts.inherit ? "" : new Response(proc.stderr as ReadableStream).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  } catch (err) {
    return { code: 127, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
  }
};

/** Runs git in `cwd`; throws with git's message on a non-zero exit. */
export async function git(run: Exec, cwd: string, args: string[]): Promise<string> {
  const r = await run(["git", ...args], { cwd });
  if (r.code !== 0) throw new Error(`git ${args[0]}: ${(r.stderr || r.stdout).trim().split("\n").slice(-2).join(" ")}`);
  return r.stdout.trim();
}
