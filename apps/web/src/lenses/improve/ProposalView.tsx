import { getRouteApi, Link } from "@tanstack/react-router";
import { patchUrl, useMe, useProposal, useProposalAction } from "../../api/client.ts";
import {
  diffLines,
  NO_CHANGE_REASON,
  PROPOSAL_STATUS,
  proposalOwnerLine,
  statusLabel,
  statusTone,
  VERIFY_OUTCOME,
  VERIFY_RESULT,
} from "../../ui/drafts.ts";
import { fmtDateTime } from "../../ui/format.ts";
import { Markdown } from "../../ui/Markdown.tsx";
import { ErrorNote, Loading } from "../../ui/states.tsx";
import { QuestionCard } from "./QuestionCard.tsx";

const route = getRouteApi("/proposals/$proposalId");

export function ProposalView() {
  const { proposalId } = route.useParams();
  const proposal = useProposal(proposalId);
  const me = useMe();
  const action = useProposalAction();

  if (proposal.isPending) return <Loading what="draft" />;
  if (proposal.isError) return <ErrorNote error={proposal.error} />;

  const p = proposal.data;
  const owner = proposalOwnerLine(p, me.data?.userId);
  const status = PROPOSAL_STATUS[p.status];

  return (
    <section aria-labelledby="proposal-title">
      <p className="small">
        <Link to="/home">← Home</Link> · <Link to="/improve">Improve</Link>
      </p>
      <div className="page-head">
        <h1 id="proposal-title">{p.title ?? p.topicTitle}</h1>
        <span className={`proposal-status tone-${statusTone(p.status)}`}>{statusLabel(p.status)}</span>
        <span className="sub">
          {p.repoName} · {p.topicTitle}
        </span>
      </div>
      <p className="small muted">
        {owner}
        {p.sessionUrl && (
          <>
            {" · "}
            <a href={p.sessionUrl} target="_blank" rel="noreferrer">
              Watch the agent in Sand
            </a>
          </>
        )}
      </p>
      <p className="proposal-progress" aria-live={statusTone(p.status) === "busy" ? "polite" : undefined}>
        {p.waiting ? "The agent asked a question and waits for the answer." : status.next}
      </p>

      {p.waiting && <QuestionCard proposal={p} canAnswer={me.data?.userId === p.requestedBy} />}

      {p.verification && (
        <section className="card" aria-labelledby="verify-title">
          <h2 id="verify-title">
            Checks with this change{" "}
            <span className={`proposal-status tone-${VERIFY_RESULT[p.verification.result].tone}`}>
              {VERIFY_RESULT[p.verification.result].label}
            </span>
          </h2>
          <p className="muted">{VERIFY_RESULT[p.verification.result].next}</p>
          {p.verification.checks.length > 0 && (
            <ul>
              {p.verification.checks.map((c) => (
                <li key={c.checkId}>
                  <span className={`tag tone-${VERIFY_OUTCOME[c.outcome].tone}`}>
                    {VERIFY_OUTCOME[c.outcome].label}
                  </span>{" "}
                  {c.title}
                  {!c.ofTopic && <span className="muted"> (another practice)</span>}
                  <span className="muted">
                    {" "}
                    · {c.before} → {c.after}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {p.verification.problems.length > 0 && <p className="muted small">{p.verification.problems.join("; ")}</p>}
          <p className="muted small">
            A passing check is not approval. Only “Open draft pull request” publishes the change.
          </p>
        </section>
      )}

      <div className="row-actions proposal-actions">
        {p.actions.includes("apply") && (
          <button
            type="button"
            className="primary"
            disabled={action.isPending}
            onClick={() => {
              if (window.confirm(`Open a draft pull request on branch ${p.branch}?\n\n${owner}`))
                action.mutate({ id: p.id, action: "apply" });
            }}
          >
            Open draft pull request
          </button>
        )}
        {p.actions.includes("discard") && (
          <button
            type="button"
            disabled={action.isPending}
            onClick={() => {
              if (window.confirm(`Discard the draft for ${p.repoName} · ${p.topicTitle}?`))
                action.mutate({ id: p.id, action: "discard" });
            }}
          >
            Discard
          </button>
        )}
        {p.files.length > 0 && (
          <a className="button-link" href={patchUrl(p.id)} download>
            Download patch
          </a>
        )}
      </div>
      {action.isError && (
        <p className="notice" role="alert">
          {action.error.message}
        </p>
      )}

      <div className="card">
        <h2>{p.status === "no_change" ? "Why no change" : "Why this change"}</h2>
        {p.noChange && <p className="muted">{NO_CHANGE_REASON[p.noChange]}</p>}
        {p.explanation ? <Markdown text={p.explanation} /> : <p className="muted">No explanation was returned.</p>}
      </div>

      {p.status !== "no_change" && (
        <div className="card">
          <h2>Files ({p.files.length})</h2>
          {p.files.length === 0 ? (
            <p className="muted">No files were included.</p>
          ) : (
            p.files.map((file) => (
              <details className="proposal-file" key={file.path}>
                <summary>
                  <code>{file.path}</code>
                  {file.created && <span className="tag">new</span>}
                  <span className="proposal-counts">
                    <span className="added">+{file.added}</span> / <span className="removed">−{file.removed}</span>
                  </span>
                  <span className="proposal-file-reason">{file.reason}</span>
                </summary>
                <pre className="diff">
                  <code>
                    {diffLines(file.diff).map((line, index) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: Diff lines are an immutable ordered snapshot.
                      <span className={line.kind} key={index}>
                        {line.text || " "}
                      </span>
                    ))}
                  </code>
                </pre>
              </details>
            ))
          )}
        </div>
      )}

      {p.leftOut.length > 0 && (
        <div className="card">
          <h2>Files left out</h2>
          <ul>
            {p.leftOut.map((file) => (
              <li key={file.path}>
                <code>{file.path}</code> — {file.reason}
              </li>
            ))}
          </ul>
        </div>
      )}
      {p.problems.length > 0 && (
        <div className="card">
          <h2>Validation problems</h2>
          <ul>
            {p.problems.map((problem, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: Validation results are an immutable ordered snapshot.
              <li key={index}>{problem}</li>
            ))}
          </ul>
        </div>
      )}
      {p.stillToDo.length > 0 && (
        <div className="card">
          <h2>Still to do</h2>
          <ul className="checklist">
            {p.stillToDo.map((item, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: The checklist is a fixed ordered proposal snapshot.
              <li key={index}>
                <input type="checkbox" disabled aria-label={`Not done: ${item}`} /> {item}
              </li>
            ))}
          </ul>
        </div>
      )}
      {p.error && (
        <div className="notice" role="alert">
          <strong>{p.error.code}</strong>: {p.error.message}
          {p.status === "mismatch" && <p>Close the pull request without merging it.</p>}
        </div>
      )}
      <div className="card">
        <h2>Pull request and branch</h2>
        {p.pr ? (
          <p>
            <a href={p.pr.url} target="_blank" rel="noreferrer">
              Open pull request #{p.pr.number} ↗
            </a>
          </p>
        ) : (
          <p className="muted">No pull request has been opened.</p>
        )}
        <p>
          Branch: <code>{p.branch}</code>
        </p>
        {p.pr && <p className="small muted">Pull request state: {p.pr.state}</p>}
      </div>
      <p className="small muted">Expires {fmtDateTime(p.expiresAt)}</p>
    </section>
  );
}
