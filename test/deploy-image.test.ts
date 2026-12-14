import { describe, expect, test } from "bun:test";
import { IMAGE_REPOSITORY, localBuildCommand, missingImageMessage, parseArgs } from "../scripts/deploy.ts";

describe("scripts/deploy.ts: the image", () => {
  test("--build local is the only build; the deploy itself builds nothing in Azure", () => {
    expect(parseArgs(["--tag", "v1.0.0", "--build", "local"])).toMatchObject({ tag: "v1.0.0", build: "local" });
    expect(parseArgs(["--tag", "v1.0.0"]).build).toBeUndefined();
    expect(() => parseArgs(["--build", "acr"])).toThrow("--build must be local");
    expect(() => parseArgs(["--build"])).toThrow("--build needs a value");
  });

  test("localBuildCommand: buildx for linux/amd64, one manifest (no attestations), pushed", () => {
    expect(localBuildCommand("ghcr.io/nquandt/footing:v1.0.0")).toEqual([
      "docker",
      "buildx",
      "build",
      "--platform",
      "linux/amd64",
      "--provenance=false",
      "--sbom=false",
      "--tag",
      "ghcr.io/nquandt/footing:v1.0.0",
      "--push",
      ".",
    ]);
  });

  test("missingImageMessage names both ways to get the image", () => {
    const message = missingImageMessage("ghcr.io/nquandt/footing:v1.0.0");
    expect(message).toContain("deploy.yml");
    expect(message).toContain("--build local");
  });

  test("the image is in GHCR: the deploy and the template name the same repository, no Azure registry", async () => {
    const bicep = await Bun.file(new URL("../infra/main.bicep", import.meta.url)).text();
    expect(bicep).toContain(`var imageRepository = '${IMAGE_REPOSITORY}'`);
    expect(bicep).not.toMatch(/ContainerRegistry|AcrPull|azurecr/);
  });
});
