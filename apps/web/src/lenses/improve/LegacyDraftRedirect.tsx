import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { useProposals } from "../../api/client.ts";
import { ACTIVE_STATUSES, activeFor } from "../../ui/drafts.ts";
import { Loading } from "../../ui/states.tsx";

const route = getRouteApi("/repos/$repoId/draft/$topic");

/** Send bookmarked prototype URLs to the server proposal, or back to the repo when none exists. */
export function LegacyDraftRedirect() {
  const { repoId, topic } = route.useParams();
  const proposals = useProposals({ repo: repoId, topic, status: ACTIVE_STATUSES.join(",") });
  const navigate = useNavigate();
  const active = activeFor(proposals.data?.items ?? [], repoId, topic);

  useEffect(() => {
    if (!proposals.data && !proposals.isError) return;
    if (active) void navigate({ to: "/proposals/$proposalId", params: { proposalId: active.id }, replace: true });
    else void navigate({ to: "/repos/$repoId", params: { repoId }, replace: true });
  }, [active, navigate, proposals.data, proposals.isError, repoId]);

  return <Loading what="the draft" />;
}
