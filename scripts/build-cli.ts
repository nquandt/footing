#!/usr/bin/env bun
/**
 * Build the Footing CLI release: one standalone `footing` per target (CLI_TARGETS: windows-x64, linux-x64,
 * darwin-arm64, darwin-x64), cross-compiled on one computer with `bun build --compile --target`, plus SHA256SUMS and
 * manifest.json (the schema of CliManifest). The release workflow (.github/workflows/deploy.yml, job "cli") runs it
 * and uploads the folder to the Blob container (docs/deploy.md#the-cli-release).
 *
 *   bun scripts/build-cli.ts                     write dist/cli/<version>/
 *   bun scripts/build-cli.ts --out <dir>         write <dir>/<version>/
 *   bun scripts/build-cli.ts --target linux-x64  only these targets (repeat the flag); for a quick local check
 *
 * It prints the folder as the last line: `cli: <folder>`.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { CLI_TARGETS, CliManifest, type CliTarget } from "@footing/api-contract";

export const CLI_ENTRY = "apps/cli/src/main.ts";

/** The `bun build` command of one target. */
export function buildCommand(target: (typeof CLI_TARGETS)[number], outDir: string): string[] {
  return [
    process.execPath,
    "build",
    "--compile",
    `--target=${target.bun}`,
    CLI_ENTRY,
    "--outfile",
    join(outDir, target.file),
  ];
}

/** SHA256SUMS in the format of `sha256sum -c`: `<hash>  <name>`, one line each, sorted by name. */
export function sha256sums(files: Array<{ name: string; sha256: string }>): string {
  return `${[...files]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((f) => `${f.sha256}  ${f.name}`)
    .join("\n")}\n`;
}

/** The manifest of a release folder, checked against the contract. */
export function manifest(input: {
  version: string;
  commit: string | null;
  builtAt: string;
  files: Array<{ target: CliTarget; name: string; sha256: string; size: number }>;
}): CliManifest {
  return CliManifest.parse({ schema: 1, ...input });
}

export function parseArgs(argv: string[]): { out: string; targets: CliTarget[] } {
  let out = "dist/cli";
  const targets: CliTarget[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined || next.startsWith("--")) throw new Error(`${arg} needs a value`);
      return next;
    };
    if (arg === "--out") out = value();
    else if (arg === "--target") {
      const t = value();
      const known = CLI_TARGETS.find((x) => x.target === t);
      if (!known) throw new Error(`unknown target ${t} (${CLI_TARGETS.map((x) => x.target).join(", ")})`);
      targets.push(known.target);
    } else throw new Error(`unknown option ${arg}`);
  }
  return { out, targets: targets.length > 0 ? targets : CLI_TARGETS.map((t) => t.target) };
}

async function main(argv: string[]): Promise<number> {
  const options = parseArgs(argv);
  const root = resolve(import.meta.dir, "..");
  const version = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;
  const git = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: root });
  const commit = git.exitCode === 0 ? git.stdout.toString().trim() : null;
  const outDir = resolve(options.out, version);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const files: Parameters<typeof manifest>[0]["files"] = [];
  for (const target of CLI_TARGETS.filter((t) => options.targets.includes(t.target))) {
    console.log(`cli: build ${target.file} (${target.bun})`);
    const child = Bun.spawn(buildCommand(target, outDir), { cwd: root, stdout: "inherit", stderr: "inherit" });
    if ((await child.exited) !== 0) throw new Error(`the build of ${target.target} failed`);
    const bytes = new Uint8Array(await Bun.file(join(outDir, target.file)).arrayBuffer());
    files.push({
      target: target.target,
      name: target.file,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      size: bytes.byteLength,
    });
  }
  const m = manifest({ version, commit, builtAt: new Date().toISOString(), files });
  await Bun.write(join(outDir, "SHA256SUMS"), sha256sums(files));
  await Bun.write(join(outDir, "manifest.json"), `${JSON.stringify(m, null, 2)}\n`);
  for (const f of files) console.log(`cli: ${f.sha256}  ${f.name} (${(f.size / 1e6).toFixed(1)} MB)`);
  console.log(`cli: ${outDir}`);
  return 0;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(`build-cli: ${(error as Error).message}`);
      process.exit(1);
    },
  );
}
