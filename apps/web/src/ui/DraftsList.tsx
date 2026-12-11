import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useProposals } from "../api/client.ts";
import { type DraftSort, filterDrafts, PROPOSAL_STATUSES, statusLabel, statusQuery, statusTone } from "./drafts.ts";
import { ErrorNote, Loading } from "./states.tsx";

type Props = { repoId?: string };

/** The current person's drafts by default; all is an explicit opt-in. */
export function DraftsList({ repoId }: Props) {
  const [mine, setMine] = useState(true);
  const [status, setStatus] = useState("all");
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<DraftSort>("updated");
  const proposals = useProposals({ repo: repoId, mine, status: statusQuery(status) });
  const rows = filterDrafts(proposals.data?.items ?? [], search, sort);

  return (
    <section className="card" aria-labelledby={repoId ? "repo-drafts-title" : "drafts-title"}>
      <div className="page-head">
        <h2 id={repoId ? "repo-drafts-title" : "drafts-title"}>Drafts</h2>
        <fieldset className="actions quick">
          <legend className="sr-only">Which drafts to show</legend>
          <button type="button" aria-pressed={mine} onClick={() => setMine(true)}>
            Mine
          </button>
          <button type="button" aria-pressed={!mine} onClick={() => setMine(false)}>
            All
          </button>
        </fieldset>
      </div>
      <div className="filters draft-filters">
        <label>
          Status
          <select value={status} onChange={(event) => setStatus(event.target.value)}>
            <option value="all">All statuses</option>
            <option value="active">Active</option>
            {PROPOSAL_STATUSES.map((value) => (
              <option key={value} value={value}>
                {statusLabel(value)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Search repo or topic
          <input value={search} onChange={(event) => setSearch(event.target.value)} type="search" />
        </label>
        <label>
          Sort
          <select value={sort} onChange={(event) => setSort(event.target.value as DraftSort)}>
            <option value="updated">Recently updated</option>
            <option value="oldest">Least recently updated</option>
            {!repoId && <option value="repo">Repository</option>}
          </select>
        </label>
      </div>
      {proposals.isPending && <Loading what="drafts" />}
      {proposals.isError && <ErrorNote error={proposals.error} />}
      {!proposals.isPending &&
        !proposals.isError &&
        (rows.length === 0 ? (
          <p className="muted">No drafts match these filters.</p>
        ) : (
          <ul className="draft-list">
            {rows.map((proposal) => (
              <li key={proposal.id}>
                <Link to="/proposals/$proposalId" params={{ proposalId: proposal.id }}>
                  {repoId ? proposal.topicTitle : `${proposal.repoName} · ${proposal.topicTitle}`}
                </Link>
                <span className={`proposal-status tone-${statusTone(proposal.status)}`}>
                  {statusLabel(proposal.status)}
                </span>
                <span className="muted small">Updated {proposal.updatedAt.slice(0, 10)}</span>
              </li>
            ))}
          </ul>
        ))}
    </section>
  );
}
