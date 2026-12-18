import { getRouteApi, Link } from "@tanstack/react-router";
import { usePackInfo, useRepos, useRollup, useTeams, useTopic } from "../../api/client.ts";
import { pct } from "../../ui/format.ts";
import { RepoList } from "../../ui/RepoList.tsx";
import { ErrorNote, Loading } from "../../ui/states.tsx";
import { TrendChart } from "../../ui/TrendChart.tsx";

// Team view (web-ui.md#health-phase-2): the team's repos against the level the team chose, how that has
// moved, and which practices would help most. The company share is context, not a rank (ADR-0015).

const route = getRouteApi("/teams/$teamId");

export function TeamView() {
  const { teamId } = route.useParams();
  const teams = useTeams();
  const repos = useRepos();
  const rollup = useRollup({ team: teamId });
  const { checks, topics } = usePackInfo();

  if (teams.isPending || repos.isPending || rollup.isPending) return <Loading what="team" />;
  if (teams.isError) return <ErrorNote error={teams.error} />;
  if (repos.isError) return <ErrorNote error={repos.error} />;
  const team = teams.data.items.find((t) => t.id === teamId);
  if (!team) return <ErrorNote error={`No team "${teamId}".`} />;
  if (rollup.isError) return <ErrorNote error={rollup.error} />;

  const active = (repos.data ?? []).filter((r) => !r.archived);
  const mine = active.filter((r) => r.teams.includes(team.id));
  const atGoal = mine.filter((r) => (r.assessment?.level ?? 0) >= team.targetLevel).length;
  const companyAtGoal = active.filter((r) => (r.assessment?.level ?? 0) >= team.targetLevel).length;
  const trend = rollup.data.trend.map((t) => {
    const up = Object.entries(t.levels).reduce((n, [l, c]) => n + (Number(l) >= team.targetLevel ? c : 0), 0);
    return { date: t.date, value: pct(up, t.assessed), note: `· ${up} of ${t.assessed} repos` };
  });
  const firstShare = trend[0]?.value ?? 0;
  const lastShare = trend.at(-1)?.value ?? 0;

  return (
    <section aria-labelledby="team-title">
      <p className="small">
        <Link to="/health">← Organization</Link>
      </p>
      <div className="page-head">
        <h1 id="team-title">{team.name}</h1>
        <span className="sub">goal: Level {team.targetLevel}</span>
        {team.contacts.length > 0 && <span className="sub">· contact {team.contacts.join(", ")}</span>}
      </div>
      <p className="lead small">
        Repos with {team.owners.length > 0 ? team.owners.join(" or ") : "the team"} as default owner in CODEOWNERS
        {team.repoPatterns.length > 0 && `, plus ${team.repoPatterns.map((p) => p.replace(/^[^:]+:/, "")).join(", ")}`}.
      </p>

      <div className="grid grid-2">
        <div className="card">
          <h2>Progress toward Level {team.targetLevel}</h2>
          <p style={{ margin: 0, fontSize: "1.1rem" }}>
            <strong>
              {atGoal} of {mine.length}
            </strong>{" "}
            repos are there.
          </p>
          <div className="progress" aria-hidden="true">
            <div style={{ width: `${pct(atGoal, mine.length)}%` }} />
          </div>
          {trend.length > 1 && (
            <p className="small">
              {lastShare > firstShare
                ? `Up from ${firstShare}% on ${trend[0]?.date}.`
                : lastShare === firstShare
                  ? `No change since ${trend[0]?.date}.`
                  : `Down from ${firstShare}% on ${trend[0]?.date}.`}
            </p>
          )}
          <p className="context">
            For context: {pct(companyAtGoal, active.length)}% of all active repos are at Level {team.targetLevel}.
          </p>
        </div>
        <div className="card">
          <h2>Over time</h2>
          <TrendChart points={trend} label={`Repos at Level ${team.targetLevel}+`} />
        </div>
      </div>

      <div className="card">
        <h2>Repos ({mine.length})</h2>
        {mine.length > 0 ? (
          <RepoList items={mine} checks={checks} teams={[team]} showTeams={false} team={team.id} />
        ) : (
          <p className="muted">No repos match this team's owners yet.</p>
        )}
      </div>

      <div className="card">
        <h2>Practices</h2>
        <p className="small muted">How many of the team's repos follow each practice, and why it matters.</p>
        <div className="table-wrap" style={{ border: "none" }}>
          <table>
            <thead>
              <tr>
                <th scope="col">Practice</th>
                <th scope="col">Adopted</th>
                <th scope="col" className="wrap">
                  Why it matters
                </th>
              </tr>
            </thead>
            <tbody>
              {[...rollup.data.checks]
                // Practices that count toward the level first, then repo health.
                .sort((a, b) => rank(checks, a.checkId) - rank(checks, b.checkId))
                .map((c) => {
                  const total = Object.entries(c.counts)
                    .filter(([s]) => s !== "not_applicable")
                    .reduce((n, [, v]) => n + v, 0);
                  const pass = c.counts.pass ?? 0;
                  const def = checks.find((d) => d.id === c.checkId);
                  const topic = def?.topic ? topics.get(def.topic) : undefined;
                  return (
                    <tr key={c.checkId}>
                      <th scope="row" className="wrap">
                        {c.title}
                        <div className="small muted">
                          {def?.level ? `counts for Level ${def.level}` : "repo health · doesn't change the level"}
                        </div>
                      </th>
                      <td>
                        <span className="meter" aria-hidden="true">
                          <div style={{ width: `${pct(pass, total)}%` }} />
                        </span>
                        {pass} of {total}
                      </td>
                      <td className="wrap small" style={{ minWidth: 260 }}>
                        {topic?.why}{" "}
                        {topic && pass < total && (
                          <Link to="/improve" search={{ topic: topic.id, scope: team.id }}>
                            How to adopt it
                          </Link>
                        )}
                      </td>
                    </tr>
                  );
                })}
            </tbody>
          </table>
        </div>
      </div>
      <TopicPrefetch id={checks.find((c) => c.required)?.topic ?? null} />
    </section>
  );
}

/** Warms the most likely next click (the level-1 practice) so "How to adopt it" opens at once. */
function TopicPrefetch({ id }: { id: string | null }) {
  useTopic(id);
  return null;
}

const rank = (defs: Array<{ id: string; level: number | null }>, id: string) =>
  defs.find((d) => d.id === id)?.level ?? 99;
