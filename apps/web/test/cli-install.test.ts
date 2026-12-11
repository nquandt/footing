import { expect, test } from "bun:test";
import { guessTarget, installCommand, targetFile } from "../src/lenses/cli/install.ts";

// The one-line install commands of the "Install the CLI" page.

const URL_ = "https://footing.example.com/cli/download?ticket=abc.def";
const SHA = "0123456789abcdef".repeat(4);

test("Linux and macOS: download to ~/.local/bin, check the SHA-256 before it is installed, print the version", () => {
  const linux = installCommand("linux-x64", URL_, SHA);
  expect(linux).toBe(
    "mkdir -p ~/.local/bin && " +
      `curl -fsSL '${URL_}' -o ~/.local/bin/footing.download && ` +
      `(cd ~/.local/bin && echo '${SHA}  footing.download' | sha256sum -c -) && ` +
      "chmod +x ~/.local/bin/footing.download && mv ~/.local/bin/footing.download ~/.local/bin/footing && " +
      "~/.local/bin/footing --version",
  );
  const mac = installCommand("darwin-arm64", URL_, SHA);
  expect(mac).toContain("shasum -a 256 -c -");
  expect(mac.indexOf("-c -")).toBeLessThan(mac.indexOf("mv "));
  // A quote in the address cannot end the shell's quoting.
  expect(installCommand("linux-x64", "https://x/'; rm -rf ~", SHA)).toContain(String.raw`'https://x/'\''; rm -rf ~'`);
});

test("Windows: PowerShell, the hash checked before the move, the user's Path changed once", () => {
  const win = installCommand("windows-x64", URL_, SHA);
  expect(win).toContain(`Invoke-WebRequest -UseBasicParsing -Uri '${URL_}' -OutFile "$f.download"`);
  expect(win).toContain(`(Get-FileHash "$f.download" -Algorithm SHA256).Hash -ne '${SHA}'`);
  expect(win.indexOf("Get-FileHash")).toBeLessThan(win.indexOf("Move-Item"));
  expect(win).toContain("-notcontains $d");
  expect(win).toContain("$ProgressPreference = 'SilentlyContinue'");
  expect(installCommand("windows-x64", "https://x/'y", SHA)).toContain("-Uri 'https://x/''y'");
});

test("a hash that is not SHA-256 hex gives no command", () => {
  expect(() => installCommand("linux-x64", URL_, "$(reboot)")).toThrow("SHA-256");
});

test("the browser's system is the first choice", () => {
  expect(guessTarget("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe("windows-x64");
  expect(guessTarget("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")).toBe("darwin-arm64");
  expect(guessTarget("Mozilla/5.0 (X11; Linux x86_64)")).toBe("linux-x64");
  expect(targetFile("darwin-x64")).toBe("footing-darwin-x64");
});
