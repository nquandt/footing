import { z } from "zod";

const timestamp = z.iso.datetime({ offset: true });

// Claims: the `manual` ownership source (docs/specs/ownership.md, declared confidence). A contributor claims a repo
// with no declared owner (no CODEOWNERS default owner) for themselves or for one of their teams. One active claim per
// repo; a release or a reassignment ends it and keeps it as history. A CODEOWNERS default owner wins over a claim.

export const ClaimOwner = z.object({
  kind: z.enum(["person", "team"]),
  /** The person's user id (Entra object id) or the configured team's id. */
  id: z.string().min(1),
  /** The display name when claimed. */
  name: z.string().min(1),
});
export type ClaimOwner = z.infer<typeof ClaimOwner>;

export const ClaimEndReason = z.enum(["released", "reassigned"]);
export type ClaimEndReason = z.infer<typeof ClaimEndReason>;

export const RepoClaim = z
  .object({
    id: z.string().min(1),
    repoId: z.string().min(1),
    owner: ClaimOwner,
    /** Who made the claim: the person themselves, or the admin who reassigned it. */
    claimedBy: z.string().min(1),
    claimedByName: z.string().min(1),
    claimedAt: timestamp,
    /** Null while the claim is active. */
    endedAt: timestamp.nullable(),
    endedBy: z.string().min(1).nullable(),
    endReason: ClaimEndReason.nullable(),
  })
  .superRefine((claim, ctx) => {
    const active = claim.endedAt === null;
    if (active && (claim.endedBy !== null || claim.endReason !== null))
      ctx.addIssue({ code: "custom", path: ["endedAt"], message: "active claims cannot have an end actor or reason" });
    if (!active && (!claim.endedBy || !claim.endReason))
      ctx.addIssue({ code: "custom", path: ["endedAt"], message: "ended claims need an end actor and reason" });
  });
export type RepoClaim = z.infer<typeof RepoClaim>;
