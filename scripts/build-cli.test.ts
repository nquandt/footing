import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CLI_TARGETS, CliManifest } from "@footing/api-contract";
import { buildCommand, CLI_ENTRY, manifest, parseArgs, sha256sums } from "./build-cli.ts";

// The CLI release build (scripts/build-cli.ts), and the parts of the release workflow and the Bicep that carry it
// (docs/deploy.md#the-cli-release).

const root = new URL("..", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const SHA = "b".repeat(64);

test("four targets, each cross-compiled from the CLI's entry with Bun's --target", () => {
  expect(CLI_TARGETS.map((t) => [t.target, t.bun, t.file])).toEqual([
    ["windows-x64", "bun-windows-x64", "footing-windows-x64.exe"],
    ["linux-x64", "bun-linux-x64", "footing-linux-x64"],
    ["darwin-arm64", "bun-darwin-arm64", "footing-darwin-arm64"],
    ["darwin-x64", "bun-darwin-x64", "footing-darwin-x64"],
  ]);
  for (const t of CLI_TARGETS) {
    const cmd = buildCommand(t, "out");
    expect(cmd.slice(1, 3)).toEqual(["build", "--compile"]);
    expect(cmd).toContain(`--target=${t.bun}`);
    expect(cmd).toContain(CLI_ENTRY);
    expect(cmd.at(-1)?.replaceAll("\\", "/")).toBe(`out/${t.file}`);
  }
  expect(parseArgs([]).targets).toEqual(CLI_TARGETS.map((t) => t.target));
  expect(parseArgs(["--target", "linux-x64", "--out", "x"])).toEqual({ out: "x", targets: ["linux-x64"] });
  expect(() => parseArgs(["--target", "linux-arm64"])).toThrow("unknown target");
});

test("SHA256SUMS is in the format of sha256sum -c; the manifest is checked against the contract", () => {
  expect(
    sha256sums([
      { name: "footing-linux-x64", sha256: SHA },
      { name: "footing-darwin-x64", sha256: "c".repeat(64) },
    ]),
  ).toBe(`${"c".repeat(64)}  footing-darwin-x64\n${SHA}  footing-linux-x64\n`);
  const files = CLI_TARGETS.map((t) => ({ target: t.target, name: t.file, sha256: SHA, size: 10 }));
  const m = manifest({ version: "0.5.0", commit: "abcdef1", builtAt: "2026-12-11T10:00:00.000Z", files });
  expect(CliManifest.parse(JSON.parse(JSON.stringify(m)))).toEqual(m);
  expect(() => manifest({ version: "v0.5.0", commit: null, builtAt: "2026-12-11T10:00:00Z", files })).toThrow();
  const wrongName = [{ ...files[0], name: "footing.exe" }] as typeof files;
  expect(() => manifest({ version: "0.5.0", commit: null, builtAt: "2026-12-11T10:00:00Z", files: wrongName })).toThrow(
    "must be footing-windows-x64.exe",
  );
});

/** The text of one job of a workflow: from `  <name>:` to the next job. */
function job(workflow: string, name: string): string {
  const start = workflow.indexOf(`\n  ${name}:\n`);
  expect(start).toBeGreaterThan(0);
  const rest = workflow.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z][\w-]*:\n/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

test("the release workflow builds and uploads the CLI after the image and before the deploy", () => {
  const workflow = read(".github/workflows/deploy.yml");
  const cli = job(workflow, "cli");
  expect(cli).toContain("needs: [image]");
  expect(cli).toContain("runs-on: ubuntu-24.04");
  expect(cli).toContain("bun scripts/build-cli.ts --out dist/cli");
  expect(cli).toContain("sha256sum -c SHA256SUMS");
  // Entra (OIDC) only, no account key; the folder first, the pointer last.
  expect(cli).toContain("--auth-mode login");
  expect(cli).not.toContain("account-key");
  expect(cli).not.toContain("--auth-mode key");
  expect(cli.indexOf("upload-batch")).toBeLessThan(cli.indexOf("--name latest.json"));
  expect(cli).toContain("gh release");
  const deploy = job(workflow, "deploy");
  expect(deploy).toContain("needs: [check, image, cli]");
  expect(deploy).toContain("needs.cli.result == 'success'");
  // Images are built in GitHub Actions, never in Azure; the CLI is not in the image.
  expect(workflow).not.toMatch(/az acr build/);
  expect(read("Dockerfile")).not.toContain("build-cli");
});

test("the Bicep: a private container, Entra roles on it, and the ticket path open to Easy Auth", () => {
  const bicep = read("infra/main.bicep");
  expect(bicep).toContain("param cliContainerName string = 'cli'");
  expect(bicep).toMatch(/resource cliContainer [^\n]+= if \(deployBase\) \{\n[^}]*publicAccess: 'None'/);
  // Storage Blob Data Reader for footing-id, Storage Blob Data Contributor for the uploader, both on the container.
  expect(bicep).toContain("var roleBlobDataReader = '2a2b9908-6ea1-4ae2-8e65-a410df84e7d1'");
  expect(bicep).toContain("var roleBlobDataContributor = 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'");
  expect(bicep.match(/scope: cliContainer/g)?.length).toBe(2);
  expect(bicep).toContain("excludedPaths: ['/healthz', '/v1/version', '/cli/download']");
  expect(bicep).toContain("{ name: 'FOOTING_CLI_CONTAINER', value: cliContainerName }");
});
