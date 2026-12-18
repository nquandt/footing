import type { RepoListItem, RulePackDto } from "@footing/api-contract";
import { Link } from "@tanstack/react-router";
import { fmtAgo, fmtDate } from "./format.ts";
import { LevelBadge } from "./Level.tsx";
import { type HomeRepoSort, sortHomeRepos } from "./listFilters.ts";
import { PinButton } from "./PinButton.tsx";
import { goalFor, nextStep } from "./repoStatus.ts";

// A short list of repos for a person or a team: where each one stands against its goal, and the one thing
// to do next. Repos that need something come first by default; nothing is ranked against other teams.

export function RepoList({
  items,
  checks,
  teams,
  showTeams = true,
  sort = "priority",
  team,
}: {
  items: RepoListItem[];
  checks: RulePackDto["checks"];
  teams: Array<{ id: string; name: string; targetLevel: number }>;
  showTeams?: boolean;
  sort?: HomeRepoSort;
  /** The team page this list is on: the repository page then keeps that team in its path. */
  team?: string;
}) {
  const rows = sortHomeRepos(items, sort).map((r) => ({ r, step: nextStep(r, checks, goalFor(r, teams)) }));
  if (sort === "priority")
    rows.sort(
      (a, b) =>
        order(a.step.state) - order(b.step.state) ||
        b.step.others.length - a.step.others.length ||
        a.r.name.localeCompare(b.r.name),
    );
  return (
    <ul className="repo-list">
      {rows.map(({ r, step }) => (
        <li key={r.id} className="repo-row">
          <PinButton repoId={r.id} name={r.name} />
          <div>
            <Link to="/repos/$repoId" params={{ repoId: r.id }} search={team ? { team } : {}} className="name">
              {r.name}
            </Link>
            {r.archived && <span className="tag">archived</span>}
            <div className="meta">
              {r.namespace} ·{" "}
              {r.platform === "azure-devops" ? "Azure DevOps" : r.platform === "github" ? "GitHub" : r.platform}
              {showTeams &&
                r.teams.length > 0 &&
                ` · ${r.teams.map((t) => teams.find((x) => x.id === t)?.name ?? t).join(", ")}`}
            </div>
          </div>
          <div>
            <LevelBadge level={r.assessment?.level} state={r.assessment?.levelState} />
            <div className="meta">goal: Level {step.goal}</div>
          </div>
          <div>
            {step.state === "not-assessed" && <span className="muted">Not assessed yet</span>}
            {step.state === "at-goal" && (
              <span className="state state-at-goal">
                <span className="icon" aria-hidden="true">
                  ✓
                </span>
                At goal
                {step.others.length > 0 && (
                  <span className="muted">
                    {" "}
                    · {step.others.length} optional suggestion{step.others.length === 1 ? "" : "s"}
                  </span>
                )}
              </span>
            )}
            {step.state === "below" && step.check && (
              <span className="state">
                <span className="icon" aria-hidden="true">
                  →
                </span>
                <span>
                  {step.check.action ?? `Next: ${step.check.title}`}
                  {step.check.topic && (
                    <>
                      {" "}
                      <Link to="/improve" search={{ topic: step.check.topic }}>
                        how
                      </Link>
                    </>
                  )}
                  {step.others.length > 0 && <span className="muted"> · +{step.others.length} more</span>}
                </span>
              </span>
            )}
          </div>
          <div className="meta nowrap" title={fmtDate(r.lastChangedAt)}>
            changed {fmtAgo(r.lastChangedAt)}
          </div>
        </li>
      ))}
    </ul>
  );
}

const order = (s: string) => (s === "below" ? 0 : s === "not-assessed" ? 1 : 2);
