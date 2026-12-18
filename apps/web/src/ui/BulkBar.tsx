import { useState } from "react";
import { useStartProposal, useSuggestionAction } from "../api/client.ts";
import { type BulkAction, type BulkRow, type BulkTopic, bulkPlan, repoCount } from "./bulk.ts";
import { SNOOZE_DAYS } from "./SuggestionActions.tsx";

type Props = { rows: BulkRow[]; topic: BulkTopic; onDone: () => void };
type Result = { done: number; failed: { name: string; message: string }[]; skipped: { name: string; why: string }[] };

/** Actions on all selected opportunities of one practice: Draft, Snooze or Won't adopt. One call per repository. */
export function BulkBar({ rows, topic, onDone }: Props) {
  const act = useSuggestionAction();
  const start = useStartProposal();
  const [mode, setMode] = useState<"idle" | "confirm-draft" | "reason">("idle");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);

  const drafts = bulkPlan(rows, "draft", topic);

  async function run(action: BulkAction) {
    const plan = bulkPlan(rows, action, topic);
    const out: Result = {
      done: 0,
      failed: [],
      skipped: plan.skipped.map((x) => ({ name: x.row.repo.name, why: x.why })),
    };
    setBusy(true);
    const until = new Date(Date.now() + SNOOZE_DAYS * 86_400_000).toISOString().slice(0, 10);
    // One at a time: the server checks each repository on its own, and a failure must not stop the others.
    for (const { s, repo } of plan.run) {
      try {
        if (action === "draft") await start.mutateAsync({ repoId: repo.id, body: { topicId: s.topicId } });
        else if (action === "snooze") await act.mutateAsync({ id: s.id, action: "snooze", body: { until } });
        else await act.mutateAsync({ id: s.id, action: "wont-adopt", body: { reason: reason.trim() } });
        out.done++;
      } catch (e) {
        out.failed.push({ name: repo.name, message: e instanceof Error ? e.message : String(e) });
      }
    }
    setBusy(false);
    setMode("idle");
    setReason("");
    setResult(out);
    onDone();
  }

  return (
    <section className="bulk-bar" aria-label="Selected repositories">
      {rows.length > 0 && <strong>{rows.length} selected</strong>}
      {rows.length > 0 && mode === "idle" && (
        <>
          {topic?.draftable && (
            <button
              type="button"
              className="primary"
              disabled={busy || drafts.run.length === 0}
              onClick={() => setMode("confirm-draft")}
            >
              Draft for {repoCount(drafts.run.length)}
            </button>
          )}
          <button type="button" disabled={busy} onClick={() => void run("snooze")}>
            Snooze {SNOOZE_DAYS} days
          </button>
          <button type="button" disabled={busy} onClick={() => setMode("reason")}>
            Won't adopt…
          </button>
        </>
      )}
      {mode === "confirm-draft" && (
        <>
          <span>
            Start {repoCount(drafts.run.length)} Drafts? Each one is an agent run and one pull request per repository.
          </span>
          <button type="button" className="primary" disabled={busy} onClick={() => void run("draft")}>
            {busy ? "Starting…" : "Start the Drafts"}
          </button>
          <button type="button" className="link" disabled={busy} onClick={() => setMode("idle")}>
            Cancel
          </button>
        </>
      )}
      {mode === "reason" && (
        <form
          style={{ display: "inline-flex", gap: "0.25rem" }}
          onSubmit={(e) => {
            e.preventDefault();
            void run("wont-adopt");
          }}
        >
          <label className="sr-only" htmlFor="bulk-why">
            Why won't the team adopt it?
          </label>
          <input
            id="bulk-why"
            value={reason}
            maxLength={500}
            placeholder="Why not? (for all selected)"
            onChange={(e) => setReason(e.target.value)}
          />
          <button type="submit" disabled={busy || !reason.trim()}>
            Save
          </button>
          <button type="button" className="link" disabled={busy} onClick={() => setMode("idle")}>
            Cancel
          </button>
        </form>
      )}
      {rows.length === 0 && !result && <span className="muted small">Select repositories to act on many at once.</span>}
      {result && (
        <span className="small" role="status">
          Done for {repoCount(result.done)}.
          {result.failed.length > 0 && ` Failed: ${result.failed.map((f) => `${f.name} (${f.message})`).join(", ")}.`}
          {result.skipped.length > 0 && ` Left out: ${result.skipped.map((x) => `${x.name} (${x.why})`).join(", ")}.`}
        </span>
      )}
    </section>
  );
}
