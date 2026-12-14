#!/usr/bin/env bun
/**
 * Run the handoff library against Litestream 0.5.18. By default this starts Azurite in local Docker; a person can
 * instead use `--account <name> --container <name>` with LITESTREAM_AZURE_ACCOUNT_KEY set. CI does not run this script.
 *
 *   bun run scripts/handoff-litestream.ts [--keep]
 *   bun run scripts/handoff-litestream.ts --account <name> --container <name>
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { BlobServiceClient, StorageSharedKeyCredential } from "@azure/storage-blob";
import { type AzureReplicaOptions, replicaUrl } from "../packages/handoff/src/azure.ts";

const { values } = parseArgs({
  options: {
    account: { type: "string" },
    container: { type: "string" },
    keep: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});
if (values.help) {
  console.log("Usage: bun run scripts/handoff-litestream.ts [--keep] [--account <name> --container <name>]");
  process.exit(0);
}
if (Boolean(values.account) !== Boolean(values.container)) {
  console.error("FAIL: Azure configuration: --account and --container must be used together");
  throw new Error("--account and --container must be used together");
}

const repo = join(import.meta.dir, "..");
const suffix = `${process.pid}-${randomUUID().slice(0, 8)}`;
const network = `footing-handoff-${suffix}`;
const azurite = `footing-handoff-azurite-${suffix}`;
const runner = `footing-handoff-runner-${suffix}`;
const image = "footing-handoff-litestream:local";
const azuriteImage = "mcr.microsoft.com/azure-storage/azurite:3.38.0";
const azuriteAccount = "devstoreaccount1";
const azuriteContainer = "sqlite";
const azuriteKey = "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";
const accountKey = process.env.LITESTREAM_AZURE_ACCOUNT_KEY;
if (values.account && !accountKey) {
  console.error("FAIL: Azure configuration: set LITESTREAM_AZURE_ACCOUNT_KEY for the Azure test");
  throw new Error("set LITESTREAM_AZURE_ACCOUNT_KEY for the Azure test");
}

const prefix = `footing-handoff-test-${suffix}`;
let activeNetwork = false;
let activeAzurite = false;
let code = 1;

async function dockerfile(): Promise<string> {
  const imageDockerfile = await Bun.file(join(repo, "Dockerfile")).text();
  const start = imageDockerfile.indexOf("FROM debian:bookworm-slim AS litestream");
  const end = imageDockerfile.indexOf("\n\n", start);
  if (start < 0 || end < 0) throw new Error("Dockerfile has no Litestream build stage");
  return [
    imageDockerfile.slice(start, end),
    "",
    "FROM oven/bun:1.4.5",
    "RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*",
    "COPY --from=litestream /opt/litestream /opt/litestream",
    "COPY --from=litestream /opt/litestream-0.3 /opt/litestream-0.3",
    "ENV PATH=/opt/litestream:$PATH LITESTREAM_VFS=/opt/litestream/litestream.so LITESTREAM_V3_BIN=/opt/litestream-0.3/litestream",
    "",
  ].join("\n");
}

function docker(args: string[], input?: string, quiet = false): number {
  const result = Bun.spawnSync(["docker", ...args], {
    stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
    stdout: quiet ? "ignore" : "inherit",
    stderr: "inherit",
  });
  return result.exitCode;
}

async function step<T>(name: string, run: () => Promise<T> | T): Promise<T> {
  try {
    const result = await run();
    console.log(`PASS: ${name}`);
    return result;
  } catch (error) {
    console.error(`FAIL: ${name}: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
}

async function deleteAzurePrefix(options: AzureReplicaOptions): Promise<void> {
  const key = process.env.LITESTREAM_AZURE_ACCOUNT_KEY;
  if (!key) throw new Error("LITESTREAM_AZURE_ACCOUNT_KEY is required to remove the test replica prefix");
  const service = new BlobServiceClient(
    `https://${options.account}.blob.core.windows.net`,
    new StorageSharedKeyCredential(options.account, key),
  );
  const container = service.getContainerClient(options.container);
  if (!(await container.exists())) return;
  for await (const blob of container.listBlobsFlat({ prefix: `${options.path}/` })) {
    await container.getBlobClient(blob.name).deleteIfExists();
  }
}

const settings: AzureReplicaOptions =
  values.account && values.container
    ? { account: values.account, container: values.container, path: prefix }
    : {
        account: azuriteAccount,
        container: azuriteContainer,
        path: prefix,
        endpoint: `http://${azurite}:10000/${azuriteAccount}`,
      };
const url = replicaUrl(settings);
console.log(values.account ? "INFO: using the real Azure Blob account" : "INFO: using local Azurite");

try {
  await step("Build the Litestream 0.5.18 test image", async () => {
    if (docker(["build", "-t", image, "-"], await dockerfile()) !== 0) throw new Error("docker build failed");
  });
  let runnerNetwork: string[] = [];
  const environment = [
    "-e",
    "FOOTING_TEST_LITESTREAM=1",
    "-e",
    `FOOTING_DB_REPLICA_ACCOUNT=${settings.account}`,
    "-e",
    `FOOTING_DB_REPLICA_CONTAINER=${settings.container}`,
    "-e",
    `FOOTING_DB_REPLICA_PATH=${settings.path}`,
    "-e",
    `FOOTING_DB_REPLICA_LEGACY_PATH=${settings.path}/legacy`,
    "-e",
    `LITESTREAM_REPLICA_URL=${url}`,
    "-e",
    values.account ? "LITESTREAM_AZURE_ACCOUNT_KEY" : `LITESTREAM_AZURE_ACCOUNT_KEY=${azuriteKey}`,
  ];
  if (settings.endpoint) {
    environment.push("-e", `FOOTING_DB_REPLICA_ENDPOINT=${settings.endpoint}`);
    await step("Create the Azurite test network", () => {
      if (docker(["network", "create", network], undefined, true) !== 0) {
        throw new Error("docker network create failed");
      }
      activeNetwork = true;
    });
    await step("Start Azurite", () => {
      if (
        docker(
          [
            "run",
            "-d",
            "--name",
            azurite,
            "--network",
            network,
            azuriteImage,
            "azurite-blob",
            "--blobHost",
            "0.0.0.0",
            "--skipApiVersionCheck",
            "--loose",
          ],
          undefined,
          true,
        ) !== 0
      ) {
        throw new Error("Azurite did not start");
      }
      activeAzurite = true;
      runnerNetwork = ["--network", network];
    });
  }

  const script = [
    "set -eu",
    "mkdir /w",
    "cd /repo && tar --exclude=node_modules --exclude=.git --exclude=.claude -cf - . | tar -xf - -C /w",
    "cd /w && bun install --frozen-lockfile >/dev/null",
    "bun test packages/handoff/test/handoff.test.ts packages/handoff/test/handoff-litestream-sync.test.ts apps/server/test/handoff-litestream.test.ts",
  ].join("\n");
  await step("Run handoff tests against the configured Blob Storage", () => {
    code = docker([
      "run",
      "--rm",
      "--name",
      runner,
      ...runnerNetwork,
      "-v",
      `${repo}:/repo:ro`,
      ...environment,
      image,
      "sh",
      "-c",
      script,
    ]);
    if (code !== 0) throw new Error(`handoff tests exited ${code}`);
  });
  code = 0;
} catch (error) {
  console.error(`FAIL: handoff test run: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  if (values.account) {
    try {
      await step("Delete the temporary Azure replica prefix", () => deleteAzurePrefix(settings));
    } catch {
      code = 1;
    }
  }
  if (values.keep) {
    console.log("PASS: keep requested; local test containers remain available");
  } else {
    if (activeAzurite) {
      if (docker(["rm", "-f", azurite], undefined, true) === 0) console.log("PASS: stop Azurite");
      else {
        console.error("FAIL: stop Azurite");
        code = 1;
      }
    }
    if (activeNetwork) {
      if (docker(["network", "rm", network], undefined, true) === 0) console.log("PASS: remove the Azurite network");
      else {
        console.error("FAIL: remove the Azurite network");
        code = 1;
      }
    }
    if (!activeNetwork && !activeAzurite) console.log("PASS: no local test containers to remove");
  }
}
if (code === 0) console.log("PASS: all handoff test steps completed");
else console.error("FAIL: one or more handoff test steps failed");
process.exit(code);
