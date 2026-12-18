import type { RepoListItem, SuggestionDto } from "@footing/api-contract";
import { getRouteApi, Link, useNavigate } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { useMe, usePackInfo, useRepos, useSuggestions, useTeams, useTopic } from "../../api/client.ts";
import { BulkBar } from "../../ui/BulkBar.tsx";
import { repoCount } from "../../ui/bulk.ts";
import { DraftAction } from "../../ui/DraftAction.tsx";
import { fmtAgo } from "../../ui/format.ts";
import { filterImproveRows, type ImproveSort, sortImproveGroups, sortImproveRows } from "../../ui/listFilters.ts";
import { Markdown } from "../../ui/Markdown.tsx";
import { ScrollTable } from "../../ui/ScrollTable.tsx";
import { SuggestionActions } from "../../ui/SuggestionActions.tsx";
import { Empty, ErrorNote, Loading, NoData } from "../../ui/states.tsx";

// Improve lens: server suggestions grouped by topic, Learn content and repo opportunities. Contributors can change
// suggestion state and start a server-tracked Draft when the topic is draftable.

const SET_ASIDE = new Set(["snoozed", "wont_adopt", "declined"]);

const route = getRouteApi("/improve");

export function ImproveLens() {
  const search = route.useSearch();
  const navigate = useNavigate({ from: "/improve" });
  const repos = useRepos();
  const suggestions = useSuggestions();
  const { topics } = usePackInfo();
  const topic = useTopic(search.topic ?? null);
  const me = useMe();
  const teams = useTeams();
  const myTeams = new Set(me.data?.teams.map((t) => t.id) ?? []);
  const pins = new Set(me.data?.pins ?? []);
  const ownClaims = new Set(
    (repos.data ?? [])
      .filter((r) => r.claim?.owner.kind === "person" && r.claim.owner.id === me.data?.userId)
      .map((r) => r.id),
  );
  const hasMine = myTeams.size > 0 || pins.size > 0 || ownClaims.size > 0;
  // Scope: pinned repos, my teams and my person claims; or one team or all repos.
  const scope = search.scope ?? (hasMine ? "mine" : "all");

  // The selected opportunities (suggestion ids) of the open practice; a new practice starts with none.
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [checkedTopic, setCheckedTopic] = useState(search.topic);
  if (checkedTopic !== search.topic) {
    setCheckedTopic(search.topic);
    setChecked(new Set());
  }
  const toggle = (id: string) =>
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const sort: ImproveSort = search.sort === "changed" ? "changed" : "name";
  const { groups, setAside } = useMemo(() => {
    const inScope = new Map(
      (repos.data ?? [])
        .filter(
          (r) =>
            !r.archived &&
            (scope === "all" ||
              (scope === "mine"
                ? pins.has(r.id) || ownClaims.has(r.id) || r.teams.some((t) => myTeams.has(t))
                : r.teams.includes(scope))),
        )
        .map((r) => [r.id, r] as const),
    );
    type Row = { s: SuggestionDto; repo: RepoListItem; topicTitle: string };
    const byTopic = new Map<string, Row[]>();
    const setAsideRows: Row[] = [];
    const title = (id: string) => topics.get(id)?.title ?? id;
    for (const s of suggestions.data?.items ?? []) {
      const repo = inScope.get(s.repoId);
      if (!repo) continue;
      const row = { s, repo, topicTitle: title(s.topicId) };
      if (SET_ASIDE.has(s.state)) setAsideRows.push(row);
      if (s.state === "open") byTopic.set(s.topicId, [...(byTopic.get(s.topicId) ?? []), row]);
    }
    const groups = sortImproveGroups(
      [...byTopic.entries()]
        .map(([id, rows]) => ({
          id,
          title: title(id),
          rows: sortImproveRows(filterImproveRows(rows, search.q), sort),
        }))
        .filter((group) => group.rows.length > 0),
      sort,
    );
    return { groups, setAside: sortImproveRows(filterImproveRows(setAsideRows, search.q), sort) };
  }, [repos.data, suggestions.data, topics, scope, pins, myTeams, ownClaims, search.q, sort]);

  if (repos.isPending || suggestions.isPending) return <Loading what="opportunities" />;
  if (repos.isError) return <ErrorNote error={repos.error} />;
  if (suggestions.isError) return <ErrorNote error={suggestions.error} />;
  if ((repos.data ?? []).length === 0) return <NoData />;

  // The agreed draft lists the practices with the most repos first; the Sort choice orders the repos of each one.
  const byCount = [...groups].sort((a, b) => b.rows.length - a.rows.length || a.title.localeCompare(b.title));
  const selected = groups.find((g) => g.id === search.topic);
  const picked = (selected?.rows ?? []).filter((row) => checked.has(row.s.id));
  const allPicked = !!selected && selected.rows.length > 0 && picked.length === selected.rows.length;

  return (
    <section aria-labelledby="improve-title">
      <div className="page-head">
        <h1 id="improve-title">Improve</h1>
        <span className="sub">Practices your repos could adopt, with what each one involves.</span>
        <div className="actions filters" style={{ marginBottom: 0 }}>
          <label>
            Repos
            <select
              value={scope}
              onChange={(e) => navigate({ search: (p) => ({ ...p, scope: e.target.value }), replace: true })}
            >
              {hasMine && <option value="mine">Yours (pinned and your teams)</option>}
              {(teams.data?.items ?? []).map((t) => (
                <option key={t.id} value={t.id}>
                  Team: {t.name}
                </option>
              ))}
              <option value="all">All repos</option>
            </select>
          </label>
        </div>
      </div>

      <div className="filters">
        <label>
          Search opportunities
          <input
            type="search"
            value={search.q ?? ""}
            onChange={(event) =>
              navigate({ search: (previous) => ({ ...previous, q: event.target.value || undefined }), replace: true })
            }
            placeholder="practice, repo, namespace or tech"
          />
        </label>
        <label>
          Sort
          <select
            value={sort}
            onChange={(event) =>
              navigate({ search: (previous) => ({ ...previous, sort: event.target.value }), replace: true })
            }
          >
            <option value="name">Practice / repository name</option>
            <option value="changed">Recently changed</option>
          </select>
        </label>
      </div>

      {groups.length === 0 ? (
        <Empty>No open opportunities match these filters.</Empty>
      ) : (
        <div className="understand improve-layout">
          <nav className="understand-aside" aria-label="Practices">
            <h2>Practices, most repos first</h2>
            <ul className="team-repos practice-list">
              {byCount.map((g) => {
                const t = topics.get(g.id);
                const here = g.id === search.topic;
                return (
                  <li key={g.id}>
                    <Link
                      to="/improve"
                      search={(p) => ({ ...p, topic: g.id })}
                      className={here ? "current" : undefined}
                      aria-current={here ? "page" : undefined}
                    >
                      <span>{t?.title ?? g.id}</span>
                      <span className="small muted">{repoCount(g.rows.length)} could adopt it</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </nav>
          <div className="understand-main">
            {!search.topic ? (
              <p className="muted">Pick a practice to see what it is, why it helps, and which repos could adopt it.</p>
            ) : (
              <>
                <div className="practice-head">
                  <p className="small muted">Improve{topic.data?.effort ? ` · ${topic.data.effort}` : ""}</p>
                  <h2 className="practice-title">
                    {topic.data?.title ?? topics.get(search.topic)?.title ?? search.topic}
                  </h2>
                  <p className="muted">
                    The repositories below do not follow this practice yet. Draft a fix for one or many, or set them
                    aside with a reason.
                  </p>
                </div>
                <div className="card">
                  <h2>Repos that could adopt it ({selected?.rows.length ?? 0})</h2>
                  <p className="small muted">
                    Start an available Draft here, then review its files and open a draft pull request from its proposal
                    page.
                  </p>
                  {selected && selected.rows.length > 0 && (
                    <BulkBar rows={picked} topic={topics.get(selected.id)} onDone={() => setChecked(new Set())} />
                  )}
                  {selected && selected.rows.length > 0 ? (
                    <ScrollTable label="Repositories for this practice" bare>
                      <table>
                        <thead>
                          <tr>
                            <th scope="col">
                              <input
                                type="checkbox"
                                aria-label="Select all repositories"
                                checked={allPicked}
                                onChange={() =>
                                  setChecked(allPicked ? new Set() : new Set(selected.rows.map((row) => row.s.id)))
                                }
                              />
                            </th>
                            <th scope="col">Repository</th>
                            <th scope="col">Namespace</th>
                            <th scope="col">Owner</th>
                            <th scope="col">Last changed</th>
                            <th scope="col">Taken on by</th>
                            <th scope="col">
                              <span className="sr-only">Actions</span>
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {selected.rows.map(({ s, repo: r }) => {
                            const t = topics.get(s.topicId);
                            return (
                              <tr key={s.id}>
                                <td>
                                  <input
                                    type="checkbox"
                                    aria-label={`Select ${r.name}`}
                                    checked={checked.has(s.id)}
                                    onChange={() => toggle(s.id)}
                                  />
                                </td>
                                <th scope="row" className="cell-name">
                                  <Link
                                    className="truncate"
                                    title={r.name}
                                    to="/repos/$repoId"
                                    params={{ repoId: r.id }}
                                  >
                                    {r.name}
                                  </Link>
                                </th>
                                <td>{r.namespace}</td>
                                <td>{r.codeowners?.defaultOwners.join(" ") || <span className="muted">–</span>}</td>
                                <td>{fmtAgo(r.lastChangedAt)}</td>
                                <td>
                                  {s.assigneeId ? (
                                    s.assigneeId === me.data?.userId ? (
                                      "you"
                                    ) : (
                                      s.assigneeId
                                    )
                                  ) : (
                                    <span className="muted">–</span>
                                  )}
                                </td>
                                <td>
                                  <SuggestionActions s={s} me={me.data?.userId} />
                                  {t?.draftable &&
                                    (t.id === "codeowners" && !r.codeowners?.defaultOwners.length ? (
                                      <Link to="/repos/$repoId" params={{ repoId: r.id }}>
                                        Claim and draft CODEOWNERS
                                      </Link>
                                    ) : (
                                      <DraftAction
                                        repoId={r.id}
                                        topicId={s.topicId}
                                        topicTitle={t.title}
                                        remedy={t.remedy}
                                      />
                                    ))}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </ScrollTable>
                  ) : (
                    <Empty>None in this scope.</Empty>
                  )}
                </div>
                <div className="card">
                  {topic.isPending && <Loading what="topic" />}
                  {topic.isError && <ErrorNote error={topic.error} />}
                  {topic.data && (
                    <>
                      <h2>About this practice</h2>
                      <dl className="kv" style={{ marginBottom: "0.75rem" }}>
                        {topic.data.effort && (
                          <>
                            <dt>Effort</dt>
                            <dd>{topic.data.effort}</dd>
                          </>
                        )}
                        {topic.data.riskAdopt && (
                          <>
                            <dt>Risk of adopting</dt>
                            <dd>{topic.data.riskAdopt}</dd>
                          </>
                        )}
                        {topic.data.riskNotAdopt && (
                          <>
                            <dt>Risk of not adopting</dt>
                            <dd>{topic.data.riskNotAdopt}</dd>
                          </>
                        )}
                        {topic.data.blastRadius && (
                          <>
                            <dt>Affects</dt>
                            <dd>{topic.data.blastRadius}</dd>
                          </>
                        )}
                      </dl>
                      <Markdown text={topic.data.body} />
                      {topic.data.links.length > 0 && (
                        <p className="small">
                          {topic.data.links.map((l) => (
                            <a
                              key={l.url}
                              href={l.url}
                              target="_blank"
                              rel="noreferrer"
                              style={{ marginRight: "1rem" }}
                            >
                              {l.title} ↗
                            </a>
                          ))}
                        </p>
                      )}
                    </>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {setAside.length > 0 && (
        <details className="card" style={{ marginTop: "1rem" }}>
          <summary>Set aside ({setAside.length})</summary>
          <p className="small muted">
            Snoozed, won't adopt and declined opportunities stay here with their reasons until someone reopens them.
          </p>
          <ScrollTable label="Set aside" bare>
            <table>
              <thead>
                <tr>
                  <th scope="col">Practice</th>
                  <th scope="col">Repository</th>
                  <th scope="col">State</th>
                  <th scope="col">Reason</th>
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {setAside.map(({ s, repo }) => (
                  <tr key={s.id}>
                    <td>{topics.get(s.topicId)?.title ?? s.topicId}</td>
                    <th scope="row">
                      <Link to="/repos/$repoId" params={{ repoId: repo.id }}>
                        {repo.name}
                      </Link>
                    </th>
                    <td>{stateLabel(s)}</td>
                    <td>{s.stateReason ?? <span className="muted">–</span>}</td>
                    <td>
                      <SuggestionActions s={s} me={me.data?.userId} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollTable>
        </details>
      )}
    </section>
  );
}

function stateLabel(s: SuggestionDto): string {
  if (s.state === "snoozed") return `Snoozed until ${s.snoozedUntil?.slice(0, 10) ?? "?"}`;
  if (s.state === "wont_adopt") return "Won't adopt";
  if (s.state === "declined") return "Declined (PR closed)";
  return s.state;
}
