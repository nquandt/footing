import { z } from "zod";

// Claims: the `manual` ownership source (docs/specs/ownership.md, declared confidence). A contributor claims a repo
// with no declared owner (no CODEOWNERS default owner) for themselves or for one of their teams. One active claim per
// repo; a release or a reassignment ends it and keeps it as history. A CODEOWNERS default owner wins over a claim.

export const ClaimOwner = z.object({
  kind: z.enum(["person", "team"]),
  /** The person's user id (Entra object id) or the configured team's id. */
  id: z.string().min(1),
  /** The display name when claimed. */
  name: z.string(),
});
export type ClaimOwner = z.infer<typeof ClaimOwner>;

export const ClaimEndReason = z.enum(["released", "reassigned"]);
export type ClaimEndReason = z.infer<typeof ClaimEndReason>;

export const RepoClaim = z.object({
  id: z.string(),
  repoId: z.string(),
  owner: ClaimOwner,
  /** Who made the claim: the person themselves, or the admin who reassigned it. */
  claimedBy: z.string(),
  claimedByName: z.string(),
  claimedAt: z.string(),
  /** Null while the claim is active. */
  endedAt: z.string().nullable(),
  endedBy: z.string().nullable(),
  endReason: ClaimEndReason.nullable(),
});
export type RepoClaim = z.infer<typeof RepoClaim>;
