import type { RepoListItem } from "@footing/api-contract";
import { getRouteApi, Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { useMe, usePackInfo, useRepos, useTeams } from "../../api/client.ts";
import { DraftsList } from "../../ui/DraftsList.tsx";
import { pct } from "../../ui/format.ts";
import { filterHomeRepos, type HomeRepoSort, sortHomeRepos } from "../../ui/listFilters.ts";
import { PinButton } from "../../ui/PinButton.tsx";
import { RepoList } from "../../ui/RepoList.tsx";
import { goalFor, nextStep } from "../../ui/repoStatus.ts";
import { ScrollTable } from "../../ui/ScrollTable.tsx";
import { Empty, ErrorNote, Loading, NoData } from "../../ui/states.tsx";

// Home: the engineer's view. Your repos (pinned and your teams'), each against its goal with the next step;
// your team's progress toward the level it chose, with the company share at that level as context (not a
// ranking, ADR-0015); and what Footing measures. People with no team and no pins get a way to start.

const route = getRouteApi("/home");

export function HomeLens() {
  const search = route.useSearch();
  const navigate = useNavigate({ from: "/home" });
  const me = useMe();
  const repos = useRepos();
  const teams = useTeams();
  const { checks, liveLevels, levelNames } = usePackInfo();

  const all = repos.data ?? [];
  const myTeams = me.data?.teams ?? [];
  const pins = new Set(me.data?.pins ?? []);
  const teamIds = new Set(myTeams.map((t) => t.id));
  const mine = all.filter(
    (r) => pins.has(r.id) || (!r.archived && !search.pinned && r.teams.some((t) => teamIds.has(t))),
  );
  const visibleRepos = filterHomeRepos(mine, search.q);
  const sort: HomeRepoSort = search.sort === "name" || search.sort === "changed" ? search.sort : "priority";

  if (me.isPending || repos.isPending) return <Loading what="your repos" />;
  if (me.isError) return <ErrorNote error={me.error} />;
  if (repos.isError) return <ErrorNote error={repos.error} />;
  if (all.length === 0) return <NoData />;

  const active = all.filter((r) => !r.archived);
  const firstName = me.data.displayName.split(/[\s·]/)[0] || me.data.displayName;
  const hasAnything = myTeams.length > 0 || pins.size > 0;
  const allTeams = teams.data?.items ?? [];
  // An admin who isn't on a team looks after all of them: the teams overview takes the place of "get started".
  const overseer = me.data.isAdmin && myTeams.length === 0;

  return (
    <section aria-labelledby="home-title">
      <div className="page-head">
        <h1 id="home-title">Hi {firstName}</h1>
        <span className="sub">
          {myTeams.length > 0
            ? `${myTeams.map((t) => t.name).join(", ")} · ${myTeams.length === 1 ? "your team works" : "your teams work"} toward Level ${Math.max(...myTeams.map((t) => t.targetLevel))}`
            : overseer
              ? `You look after all ${allTeams.length} teams`
              : "You're not in a team yet"}
        </span>
      </div>

      {overseer && <TeamsOverview teams={allTeams} all={active} />}

      {myTeams.map((t) => (
        <TeamProgress key={t.id} team={t} all={active} checks={checks} />
      ))}

      <DraftsList />

      {hasAnything ? (
        <div className="card">
          <div className="page-head" style={{ marginBottom: "0.25rem" }}>
            <h2 style={{ margin: 0 }}>Your repos</h2>
            <span className="sub">
              {visibleRepos.length} of {mine.length} · {pins.size} pinned
            </span>
            <div className="actions quick" style={{ marginBottom: 0 }}>
              <button
                type="button"
                aria-pressed={!search.pinned}
                onClick={() => navigate({ search: (previous) => ({ ...previous, pinned: undefined }), replace: true })}
                disabled={myTeams.length === 0}
              >
                Pinned and team
              </button>
              <button
                type="button"
                aria-pressed={Boolean(search.pinned)}
                onClick={() => navigate({ search: (previous) => ({ ...previous, pinned: "1" }), replace: true })}
              >
                Pinned only
              </button>
            </div>
          </div>
          <div className="filters">
            <label>
              Search repos
              <input
                type="search"
                value={search.q ?? ""}
                onChange={(event) =>
                  navigate({
                    search: (previous) => ({ ...previous, q: event.target.value || undefined }),
                    replace: true,
                  })
                }
                placeholder="name, key or technology"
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
                <option value="priority">Opportunities first</option>
                <option value="name">Repository name</option>
                <option value="changed">Recently changed</option>
              </select>
            </label>
          </div>
          {visibleRepos.length > 0 ? (
            <RepoList items={visibleRepos} checks={checks} teams={allTeams.length ? allTeams : myTeams} sort={sort} />
          ) : (
            <Empty>
              {mine.length > 0 || search.q
                ? "No repos match these filters."
                : "Nothing pinned yet: use ☆ on any repo to keep it here."}
            </Empty>
          )}
        </div>
      ) : overseer ? null : (
        <GetStarted all={active} />
      )}

      <div className="grid grid-2">
        <div className="card">
          <h2>What Footing checks</h2>
          {liveLevels.map((l) => (
            <p key={l} className="small" style={{ margin: "0 0 0.4rem" }}>
              <strong>
                Level {l} · {levelNames.get(l)}:
              </strong>{" "}
              {checks
                .filter((c) => c.required && c.level === l)
                .map((c) => c.title)
                .join(", ")}
              .
            </p>
          ))}
          <p className="small" style={{ margin: "0 0 0.4rem" }}>
            <strong>Repo health:</strong>{" "}
            {checks
              .filter((c) => c.level === null)
              .map((c) => c.title.toLowerCase())
              .join(", ")}
            . These are suggestions; they don't change the level.
          </p>
          <p className="small muted">
            Every repo is checked the same way, so numbers mean the same thing for every team.{" "}
            <Link to="/guide">How scoring works</Link>
          </p>
        </div>
        <div className="card">
          <h2>Across {me.data.isAdmin ? "the organization" : "all teams"}</h2>
          <p style={{ margin: "0 0 0.3rem" }}>
            <strong>{pct(active.filter((r) => (r.assessment?.level ?? 0) >= 1).length, active.length)}%</strong> of{" "}
            {active.length} active repos are at Level 1 or above.
          </p>
          <div className="progress" aria-hidden="true">
            <div
              style={{ width: `${pct(active.filter((r) => (r.assessment?.level ?? 0) >= 1).length, active.length)}%` }}
            />
          </div>
          <p className="small muted">
            Shown as context for your own progress. Footing doesn't rank teams.{" "}
            <Link to="/health">Organization view</Link>
          </p>
        </div>
      </div>
    </section>
  );
}

function TeamProgress({
  team,
  all,
  checks,
}: {
  team: { id: string; name: string; targetLevel: number };
  all: RepoListItem[];
  checks: ReturnType<typeof usePackInfo>["checks"];
}) {
  const repos = all.filter((r) => r.teams.includes(team.id));
  const atGoal = repos.filter((r) => (r.assessment?.level ?? 0) >= team.targetLevel).length;
  const companyAtGoal = all.filter((r) => (r.assessment?.level ?? 0) >= team.targetLevel).length;
  // The step that would move the most of this team's repos: a concrete thing to plan.
  const counts = new Map<string, { title: string; topic: string | null; n: number }>();
  for (const r of repos) {
    const s = nextStep(r, checks, goalFor(r, [team]));
    if (s.state === "below" && s.check) {
      const c = counts.get(s.check.id) ?? { title: s.check.action ?? s.check.title, topic: s.check.topic, n: 0 };
      c.n++;
      counts.set(s.check.id, c);
    }
  }
  const common = [...counts.values()].sort((a, b) => b.n - a.n)[0];
  return (
    <div className="card">
      <div className="page-head" style={{ marginBottom: "0.25rem" }}>
        <h2 style={{ margin: 0 }}>
          <Link to="/teams/$teamId" params={{ teamId: team.id }}>
            {team.name}
          </Link>
        </h2>
        <span className="sub">goal: Level {team.targetLevel}</span>
      </div>
      <p style={{ margin: "0.25rem 0 0" }}>
        <strong>
          {atGoal} of {repos.length}
        </strong>{" "}
        repos are at Level {team.targetLevel}.
      </p>
      <div className="progress" aria-hidden="true">
        <div style={{ width: `${pct(atGoal, repos.length)}%` }} />
      </div>
      {common && (
        <div className="next-step">
          <strong>
            {common.n === repos.length - atGoal
              ? `The ${common.n === 1 ? "one repo" : `${common.n} repos`} below goal need the same step: ${common.title}`
              : `Most common next step: ${common.title} (${common.n} of ${repos.length - atGoal} below goal)`}
          </strong>
          {common.topic && (
            <Link to="/improve" search={{ topic: common.topic, scope: team.id }}>
              What it is and how to add it
            </Link>
          )}
        </div>
      )}
      <p className="context">
        For context: {pct(companyAtGoal, all.length)}% of all active repos are at Level {team.targetLevel}.
      </p>
    </div>
  );
}

function GetStarted({ all }: { all: RepoListItem[] }) {
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<"name" | "changed">("name");
  const hits = q.trim().length >= 2 ? sortHomeRepos(filterHomeRepos(all, q), sort).slice(0, 8) : [];
  return (
    <div className="card">
      <h2>Start with the repos you work on</h2>
      <p className="small">
        Footing shows your team's repos here once your team is set up. Until then, pin the repos you care about: they'll
        stay on this page with what to do next.
      </p>
      <div className="filters">
        <label>
          Find a repo
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="name, key or technology" />
        </label>
        <label>
          Sort
          <select value={sort} onChange={(event) => setSort(event.target.value as "name" | "changed")}>
            <option value="name">Repository name</option>
            <option value="changed">Recently changed</option>
          </select>
        </label>
        <span className="small muted">
          or <Link to="/inventory">browse every repo</Link> and use ☆
        </span>
      </div>
      {hits.length > 0 && (
        <ul className="repo-list">
          {hits.map((r) => (
            <li key={r.id} style={{ display: "flex", gap: "0.5rem", alignItems: "center", padding: "0.3rem 0" }}>
              <PinButton repoId={r.id} name={r.name} />
              <Link to="/repos/$repoId" params={{ repoId: r.id }}>
                {r.name}
              </Link>
              <span className="small muted">{r.namespace}</span>
            </li>
          ))}
        </ul>
      )}
      {q.trim().length >= 2 && hits.length === 0 && <Empty>No repos match this search.</Empty>}
    </div>
  );
}

function TeamsOverview({
  teams,
  all,
}: {
  teams: Array<{ id: string; name: string; targetLevel: number }>;
  all: RepoListItem[];
}) {
  const unowned = all.filter((r) => r.teams.length === 0 && !r.claim).length;
  // Alphabetical on purpose: this is a directory of teams, not a ranking (ADR-0015).
  const rows = [...teams].sort((a, b) => a.name.localeCompare(b.name));
  return (
    <div className="card">
      <h2>Teams</h2>
      <ScrollTable label="Teams" bare>
        <table className="plain">
          <thead>
            <tr>
              <th scope="col">Team</th>
              <th scope="col">Goal</th>
              <th scope="col">At goal</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((t) => {
              const repos = all.filter((r) => r.teams.includes(t.id));
              const at = repos.filter((r) => (r.assessment?.level ?? 0) >= t.targetLevel).length;
              return (
                <tr key={t.id}>
                  <td>
                    <Link to="/teams/$teamId" params={{ teamId: t.id }}>
                      {t.name}
                    </Link>
                  </td>
                  <td>Level {t.targetLevel}</td>
                  <td>
                    {at} of {repos.length}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </ScrollTable>
      {unowned > 0 && (
        <p className="small muted">
          <Link to="/inventory" search={{ team: "none" }}>
            {unowned} active repo{unowned === 1 ? " has" : "s have"} no team
          </Link>
          : add a CODEOWNERS default owner or a team pattern so someone sees them.
        </p>
      )}
    </div>
  );
}
