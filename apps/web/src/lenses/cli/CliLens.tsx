import { CLI_TARGETS, type CliManifest, type CliTarget } from "@footing/api-contract";
import { useState } from "react";
import { cliTicket, useCliInfo } from "../../api/client.ts";
import { ErrorNote, Loading } from "../../ui/states.tsx";
import { guessTarget, installCommand, targetFile } from "./install.ts";

// "Install the CLI": the release this Footing serves (docs/specs/web-ui.md#install-the-cli). The download buttons use
// the browser's sign-in; the one-line command gets a download ticket first (good for 10 minutes), because a
// terminal has no sign-in. Then the prerequisites and a quick start of judge and propose (README).

const BUILD_FROM_CLONE = `git clone https://github.com/nquandt/footing && cd footing
bun install
bun build --compile apps/cli/src/main.ts --outfile ~/.local/bin/footing
#   Windows: --outfile $HOME/bin/footing.exe (a folder on your PATH)
footing --version`;

export function CliLens() {
  const info = useCliInfo();
  return (
    <section aria-labelledby="cli-title">
      <div className="page-head">
        <h1 id="cli-title">Install the CLI</h1>
        {info.data?.latest && <span className="sub">Footing {info.data.latest.version}</span>}
      </div>
      <p className="lead">
        The <code>footing</code> CLI grades a repository on your computer with Footing's judge and drafts a practice as
        a branch with the author agent. It works on any git checkout and needs no Footing server: the agent is the
        GitHub Copilot CLI, signed in as you.
      </p>
      {info.isPending ? (
        <Loading what="the CLI release" />
      ) : info.isError ? (
        <ErrorNote error={info.error} />
      ) : info.data.latest ? (
        <Release latest={info.data.latest} />
      ) : (
        <div className="card">
          <h2>No release here yet</h2>
          <p>
            {info.data.configured
              ? "This Footing has no CLI release uploaded yet: the next release adds it."
              : "This Footing does not serve the CLI."}{" "}
            Build it from a clone instead (Bun 1.3+):
          </p>
          <pre>{BUILD_FROM_CLONE}</pre>
        </div>
      )}
      <Prerequisites />
      <QuickStart />
    </section>
  );
}

function Release({ latest }: { latest: CliManifest }) {
  const [target, setTarget] = useState<CliTarget>(() =>
    guessTarget(navigator.userAgent, (navigator as { platform?: string }).platform ?? ""),
  );
  const [command, setCommand] = useState<{ target: CliTarget; text: string; expiresAt: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const available = CLI_TARGETS.filter((t) => latest.files.some((f) => f.target === t.target));
  const file = latest.files.find((f) => f.target === target);
  const shown = command?.target === target ? command : null;

  async function makeCommand() {
    if (!file) return;
    setError(null);
    setCopied(false);
    try {
      const ticket = await cliTicket(latest.version, file.name);
      const url = new URL(ticket.path, window.location.origin).toString();
      setCommand({ target, text: installCommand(target, url, file.sha256), expiresAt: ticket.expiresAt });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div className="card">
      <h2>Footing {latest.version}</h2>
      <fieldset className="quick" style={{ border: 0, padding: 0, minWidth: 0 }}>
        <legend className="sr-only">Your system</legend>
        {available.map((t) => (
          <button key={t.target} type="button" aria-pressed={t.target === target} onClick={() => setTarget(t.target)}>
            {t.label}
          </button>
        ))}
      </fieldset>
      {file ? (
        <>
          <h3>One command</h3>
          <p className="small muted">
            {target === "windows-x64"
              ? "In PowerShell. It installs footing.exe in %LOCALAPPDATA%\\footing\\bin and adds that folder to your Path."
              : "In a terminal. It installs footing in ~/.local/bin; if that folder is not on your PATH, add it to your shell's start file."}{" "}
            The command checks the SHA-256 before it installs. Its download address works for 10 minutes, without
            sign-in: don't share it.
          </p>
          {shown ? (
            <>
              <pre>{shown.text}</pre>
              <p className="small">
                <button
                  type="button"
                  onClick={() =>
                    navigator.clipboard.writeText(shown.text).then(
                      () => setCopied(true),
                      () => setCopied(false),
                    )
                  }
                >
                  Copy
                </button>{" "}
                <span className="muted" aria-live="polite">
                  {copied ? "Copied. " : ""}Good until {new Date(shown.expiresAt).toLocaleTimeString()}.
                </span>
              </p>
            </>
          ) : (
            <p>
              <button type="button" onClick={makeCommand}>
                Show the install command
              </button>
            </p>
          )}
          {error && (
            <p role="alert" className="notice">
              {error}
            </p>
          )}
          <h3>Or download the program</h3>
          <p>
            <a href={`/api/v1/cli/${latest.version}/${targetFile(target)}`} download>
              {file.name}
            </a>{" "}
            <span className="small muted">({(file.size / 1e6).toFixed(0)} MB)</span>
            {" · "}
            <a href={`/api/v1/cli/${latest.version}/SHA256SUMS`}>SHA256SUMS</a>
          </p>
          <p className="small">
            SHA-256: <code>{file.sha256}</code>
          </p>
          <p className="small muted">
            Rename it to <code>footing</code> (<code>footing.exe</code> on Windows), put it in a folder on your PATH
            {target === "windows-x64" ? "" : ", and run chmod +x on it"}.
            {target.startsWith("darwin")
              ? " A browser download gets the quarantine mark of macOS: run xattr -d com.apple.quarantine on it, or use the command above. If macOS stops the program, sign it for this computer: codesign --sign - <file>."
              : ""}
            {target === "windows-x64"
              ? " A browser download may get a SmartScreen prompt; the command above does not."
              : ""}
          </p>
        </>
      ) : (
        <p>This release has no program for that system.</p>
      )}
      <p className="small muted">
        Later: <code>footing update --url {window.location.origin}</code> tells you when this Footing has a newer
        version; install it from this page.
      </p>
    </div>
  );
}

function Prerequisites() {
  return (
    <div className="card">
      <h2>Before the first run</h2>
      <ul>
        <li>
          <code>git</code> 2.30 or newer on your PATH.
        </li>
        <li>
          A GitHub Copilot plan, and the Copilot CLI: <code>npm install -g @github/copilot</code> (or{" "}
          <code>winget install GitHub.Copilot</code>, <code>brew install copilot-cli</code>, <code>gh copilot</code>).
        </li>
      </ul>
      <pre>{`footing doctor      # git, gh and the Copilot CLI (--live: one test prompt)
footing login       # the Copilot CLI's sign-in, if it has none (a gh login also works)`}</pre>
    </div>
  );
}

function QuickStart() {
  return (
    <div className="card">
      <h2>Quick start</h2>
      <p>Judge grades the last commit of a checkout (uncommitted changes are not judged) and caches it per commit:</p>
      <pre>{`footing judge ~/src/my-service                 # every judged check; --practice agents-md for one
footing judge . --rejudge                      # judge again, not from the cache`}</pre>
      <p>
        Propose applies one practice as one commit on a new branch. Your checkout is not touched; review the branch,
        then push it yourself or with <code>--push --pr</code>:
      </p>
      <pre>{`footing propose ~/src/my-service --practice agents-md
footing propose . --practice codeowners --push --pr   # draft PR (gh, GitHub only)`}</pre>
      <p className="small muted">
        Results go to <code>~/.footing/runs/</code>. <code>footing --help</code> lists every option.
      </p>
    </div>
  );
}
