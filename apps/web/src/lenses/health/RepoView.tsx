import type { RepoDetail, RepoListItem } from "@footing/api-contract";
import { getRouteApi, Link } from "@tanstack/react-router";
import { useState } from "react";
import { useMe, usePackInfo, useRepo, useRepos, useSuggestions, useTeams } from "../../api/client.ts";
import { ClaimDraftAction } from "../../ui/ClaimDraftAction.tsx";
import { DraftAction } from "../../ui/DraftAction.tsx";
import { DraftsList } from "../../ui/DraftsList.tsx";
import { fmtAgo, fmtBytes, fmtDate, fmtDateTime, fmtMs, fmtValue } from "../../ui/format.ts";
import { LevelBadge } from "../../ui/Level.tsx";
import { PackHealth } from "../../ui/PackHealth.tsx";
import { PinButton } from "../../ui/PinButton.tsx";
import { goalFor, humanReason, nextStep } from "../../ui/repoStatus.ts";
import { ScrollTable } from "../../ui/ScrollTable.tsx";
import { SuggestionActions } from "../../ui/SuggestionActions.tsx";
import { ErrorNote, Loading } from "../../ui/states.tsx";
import { TrendChart } from "../../ui/TrendChart.tsx";
import { contextTeam, openCount, teamRepos } from "../../ui/understand.ts";

// Repo view (web-ui.md#health-phase-2). Leads with where the repo stands against its goal and the one thing
// to do next; then every check in plain words, split into what counts for the level and what is hygiene;
// operator data (facts, collect jobs) sits under "Technical details".

const route = getRouteApi("/repos/$repoId");

