import { Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { useClaimAction, useClaimAndDraft, useOwnership, useProposals } from "../api/client.ts";
import { ACTIVE_STATUSES, activeFor } from "./drafts.ts";

/** Claim an unowned repo and start its CODEOWNERS Draft, or manage an existing manual claim. */
export function ClaimDraftAction({ repoId }: { repoId: string }) {
  const ownership = useOwnership(repoId);
  const proposals = useProposals({ repo: repoId, topic: "codeowners", status: ACTIVE_STATUSES.join(",") });
  const active = activeFor(proposals.data?.items ?? [], repoId, "codeowners");
  const claimAction = useClaimAction();
  const claimDraft = useClaimAndDraft();
  const navigate = useNavigate();
  const [teamId, setTeamId] = useState("");
  const [editedHandle, setEditedHandle] = useState<string | null>(null);
  const [targetKind, setTargetKind] = useState<"person" | "team">("person");
  const [targetId, setTargetId] = useState("");
  const [targetName, setTargetName] = useState("");

  if (ownership.isPending) return <p className="muted small">Checking repository ownership…</p>;
  if (ownership.isError)
    return (
      <p className="muted small" role="alert">
        Couldn't check repository ownership: {ownership.error.message}
      </p>
    );
  const state = ownership.data;
  if (proposals.isPending) return <p className="muted small">Checking for a CODEOWNERS Draft…</p>;
  if (proposals.isError)
    return (
      <p className="muted small" role="alert">
        Couldn't check for a CODEOWNERS Draft: {proposals.error.message}
      </p>
    );
  const declared = state.declaredOwners.length > 0;
  if (declared && !state.claim && state.history.length === 0) return null;

  const claimedTeam =
    state.claim?.owner.kind === "team" ? state.teams.find((team) => team.id === state.claim?.owner.id) : undefined;
  const selectedTeam = state.teams.find((team) => team.id === teamId) ?? claimedTeam;
  const handle = editedHandle ?? selectedTeam?.handle ?? state.handle ?? "";
  const running = claimDraft.isPending || claimAction.isPending;
  const reassignTeams = state.adminTeams;

  return (
    <section className="card" aria-labelledby={`claim-title-${repoId}`}>
      <h2 id={`claim-title-${repoId}`}>Repository ownership</h2>
      {declared ? (
        <p>
          CODEOWNERS is the declared owner: {state.declaredOwners.join(" ")}.
          {state.claim && ` Footing's claim for ${state.claim.owner.name} remains in the ownership history.`}
        </p>
      ) : state.claim ? (
        <p>
          Claimed by <strong>{state.claim.owner.name}</strong> ({state.claim.owner.kind}) on{" "}
          {new Date(state.claim.claimedAt).toLocaleDateString()}.
        </p>
      ) : (
        <p className="muted">
          No CODEOWNERS default owner yet. Claim this repo while the CODEOWNERS change waits for review.
        </p>
      )}
      {!state.claim && !state.collected && (
        <p className="small muted">Claiming is available after CODEOWNERS facts are collected.</p>
      )}
      {state.claimAndDraft.reason && !state.claimAndDraft.available && (
        <p className="small muted" title={state.claimAndDraft.detail ?? undefined}>
          {state.claimAndDraft.detail ?? "Claim and draft is not available."}
        </p>
      )}
      {active && (
        <p>
          <Link className="button-link" to="/proposals/$proposalId" params={{ proposalId: active.id }}>
            View CODEOWNERS Draft
          </Link>
        </p>
      )}

      {!active && (state.claimAndDraft.available || state.actions.includes("claim")) && (
        <form
          className="draft-action"
          onSubmit={(event) => {
            event.preventDefault();
            claimDraft.mutate(
              { repoId, body: { ...(teamId ? { team: teamId } : {}), handle } },
              {
                onSuccess: (result) =>
                  void navigate({ to: "/proposals/$proposalId", params: { proposalId: result.proposal.id } }),
              },
            );
          }}
        >
          {!state.claim && state.teams.length > 0 && (
            <label>
              Claim for
              <select value={teamId} onChange={(event) => setTeamId(event.target.value)}>
                <option value="">Me</option>
                {state.teams.map((team) => (
                  <option key={team.id} value={team.id}>
                    {team.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label>
            CODEOWNERS handle or team
            <input
              value={handle}
              onChange={(event) => setEditedHandle(event.target.value)}
              maxLength={200}
              required
              placeholder={state.platform === "azure-devops" ? "@org/team or email address" : "@user or @org/team"}
            />
          </label>
          <p className="small muted">
            Draft notes: <code>* {handle || "<handle>"}</code>
          </p>
          <div className="row-actions">
            {state.claimAndDraft.available && (
              <button type="submit" className="primary" disabled={running || !handle.trim()}>
                {claimDraft.isPending
                  ? "Starting…"
                  : state.claimAndDraft.mode === "draft"
                    ? "Draft CODEOWNERS"
                    : "Claim and draft CODEOWNERS"}
              </button>
            )}
            {!state.claim && state.actions.includes("claim") && (
              <button
                type="button"
                disabled={running}
                onClick={() => claimAction.mutate({ repoId, action: "claim", body: teamId ? { team: teamId } : {} })}
              >
                {claimAction.isPending ? "Claiming…" : "Claim repo"}
              </button>
            )}
          </div>
          {claimDraft.isError && (
            <p className="small" role="alert">
              {claimDraft.error.message}
            </p>
          )}
          {claimAction.isError && (
            <p className="small" role="alert">
              {claimAction.error.message}
            </p>
          )}
        </form>
      )}

      {state.actions.includes("release") && (
        <button type="button" disabled={running} onClick={() => claimAction.mutate({ repoId, action: "release" })}>
          {claimAction.isPending ? "Releasing…" : "Release claim"}
        </button>
      )}

      {state.actions.includes("reassign") && (
        <form
          className="draft-action"
          onSubmit={(event) => {
            event.preventDefault();
            const to =
              targetKind === "team"
                ? { kind: "team" as const, id: targetId }
                : { kind: "person" as const, id: targetId, ...(targetName.trim() ? { name: targetName.trim() } : {}) };
            claimAction.mutate({ repoId, action: "reassign", body: { to } });
          }}
        >
          <label>
            Reassign to
            <select value={targetKind} onChange={(event) => setTargetKind(event.target.value as "person" | "team")}>
              <option value="person">Person</option>
              <option value="team">Team</option>
            </select>
          </label>
          {targetKind === "team" ? (
            <label>
              Team
              <select value={targetId} onChange={(event) => setTargetId(event.target.value)} required>
                <option value="">Choose a team</option>
                {reassignTeams.map((team) => (
                  <option key={team.id} value={team.id}>
                    {team.name}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <>
              <label>
                Person user id
                <input
                  value={targetId}
                  onChange={(event) => setTargetId(event.target.value)}
                  required
                  maxLength={200}
                />
              </label>
              <label>
                Display name
                <input value={targetName} onChange={(event) => setTargetName(event.target.value)} maxLength={200} />
              </label>
            </>
          )}
          <button type="submit" disabled={running || !targetId.trim()}>
            {claimAction.isPending ? "Reassigning…" : "Reassign claim"}
          </button>
          {claimAction.isError && (
            <p className="small" role="alert">
              {claimAction.error.message}
            </p>
          )}
        </form>
      )}

      {(state.history.length > 1 || (state.history.length > 0 && (!state.claim || declared))) && (
        <details>
          <summary>Claim history ({state.history.length})</summary>
          <ul>
            {state.history.map((claim) => (
              <li key={claim.id}>
                {claim.owner.name} · claimed by {claim.claimedByName} on{" "}
                {new Date(claim.claimedAt).toLocaleDateString()}
                {claim.endedAt
                  ? ` · ${claim.endReason} ${new Date(claim.endedAt).toLocaleDateString()}`
                  : declared
                    ? " · CODEOWNERS takes precedence"
                    : " · active"}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
