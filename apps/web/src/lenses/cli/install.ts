import { CLI_TARGETS, type CliTarget } from "@footing/api-contract";

// The install commands of the "Install the CLI" page: one line per system that downloads the program with a
// download ticket (the address needs no sign-in for 10 minutes), checks its SHA-256, and puts it on the PATH.
// Pure functions, so the commands are tested (apps/web/test/cli-install.test.ts).

/** The target of the browser's system, as a first choice: the person can pick another. */
export function guessTarget(userAgent: string, platform = ""): CliTarget {
  const ua = `${userAgent} ${platform}`;
  if (/Windows|Win32|Win64/i.test(ua)) return "windows-x64";
  if (/Mac|iPhone|iPad/i.test(ua)) return "darwin-arm64";
  return "linux-x64";
}

/** Single quotes for a POSIX shell; the URL and the hash have none, but a command must never break on one. */
const sq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
/** Single quotes for PowerShell. */
const psq = (s: string) => `'${s.replaceAll("'", "''")}'`;

/**
 * The one-line install command of a target: download (`url` is the ticket address), check the SHA-256, install as
 * `footing` on the PATH, print the version. Windows: `%LOCALAPPDATA%\footing\bin`, added to the user's Path once.
 * Linux and macOS: `~/.local/bin` (most shells have it on PATH; the page says what to do if not).
 */
export function installCommand(target: CliTarget, url: string, sha256: string): string {
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error("not a SHA-256");
  if (target === "windows-x64") {
    return [
      // Windows PowerShell 5.1 draws a progress bar per chunk, which makes a large download very slow.
      "$ProgressPreference = 'SilentlyContinue'",
      `$d = Join-Path $env:LOCALAPPDATA 'footing\\bin'; $f = Join-Path $d 'footing.exe'`,
      "New-Item -ItemType Directory -Force $d | Out-Null",
      `Invoke-WebRequest -UseBasicParsing -Uri ${psq(url)} -OutFile "$f.download"`,
      `if ((Get-FileHash "$f.download" -Algorithm SHA256).Hash -ne ${psq(sha256)}) { Remove-Item "$f.download"; throw 'footing: the SHA-256 does not match' }`,
      `Move-Item -Force "$f.download" $f`,
      `$p = [Environment]::GetEnvironmentVariable('Path', 'User'); if (($p -split ';') -notcontains $d) { [Environment]::SetEnvironmentVariable('Path', "$p;$d", 'User'); $env:Path += ";$d" }`,
      "& $f --version",
    ].join("; ");
  }
  const check = target === "linux-x64" ? "sha256sum -c -" : "shasum -a 256 -c -";
  return [
    `mkdir -p ~/.local/bin`,
    `curl -fsSL ${sq(url)} -o ~/.local/bin/footing.download`,
    `(cd ~/.local/bin && echo ${sq(`${sha256}  footing.download`)} | ${check})`,
    `chmod +x ~/.local/bin/footing.download`,
    `mv ~/.local/bin/footing.download ~/.local/bin/footing`,
    `~/.local/bin/footing --version`,
  ].join(" && ");
}

/** The file of a target in a release folder. */
export function targetFile(target: CliTarget): string {
  const t = CLI_TARGETS.find((x) => x.target === target);
  if (!t) throw new Error(`unknown target ${target}`);
  return t.file;
}
