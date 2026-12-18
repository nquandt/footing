import type { CheckDetailDto, RepoDetail, SuggestionDto } from "@footing/api-contract";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import type { usePackInfo } from "../api/client.ts";
import { DraftAction } from "./DraftAction.tsx";
import { LevelBadge } from "./Level.tsx";
import { type CheckFilter, evidenceText, filterChecks, isOpen, packCounts, packViews } from "./packHealth.ts";
import { humanReason } from "./repoStatus.ts";
import { StatusChip } from "./StatusChip.tsx";
import { SuggestionActions } from "./SuggestionActions.tsx";

type Info = ReturnType<typeof usePackInfo>;
type Props = {
  r: RepoDetail;
  info: Info;
  /** The repository's open suggestions (opportunities), to put Snooze and Won't adopt on each open check. */
  suggestions: SuggestionDto[];
  teamName: (id: string) => string;
  me: string | undefined;
};

const FILTERS: { id: CheckFilter; label: string }[] = [
  { id: "open", label: "Open" },
  { id: "pass", label: "Pass" },
  { id: "all", label: "All" },
];

/** Understand: the health of the repository per rule pack, and the checks of the chosen pack with their evidence. */
export function PackHealth({ r, info, suggestions, teamName, me }: Props) {
  const views = packViews(r);
  const [key, setKey] = useState(views[0]?.key ?? "main");
  const [filter, setFilter] = useState<CheckFilter>("open");
  const view = views.find((v) => v.key === key) ?? views[0];
  if (!view) return null;
  const packTitle = (id: string) => info.packs.find((p) => p.id === id)?.title ?? id;
  const maxLevel = (id: string) => Math.max(0, ...(info.packs.find((p) => p.id === id)?.levels.map((l) => l.id) ?? []));
  const counts = packCounts(view.checks);
  const rows = filterChecks(view.checks, filter);

  return (
    <div className="card">
      <h2>Health per rule pack</h2>
      <div className="pack-cards">
        {views.map((v) => {
          const c = packCounts(v.checks);
          return (
            <button
              key={v.key}
              type="button"
              className="pack-card"
              aria-pressed={v.key === view.key}
              onClick={() => setKey(v.key)}
            >
              <span className="pack-card-head">
                <strong>{packTitle(v.packId)}</strong>
                <span className="small muted">
                  Level {v.level} of {maxLevel(v.packId) || "?"}
                </span>
              </span>
              <LevelBadge level={v.level} state={v.levelState} />
              <span className="small muted">
                {c.pass} pass · {c.open} open
                {v.teamIds.length > 0 && ` · team ${v.teamIds.map(teamName).join(", ")}`}
              </span>
            </button>
          );
        })}
      </div>

      <div className="check-head">
        <h3>Checks: {packTitle(view.packId)}</h3>
        <fieldset className="segmented">
          <legend className="sr-only">Show</legend>
          {FILTERS.map((f) => (
            <button key={f.id} type="button" aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
              {f.label} ({f.id === "open" ? counts.open : f.id === "pass" ? counts.pass : view.checks.length})
            </button>
          ))}
        </fieldset>
      </div>
      {rows.length === 0 ? (
        <p className="muted">{filter === "open" ? "Nothing open in this pack." : "No checks to show."}</p>
      ) : (
        <ul className="check-list">
          {rows.map((c, i) => (
            <CheckItem
              key={c.checkId}
              c={c}
              r={r}
              info={info}
              suggestion={c.topic ? suggestions.find((s) => s.topicId === c.topic) : undefined}
              me={me}
              open={i === 0 && isOpen(c)}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function CheckItem({
  c,
  r,
  info,
  suggestion,
  me,
  open,
}: {
  c: CheckDetailDto;
  r: RepoDetail;
  info: Info;
  suggestion: SuggestionDto | undefined;
  me: string | undefined;
  open: boolean;
}) {
  const topic = c.topic ? info.topics.get(c.topic) : undefined;
  const evidence = evidenceText(c.evidence);
  const needsOwner = topic?.id === "codeowners" && !r.codeowners?.defaultOwners.length;
  return (
    <li>
      <details open={open || undefined}>
        <summary>
          <StatusChip status={c.status} />
          <span className="check-title">{c.title}</span>
          <span className="small muted">
            {c.level !== null ? `Level ${c.level}` : "Does not change the level"} · {c.category}
          </span>
        </summary>
        <div className="check-body">
          <div>
            <h4>Evidence</h4>
            <p>{humanReason(c.reason, info.checkTitles)}</p>
            {evidence && (
              <details className="small">
                <summary>Show the raw evidence</summary>
                <pre className="evidence">{evidence}</pre>
              </details>
            )}
          </div>
          <div>
            <h4>Why it matters</h4>
            <p>{topic?.why || <span className="muted">The rule pack gives no reason for this check.</span>}</p>
            {topic && (
              <Link to="/improve" search={{ topic: topic.id }}>
                How to do it
              </Link>
            )}
          </div>
        </div>
        {isOpen(c) && topic && (
          <div className="check-actions">
            {topic.draftable &&
              (needsOwner ? (
                <span className="muted small">Claim an owner above first, then draft CODEOWNERS.</span>
              ) : (
                <DraftAction repoId={r.id} topicId={topic.id} topicTitle={topic.title} remedy={topic.remedy} />
              ))}
            {suggestion && <SuggestionActions s={suggestion} me={me} />}
          </div>
        )}
      </details>
    </li>
  );
}
