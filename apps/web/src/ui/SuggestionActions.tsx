import type { SuggestionDto } from "@footing/api-contract";
import { useState } from "react";
import { useSuggestionAction } from "../api/client.ts";

// The moves on one suggestion (opportunity): Improve and the repository page both show them.

export const SNOOZE_DAYS = 30;

/** The moves the server allows on this suggestion (`actions`), for a contributor. */
export function SuggestionActions({ s, me }: { s: SuggestionDto; me: string | undefined }) {
  const act = useSuggestionAction();
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState("");
  const can = new Set(s.actions);
  const busy = act.isPending;
  if (asking)
    return (
      <form
        style={{ display: "inline-flex", gap: "0.25rem" }}
        onSubmit={(e) => {
          e.preventDefault();
          act.mutate(
            { id: s.id, action: "wont-adopt", body: { reason } },
            {
              onSuccess: () => {
                setAsking(false);
                setReason("");
              },
            },
          );
        }}
      >
        <label className="sr-only" htmlFor={`why-${s.id}`}>
          Why won't the team adopt it?
        </label>
        <input
          id={`why-${s.id}`}
          value={reason}
          maxLength={500}
          placeholder="Why not?"
          onChange={(e) => setReason(e.target.value)}
        />
        <button type="submit" disabled={busy || !reason.trim()}>
          Save
        </button>
        <button type="button" className="link" onClick={() => setAsking(false)}>
          Cancel
        </button>
        {act.isError && <span className="small">{act.error.message}</span>}
      </form>
    );
  const until = new Date(Date.now() + SNOOZE_DAYS * 86_400_000).toISOString().slice(0, 10);
  return (
    <span style={{ display: "inline-flex", gap: "0.25rem", marginRight: "0.25rem" }}>
      {can.has("reopen") && (
        <button type="button" disabled={busy} onClick={() => act.mutate({ id: s.id, action: "reopen" })}>
          Reopen
        </button>
      )}
      {can.has("assign") && s.assigneeId !== me && s.state === "open" && (
        <button type="button" disabled={busy} onClick={() => act.mutate({ id: s.id, action: "assign" })}>
          Take it on
        </button>
      )}
      {can.has("unassign") && s.assigneeId === me && s.state === "open" && (
        <button type="button" disabled={busy} onClick={() => act.mutate({ id: s.id, action: "unassign" })}>
          Hand it back
        </button>
      )}
      {can.has("snooze") && s.state === "open" && (
        <button
          type="button"
          disabled={busy}
          title={`Hide it until ${until}`}
          onClick={() => act.mutate({ id: s.id, action: "snooze", body: { until } })}
        >
          Snooze {SNOOZE_DAYS} days
        </button>
      )}
      {can.has("wont-adopt") && s.state === "open" && (
        <button type="button" disabled={busy} onClick={() => setAsking(true)}>
          Won't adopt
        </button>
      )}
      {act.isError && <span className="small">{act.error.message}</span>}
    </span>
  );
}