export function RepoView() {
  const { repoId } = route.useParams();
  const search = route.useSearch();
  const repo = useRepo(repoId);
  const repos = useRepos();
  const suggestions = useSuggestions({ state: "open", repo: repoId });
  const teams = useTeams();
  const me = useMe();
  const info = usePackInfo();
  const { topics, levelNames, checks: defs, checkTitles } = info;

  if (repo.isPending) return <Loading what="repository" />;
  if (repo.isError) return <ErrorNote error={repo.error} />;
  const r = repo.data;
  const teamList = teams.data?.items ?? [];
  const goal = goalFor(r, teamList);
  const step = nextStep(r, defs, goal);
  const history = [...r.history].reverse();
  const levelsSeen = new Set(history.map((h) => h.level));
  const mineTeam = r.teams.some((t) => me.data?.teams.some((x) => x.id === t));
  const team = contextTeam(r.teams, search.team);
  const teamName = team ? (teamList.find((x) => x.id === team)?.name ?? team) : null;
  const siblings = team ? teamRepos(repos.data ?? [], team) : [];

  return (
    <section aria-labelledby="repo-title">
      <nav aria-label="Breadcrumb" className="small crumbs">
        <Link to="/health">Organization</Link> ›{" "}
        {team ? (
          <Link to="/teams/$teamId" params={{ teamId: team }}>
            {teamName}
          </Link>
        ) : (
          <Link to="/inventory">All repos</Link>
        )}{" "}
        › <span aria-current="page">{r.name}</span>
      </nav>
      <div className={siblings.length > 0 ? "understand" : undefined}>
        {team && siblings.length > 0 && (
          <TeamRepos teamId={team} teamName={teamName ?? team} items={siblings} current={r.id} />
        )}
        <div className="understand-main">
          <div className="page-head">
            <PinButton repoId={r.id} name={r.name} />
            <h1 id="repo-title">{r.name}</h1>
            <span className="sub">
              {r.namespace} ·{" "}
              {r.platform === "azure-devops" ? "Azure DevOps" : r.platform === "github" ? "GitHub" : r.platform}
            </span>
            <span className="chips">
              {r.teams.map((t) => (
                <Link key={t} className="team-chip" to="/teams/$teamId" params={{ teamId: t }}>
                  {teamList.find((x) => x.id === t)?.name ?? t}
                </Link>
              ))}
            </span>
            {r.archived && <span className="tag">archived</span>}
            <div className="actions">
              <a href={r.url} target="_blank" rel="noreferrer">
                Open on {r.platform === "azure-devops" ? "Azure DevOps" : r.platform === "github" ? "GitHub" : "disk"} ↗
              </a>
            </div>
          </div>

          <div className="grid grid-2">
            <div className="card">
              <h2>Where it stands</h2>
              {!r.assessment ? (
                <p className="muted">Not assessed yet. It will be after the next assess run.</p>
              ) : (
                <>
                  <p style={{ fontSize: "1.15rem", margin: "0 0 0.25rem" }}>
                    <LevelBadge level={r.assessment.level} state={r.assessment.levelState} />
                    {levelNames.get(r.assessment.level) && (
                      <span className="muted"> · {levelNames.get(r.assessment.level)}</span>
                    )}
                    <span className="muted small">
                      {" "}
                      · goal Level {goal}
                      {r.teams.length > 0 ? " (team setting)" : ""}
                    </span>
                  </p>
                  {step.state === "below" && step.check && (
                    <NextStepBox
                      title={step.check.action ?? step.check.title}
                      reason={humanReason(
                        r.checks.find((c) => c.checkId === step.check?.id)?.reason ?? "",
                        checkTitles,
                      )}
                      why={step.check.topic ? topics.get(step.check.topic)?.why : undefined}
                      topic={step.check.topic}
                      effort={step.check.topic ? topics.get(step.check.topic)?.effort : null}
                    />
                  )}
                  {step.state === "at-goal" && (
                    <p className="state state-at-goal" style={{ margin: "0.5rem 0", alignItems: "baseline" }}>
                      <span className="icon" aria-hidden="true">
                        ✓
                      </span>
                      {/* One flex item, so the words wrap as one text and not in narrow columns. */}
                      <span>
                        At its goal.
                        {step.others.length > 0 && (
                          <span className="muted">
                            {" "}
                            Optional: {step.others.map((c) => c.title.toLowerCase()).join("; ")}.
                          </span>
                        )}
                      </span>
                    </p>
                  )}
                  <p className="small muted" style={{ margin: "0.4rem 0 0" }}>
                    {lastChange(history, r.assessment.level, r.assessment.createdAt)} Checked{" "}
                    {fmtDateTime(r.assessment.createdAt)}.{" "}
                    {!mineTeam && r.teams.length === 0 && !r.claim && "No team owns this repo yet."}
                  </p>
                </>
              )}
            </div>
            <div className="card">
              <h2>About</h2>
              <dl className="kv">
                <dt>Owners</dt>
                <dd>
                  {r.codeowners?.defaultOwners.length
                    ? `${r.codeowners.defaultOwners.join(" ")} (CODEOWNERS)`
                    : r.claim
                      ? `Claimed by ${r.claim.owner.name} (${r.claim.owner.kind}) (Footing)`
                      : r.codeowners === null
                        ? "Not collected"
                        : r.codeowners.path === null
                          ? "No CODEOWNERS file"
                          : "CODEOWNERS has no default owner"}
                </dd>
                <dt>Tech</dt>
                <dd>{r.tech.join(", ") || "–"}</dd>
                <dt>Last changed</dt>
                <dd>
                  {fmtAgo(r.lastChangedAt)} <span className="muted">({fmtDate(r.lastChangedAt)})</span>
                </dd>
                <dt>Default branch</dt>
                <dd>{r.defaultBranch ?? "– (empty repo)"}</dd>
                <dt>Visibility</dt>
                <dd>{r.visibility ?? "–"}</dd>
              </dl>
            </div>
            <ClaimDraftAction repoId={r.id} />
          </div>

          <PackHealth
            r={r}
            info={info}
            suggestions={suggestions.data?.items ?? []}
            teamName={(id) => teamList.find((x) => x.id === id)?.name ?? id}
            me={me.data?.userId}
          />

          <div className="card">
            <h2>Open opportunities</h2>
            {suggestions.isPending && <Loading what="opportunities" />}
            {suggestions.isError && <ErrorNote error={suggestions.error} />}
            {!suggestions.isPending && !suggestions.isError && suggestions.data.items.length === 0 && (
              <p className="muted">No open opportunities for this repo.</p>
            )}
            {!suggestions.isPending && !suggestions.isError && suggestions.data.items.length > 0 && (
              <ul className="repo-opportunities">
                {suggestions.data.items.map((suggestion) => {
                  const topic = topics.get(suggestion.topicId);
                  return (
                    <li key={suggestion.id}>
                      <span>
                        <Link to="/improve" search={{ topic: suggestion.topicId }}>
                          {topic?.title ?? suggestion.topicId}
                        </Link>
                      </span>
                      {topic?.draftable ? (
                        topic.id === "codeowners" && !r.codeowners?.defaultOwners.length ? (
                          <span className="muted small">Use the repository ownership action above.</span>
                        ) : (
                          <DraftAction
                            repoId={r.id}
                            topicId={topic.id}
                            topicTitle={topic.title}
                            remedy={topic.remedy}
                          />
                        )
                      ) : (
                        <span className="muted small">Use the practice steps in Improve.</span>
                      )}
                      <SuggestionActions s={suggestion} me={me.data?.userId} />
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          <DraftsList repoId={r.id} />

          {levelsSeen.size > 1 && (
            <div className="card">
              <h2>Level over time</h2>
              <div style={{ maxWidth: 760 }}>
                <TrendChart
                  points={history.map((h) => ({ date: fmtDateTime(h.createdAt), value: h.level, note: h.packVersion }))}
                  label="Level"
                  unit=""
                  max={Math.max(1, ...levelsSeen)}
                />
              </div>
            </div>
          )}

          <TechnicalDetails r={r} />
        </div>
      </div>
    </section>
  );
}

/** The repositories of the team, with the open checks of each (Understand: the list on the left). */
function TeamRepos({
  teamId,
  teamName,
  items,
  current,
}: {
  teamId: string;
  teamName: string;
  items: RepoListItem[];
  current: string;
}) {
  return (
    <aside className="understand-aside" aria-label={`Repositories of ${teamName}`}>
      <h2>
        Repositories of{" "}
        <Link to="/teams/$teamId" params={{ teamId }}>
          {teamName}
        </Link>
      </h2>
      <ul className="team-repos">
        {items.map((x) => {
          const open = openCount(x);
          const here = x.id === current;
          return (
            <li key={x.id}>
              <Link
                to="/repos/$repoId"
                params={{ repoId: x.id }}
                search={{ team: teamId }}
                className={here ? "current" : undefined}
                aria-current={here ? "page" : undefined}
              >
                <span className="truncate">{x.name}</span>
                <span className="small muted">
                  {open === null ? "not assessed" : `${open} open`}
                  {x.archived ? " · archived" : ""}
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
    </aside>
  );
}

function NextStepBox({
  title,
  reason,
  why,
  topic,
  effort,
}: {
  title: string;
  reason: string;
  why: string | undefined;
  topic: string | null;
  effort: string | null | undefined;
}) {
  return (
    <div className="next-step">
      <strong>Next: {title}</strong>
      <span className="small">{reason}</span>
      {why && (
        <p className="small" style={{ margin: "0.3rem 0" }}>
          {why}
        </p>
      )}
      {topic && (
        <p className="small row-actions" style={{ margin: 0 }}>
          <Link to="/improve" search={{ topic }}>
            How to do it
          </Link>
          {effort && <span className="muted"> · about {effort}</span>}
        </p>
      )}
    </div>
  );
}

function TechnicalDetails({ r }: { r: RepoDetail }) {
  const [factFilter, setFactFilter] = useState("");
  const facts = r.facts.filter((f) => !factFilter || f.key.toLowerCase().includes(factFilter.toLowerCase()));
  return (
    <details className="card">
      <summary>
        <h2 style={{ display: "inline" }}>Technical details</h2>{" "}
        <span className="small muted">facts, check evidence, collect jobs</span>
      </summary>
      <dl className="kv" style={{ margin: "0.75rem 0" }}>
        <dt>Key</dt>
        <dd>
          <code>{r.key}</code>
        </dd>
        <dt>Size</dt>
        <dd>{r.sizeKb === null ? "–" : fmtBytes(r.sizeKb * 1024)}</dd>
        <dt>Snapshot</dt>
        <dd>
          {r.snapshot
            ? `${fmtDateTime(r.snapshot.collectedAt)}${r.snapshot.commitSha ? ` at ${r.snapshot.commitSha.slice(0, 10)}` : ""}`
            : "not collected"}
        </dd>
        <dt>First seen</dt>
        <dd>{fmtDate(r.firstSeenAt)}</dd>
        <dt>Assessed with</dt>
        <dd>{r.assessment ? `${r.assessment.packId} ${r.assessment.packVersion}` : "–"}</dd>
      </dl>

      <h3>Check evidence</h3>
      {r.checks.map((c) => (
        <details key={c.checkId}>
          <summary className="small">
            <code>{c.checkId}</code> · {c.status} · {c.reason}
          </summary>
          <pre className="evidence">{JSON.stringify(c.evidence, null, 2)}</pre>
        </details>
      ))}

      <div className="page-head" style={{ margin: "1rem 0 0.5rem" }}>
        <h3 style={{ margin: 0 }}>Facts</h3>
        <span className="sub">{r.facts.length} from the latest snapshot</span>
        <div className="actions filters" style={{ marginBottom: 0 }}>
          <label>
            Filter
            <input type="search" value={factFilter} onChange={(e) => setFactFilter(e.target.value)} placeholder="key" />
          </label>
        </div>
      </div>
      <ScrollTable label="Facts" bare>
        <table>
          <thead>
            <tr>
              <th scope="col">Key</th>
              <th scope="col" className="wrap">
                Value
              </th>
              <th scope="col">Confidence</th>
              <th scope="col">Source</th>
              <th scope="col">Observed</th>
            </tr>
          </thead>
          <tbody>
            {facts.map((f) => (
              <tr key={f.key}>
                <th scope="row">
                  <code>{f.key}</code>
                </th>
                <td className="wrap" style={{ maxWidth: 520, wordBreak: "break-word" }}>
                  {fmtValue(f.value)}
                </td>
                <td>{f.confidence ?? "–"}</td>
                <td className="small muted">{f.source}</td>
                <td className="small">{fmtDateTime(f.observedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollTable>

      <h3 style={{ marginTop: "1rem" }}>Collect jobs</h3>
      {r.jobs.length === 0 ? (
        <p className="muted small">No collect jobs recorded.</p>
      ) : (
        <ScrollTable label="Collect jobs" bare>
          <table>
            <thead>
              <tr>
                <th scope="col">Started</th>
                <th scope="col">Status</th>
                <th scope="col">Mode</th>
                <th scope="col" className="num">
                  API
                </th>
                <th scope="col" className="num">
                  Git
                </th>
                <th scope="col" className="num">
                  Data
                </th>
                <th scope="col" className="num">
                  Time
                </th>
              </tr>
            </thead>
            <tbody>
              {r.jobs.map((j) => (
                <tr key={j.id}>
                  <td>{fmtDateTime(j.startedAt)}</td>
                  <td title={j.error ?? undefined}>
                    {j.status} <span className="muted small">({j.reason})</span>
                  </td>
                  <td>{j.mode}</td>
                  <td className="num">{j.apiCalls}</td>
                  <td className="num">{j.gitRequests}</td>
                  <td className="num">{fmtBytes(j.bytesFetched)}</td>
                  <td className="num">{fmtMs(j.durationMs)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </ScrollTable>
      )}
    </details>
  );
}

/** "Reached Level 1 on …" / "Level 0 since …", from the level history (oldest first). */
function lastChange(history: RepoDetail["history"], level: number, fallback: string): string {
  let since = history[0]?.createdAt ?? fallback;
  let prev: number | null = null;
  for (const h of history) {
    if (prev !== null && h.level !== prev) since = h.createdAt;
    prev = h.level;
  }
  const moved = history.length > 1 && new Set(history.map((h) => h.level)).size > 1;
  return moved
    ? `${level > (history[0]?.level ?? 0) ? "Reached" : "Moved to"} Level ${level} on ${fmtDate(since)}.`
    : `Level ${level} since ${fmtDate(since)}.`;
}
