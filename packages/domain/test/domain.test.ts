import { describe, expect, test } from "bun:test";
import {
  canonicalKey,
  Fact,
  newId,
  parseCanonicalKey,
  Repository,
  statusAllowsLevel,
  statusUnconfirms,
  ulid,
} from "../src/index.ts";

describe("ids", () => {
  test("ulid is 26 Crockford base32 chars and sorts by time", () => {
    const a = ulid(1_700_000_000_000, new Uint8Array(10));
    const b = ulid(1_700_000_000_001, new Uint8Array(10));
    expect(a).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(a < b).toBe(true);
  });

  test("newId is prefixed by entity", () => {
    expect(newId("repo")).toMatch(/^repo_[0-9A-Z]{26}$/);
  });

  test("canonical key", () => {
    expect(canonicalKey("github", "GitHub.com", "contoso/footing")).toBe("github:github.com/contoso/footing");
    expect(canonicalKey("azure-devops", "dev.azure.com", "/contoso/Payments/payments-api/")).toBe(
      "azure-devops:dev.azure.com/contoso/Payments/payments-api",
    );
    expect(parseCanonicalKey("github:ghe.example.com/platform/infra")).toEqual({
      kind: "github",
      host: "ghe.example.com",
      path: "platform/infra",
    });
    expect(parseCanonicalKey("nope")).toBeNull();
  });
});

describe("schemas", () => {
  test("fact requires source and ISO timestamp", () => {
    expect(
      Fact.safeParse({
        key: "repo.archived",
        value: false,
        source: "connector:github@0.1.0",
        observedAt: "2026-12-08T10:00:00.000Z",
      }).success,
    ).toBe(true);
    expect(Fact.safeParse({ key: "repo.archived", value: false, source: "", observedAt: "yesterday" }).success).toBe(
      false,
    );
  });

  test("repository visibility is an enum", () => {
    const base = {
      id: "repo_1",
      key: "github:github.com/contoso/a",
      externalId: "x",
      connectionId: "c",
      namespaceId: "n",
      name: "a",
      path: "contoso/a",
      url: "https://github.com/contoso/a",
      defaultBranch: "main",
      archived: false,
      disabled: false,
      fork: false,
      createdAt: null,
      pushedAt: null,
      firstSeenAt: "2026-12-08T10:00:00Z",
      lastSeenAt: "2026-12-08T10:00:00Z",
      deletedAt: null,
    };
    expect(Repository.safeParse({ ...base, visibility: "internal" }).success).toBe(true);
    expect(Repository.safeParse({ ...base, visibility: "secret" }).success).toBe(false);
  });

  test("status semantics for levels", () => {
    expect(["pass", "warn", "not_applicable"].every((s) => statusAllowsLevel(s as never))).toBe(true);
    expect(statusAllowsLevel("fail")).toBe(false);
    expect(statusUnconfirms("unknown")).toBe(true);
    expect(statusUnconfirms("fail")).toBe(false);
  });
});
