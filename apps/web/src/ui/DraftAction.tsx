import { Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { useDraftAvailability, useProposals, useStartProposal } from "../api/client.ts";
import { ACTIVE_STATUSES, activeFor, availabilityText } from "./drafts.ts";

type Props = { repoId: string; topicId: string; topicTitle: string; remedy: string };

/** A repo/practice Draft action backed only by the server's availability and proposal APIs. */
export function DraftAction({ repoId, topicId, topicTitle, remedy }: Props) {
  const availability = useDraftAvailability(repoId);
  const proposals = useProposals({ repo: repoId, topic: topicId, status: ACTIVE_STATUSES.join(",") });
  const start = useStartProposal();
  const navigate = useNavigate();
  const [notes, setNotes] = useState("");
  const active = activeFor(proposals.data?.items ?? [], repoId, topicId);
  const needsNotes = remedy === "draft-with-input";

  if (proposals.isPending) return <span className="muted small">Checking for a draft…</span>;
  if (proposals.isError)
    return (
      <span className="muted small" role="alert">
        Couldn't check for a draft: {proposals.error.message}
      </span>
    );
  if (active)
    return (
      <Link className="button-link" to="/proposals/$proposalId" params={{ proposalId: active.id }}>
        View draft
      </Link>
    );
  if (availability.isPending) return <span className="muted small">Checking draft availability…</span>;
  if (availability.isError)
    return (
      <span className="muted small" role="alert">
        Couldn't check draft availability: {availability.error.message}
      </span>
    );
  if (!availability.data.available) {
    return (
      <span className="muted small" title={availability.data.detail ?? undefined}>
        {availabilityText(availability.data)}
      </span>
    );
  }

  return (
    <form
      className="draft-action"
      onSubmit={(event) => {
        event.preventDefault();
        start.mutate(
          { repoId, body: { topicId, ...(notes.trim() ? { notes: notes.trim() } : {}) } },
          {
            onSuccess: (proposal) =>
              void navigate({ to: "/proposals/$proposalId", params: { proposalId: proposal.id } }),
          },
        );
      }}
    >
      {needsNotes && (
        <label>
          Notes for the agent
          <textarea
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
            maxLength={2000}
            required
            rows={3}
            aria-label={`Notes for the agent about ${topicTitle}`}
          />
        </label>
      )}
      <button type="submit" className="primary" disabled={start.isPending || (needsNotes && !notes.trim())}>
        {start.isPending ? "Starting…" : "Draft"}
      </button>
      {start.isError && (
        <span className="small" role="alert">
          {start.error.message}
        </span>
      )}
    </form>
  );
}
