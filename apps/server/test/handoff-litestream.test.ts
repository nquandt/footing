import type { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlobServiceClient, StorageSharedKeyCredential } from "@azure/storage-blob";
import { type AzureReplicaOptions, type Handoff, LitestreamReplica, replicaUrl } from "@footing/handoff";
import { openSqliteStore } from "@footing/store-sqlite";
import { chooseReplicaRestoreSource, openServerDatabase } from "../src/database.ts";

const account = process.env.FOOTING_DB_REPLICA_ACCOUNT ?? "";
const container = process.env.FOOTING_DB_REPLICA_CONTAINER ?? "";
const prefix = process.env.FOOTING_DB_REPLICA_PATH ?? "";
const endpoint = process.env.FOOTING_DB_REPLICA_ENDPOINT;
const key = process.env.LITESTREAM_AZURE_ACCOUNT_KEY ?? "";
const legacyBinary = process.env.LITESTREAM_V3_BIN ?? "";
const enabled =
  process.env.FOOTING_TEST_LITESTREAM === "1" &&
  account !== "" &&
  container !== "" &&
  prefix !== "" &&
  key !== "" &&
  legacyBinary !== "" &&
  process.platform !== "win32";
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

test("restore source prefers the current replica, then a Litestream 0.3 generation", () => {
  expect(chooseReplicaRestoreSource(true, true)).toBe("current");
  expect(chooseReplicaRestoreSource(true, false)).toBe("current");
  expect(chooseReplicaRestoreSource(false, true)).toBe("legacy-v3");
  expect(chooseReplicaRestoreSource(false, false)).toBe("fresh");
});

async function waitForWriter(handoff: Handoff<Database>): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  let unsubscribe = () => {};
  unsubscribe = handoff.onWriter(() => {
    unsubscribe();
    resolve();
  });
  if (handoff.role === "writer") {
    unsubscribe();
    resolve();
  }
  await promise;
}
function requireHandoff(handoff: Handoff<Database> | null): Handoff<Database> {
  if (!handoff) throw new Error("replicated server database has no handoff");
  return handoff;
}

function replicaOptions(path: string): AzureReplicaOptions {
  return { account, container, path, ...(endpoint ? { endpoint } : {}), syncInterval: "1s" };
}

function setReplicaEnvironment(path: string, legacyPath?: string): () => void {
  const values: Record<string, string | undefined> = {
    FOOTING_DB_REPLICA_ACCOUNT: account,
    FOOTING_DB_REPLICA_CONTAINER: container,
    FOOTING_DB_REPLICA_PATH: path,
    FOOTING_DB_REPLICA_LEGACY_PATH: legacyPath,
    FOOTING_DB_REPLICA_ENDPOINT: endpoint,
    FOOTING_DB_REPLICA_SYNC_INTERVAL: "1s",
    LITESTREAM_REPLICA_URL: replicaUrl(replicaOptions(path)),
  };
  const previous = new Map(Object.keys(values).map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  return () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

async function hasLegacyGeneration(path: string): Promise<boolean> {
  const credential = new StorageSharedKeyCredential(account, key);
  const service = new BlobServiceClient(endpoint ?? `https://${account}.blob.core.windows.net`, credential);
  const client = service.getContainerClient(container);
  for await (const blob of client.listBlobsFlat({ prefix: `${path}/generations/` })) {
    if (blob.name) return true;
  }
  return false;
}

async function waitForLegacyGeneration(path: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (await hasLegacyGeneration(path)) return;
    await Bun.sleep(100);
  }
  throw new Error(`Litestream 0.3 did not write a generation under ${path}`);
}

function connection(id: string) {
  return {
    id,
    kind: "github" as const,
    displayName: `GitHub ${id}`,
    host: "github.com",
    scope: "handoff-test",
    config: {},
    credentialRef: null,
    role: "reader" as const,
    enabled: true,
  };
}

test.skipIf(!enabled)("the server handoff restores rows after a handover", async () => {
  const root = mkdtempSync(join(tmpdir(), "footing-handoff-"));
  folders.push(root);
  const opened: Awaited<ReturnType<typeof openServerDatabase>>[] = [];
  const open = async (path: string) => {
    const database = await openServerDatabase(path, process.env, () => {});
    opened.push(database);
    return database;
  };
  const close = async (database: (typeof opened)[number]) => {
    await database.close();
    opened.splice(opened.indexOf(database), 1);
  };
  const replicaPath = `${prefix}/handover-${randomUUID()}`;
  const restoreEnvironment = setReplicaEnvironment(replicaPath);
  try {
    const first = await open(join(root, "first", "footing.db"));
    const firstHandoff = requireHandoff(first.handoff);
    await waitForWriter(firstHandoff);
    const rowId = randomUUID();
    await first.store.tx((unit) => unit.connections.upsert(connection(rowId)));

    const second = await open(join(root, "second", "footing.db"));
    const secondHandoff = requireHandoff(second.handoff);
    await close(first);
    await waitForWriter(secondHandoff);
    expect(
      secondHandoff
        .read()
        .query<{ id: string }, [string]>("SELECT id FROM connections WHERE id = ?")
        .get(rowId),
    ).toEqual({ id: rowId });
    await close(second);
  } finally {
    try {
      for (const database of opened.reverse()) await database.close();
    } finally {
      restoreEnvironment();
    }
  }
});

test.skipIf(!enabled)("the server imports a Litestream 0.3 replica", async () => {
  const root = mkdtempSync(join(tmpdir(), "footing-litestream-"));
  folders.push(root);
  const opened: Awaited<ReturnType<typeof openServerDatabase>>[] = [];
  const open = async (path: string) => {
    const database = await openServerDatabase(path, process.env, () => {});
    opened.push(database);
    return database;
  };
  const close = async (database: (typeof opened)[number]) => {
    await database.close();
    opened.splice(opened.indexOf(database), 1);
  };
  const importRoot = `${prefix}/legacy-import-${randomUUID()}`;
  const newPath = `${importRoot}/v5`;
  const oldPath = `${importRoot}/v3`;
  const restoreEnvironment = setReplicaEnvironment(newPath, oldPath);
  try {
    const legacyFile = join(root, "legacy", "footing.db");
    mkdirSync(join(root, "legacy"), { recursive: true });
    const legacyStore = openSqliteStore(legacyFile);
    const rowId = randomUUID();
    await legacyStore.tx((unit) => unit.connections.upsert(connection(rowId)));
    legacyStore.close();

    const legacyOptions = replicaOptions(oldPath);
    const legacyWriter = Bun.spawn([legacyBinary, "replicate", legacyFile, replicaUrl(legacyOptions)], {
      stdout: "inherit",
      stderr: "inherit",
    });
    let exitCode: number | undefined;
    const exited = legacyWriter.exited.then((code) => {
      exitCode = code;
      return code;
    });
    try {
      await waitForLegacyGeneration(oldPath);
    } finally {
      if (exitCode === undefined) legacyWriter.kill("SIGTERM");
      await exited;
    }

    const imported = await open(join(root, "imported", "footing.db"));
    const importedHandoff = requireHandoff(imported.handoff);
    await waitForWriter(importedHandoff);
    expect(
      importedHandoff
        .read()
        .query<{ id: string }, [string]>("SELECT id FROM connections WHERE id = ?")
        .get(rowId),
    ).toEqual({ id: rowId });
    await close(imported);
    expect(await new LitestreamReplica(replicaOptions(newPath)).exists()).toBe(true);
  } finally {
    try {
      for (const database of opened.reverse()) await database.close();
    } finally {
      restoreEnvironment();
    }
  }
});
