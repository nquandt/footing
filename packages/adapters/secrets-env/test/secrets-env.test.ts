import { expect, test } from "bun:test";
import { envNameFor, envSecretStore } from "../src/index.ts";

test("env and kv refs resolve to environment variables", async () => {
  const store = envSecretStore({ GITHUB_TOKEN: "t1", GITHUB_READER_TOKEN: "t2", EMPTY: "" });
  expect(await store.get("env:GITHUB_TOKEN")).toBe("t1");
  expect(await store.get("env://GITHUB_TOKEN")).toBe("t1");
  expect(await store.get("kv://github-reader-token")).toBe("t2");
  expect(await store.get("env:EMPTY")).toBeNull();
  expect(await store.get("env:MISSING")).toBeNull();
  expect(await store.get("vault:whatever")).toBeNull();
  expect(envNameFor("kv://ado.reader-pat")).toBe("ADO_READER_PAT");
});
