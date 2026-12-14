# ADR-0023: The images are in the GitHub Container Registry, not in Azure Container Registry

- Status: Accepted
- Date: 2026-12-13

## Context

[ADR-0021](0021-poc-deploys-like-the-platform-products.md) put the image in an Azure Container Registry, `footing<suffix>`
in `rg-footing`, with the container app pulling it through the identity's AcrPull role. The registry is Basic, and the
workflow had to keep it under its 10 GB by deleting old tags (`scripts/registry-cleanup.ts`). The platform dashboard
moved its images to GHCR (platform ADR 0016) for the same reasons: no registry resource to pay for, no cleanup, and
the image is public, so the app pulls it with no credential.

## Decision

- **The image** is `ghcr.io/nquandt/footing:<tag>`, built and pushed by the job `image` of
  [`deploy.yml`](../../.github/workflows/deploy.yml) with `docker/build-push-action` and the workflow's own token
  (`packages: write`). One image manifest for linux/amd64, with no provenance or SBOM attestation.
- **The package is public**, so the container app and `scripts/deploy.ts` read it anonymously. The owner sets its
  visibility once after the first push.
- **No Azure Container Registry** in the image path: the Bicep template declares no registry and no AcrPull role, the
  container app has no `registries`, and the workflow deletes no images.
- **Local builds** (`--build local`) push to the same repository, after `docker login ghcr.io`.

## Consequences

- The Azure registry `footing<suffix>` is no longer used. Its deletion is the owner's, after the first deploy from
  GHCR is verified. A base deploy no longer creates it, and the identity's AcrPull assignment on it goes with it.
- Other deployments that build images must change the repository in `scripts/deploy.ts` (`IMAGE_REPOSITORY`) and in
  `infra/main.bicep` (`imageRepository`); a test keeps the two equal.
- The GHCR package's retention is GitHub's, not ours: old versions are not deleted automatically.
