import { describe, expect, test } from "bun:test";
import { localBuildCommand, missingImageMessage, parseArgs } from "../scripts/deploy.ts";

describe("scripts/deploy.ts: the image", () => {
  test("--build local is the only build; the deploy itself builds nothing in Azure", () => {
    expect(parseArgs(["--tag", "v1.0.0", "--build", "local"])).toMatchObject({ tag: "v1.0.0", build: "local" });
    expect(parseArgs(["--tag", "v1.0.0"]).build).toBeUndefined();
    expect(() => parseArgs(["--build", "acr"])).toThrow("--build must be local");
    expect(() => parseArgs(["--build"])).toThrow("--build needs a value");
  });

  test("localBuildCommand: buildx for linux/amd64, one manifest (no attestations), pushed", () => {
    expect(localBuildCommand("r.azurecr.io/footing:v1.0.0")).toEqual([
      "docker",
      "buildx",
      "build",
      "--platform",
      "linux/amd64",
      "--provenance=false",
      "--sbom=false",
      "--tag",
      "r.azurecr.io/footing:v1.0.0",
      "--push",
      ".",
    ]);
  });

  test("missingImageMessage names both ways to get the image", () => {
    const message = missingImageMessage("r.azurecr.io/footing:v1.0.0");
    expect(message).toContain("deploy.yml");
    expect(message).toContain("--build local");
  });
});
