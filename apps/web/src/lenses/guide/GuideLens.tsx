import { Link } from "@tanstack/react-router";
import { usePackInfo } from "../../api/client.ts";
import { STATUS_LOOK, STATUSES } from "../../ui/StatusChip.tsx";
import { ErrorNote, Loading } from "../../ui/states.tsx";

// How Footing measures repos, in plain words: what a level is, which checks count, what each status
// means, and what a team's goal does and doesn't change. Built from the loaded rule pack, so it can't
// drift from what is scored. The lead keeps a readable measure; the cards fill the page two to a row on a
// wide screen (`.grid-text`), one on a narrow one.

const STATUS_TEXT: Record<string, string> = {
  pass: "The repo follows the practice.",
  fail: "The repo could adopt the practice. Footing calls this an opportunity, not a failure.",
  warn: "Mostly there; something is worth a look.",
  not_applicable: "The practice doesn't apply, or depends on another check that isn't met yet.",
  unknown: "Couldn't be checked, usually because the data wasn't collected. The level is then marked unconfirmed (*).",
  error: "The check itself failed to run. Nothing for the team to do.",
};

export function GuideLens() {
  const { packs, checks, liveLevels, topics } = usePackInfo();
  if (packs.length === 0) return <Loading what="the rule pack" />;
  const pack = packs[0];
  if (!pack) return <ErrorNote error="No rule pack loaded." />;
  const levelled = checks.filter((c) => c.level !== null);
  const health = checks.filter((c) => c.level === null);
  const futureLevels = pack.levels.filter((l) => !liveLevels.includes(l.id));

  return (
    <section aria-labelledby="guide-title">
      <div className="page-head">
        <h1 id="guide-title">How Footing measures repos</h1>
        <span className="sub">
          {pack.title} {pack.version}
        </span>
      </div>
      <p className="lead">
        Footing reads each repo, checks it against a shared set of practices (a rule pack), and suggests the next
        practice to adopt. It's there to show where you are and what would help, not to grade people. To judge a repo on
        your own computer, <Link to="/cli">install the CLI</Link>.
      </p>

      <div className="grid grid-text">
        <div className="card">
          <h2>Levels</h2>
          <p>
            A level is reached when every required check for it, and for every level below it, passes. A repo starts at
            Level 0. Levels measure how ready a repo is for AI coding agents.
          </p>
          {liveLevels.map((l) => {
            const lvl = pack.levels.find((x) => x.id === l);
            return (
              <div key={l} style={{ margin: "0.6rem 0" }}>
                <h3 style={{ marginBottom: "0.2rem" }}>
                  Level {l} · {lvl?.name}
                </h3>
                <p className="small muted" style={{ margin: "0 0 0.3rem" }}>
                  {lvl?.summary}
                </p>
                <ul style={{ margin: 0 }}>
                  {levelled
                    .filter((c) => c.level === l)
                    .map((c) => (
                      <li key={c.id}>
                        {c.title}
                        {c.required ? "" : " (optional)"}
                        {c.topic && (
                          <>
                            {" "}
                            ·{" "}
                            <Link to="/improve" search={{ topic: c.topic }}>
                              {topics.get(c.topic)?.title ?? c.topic}
                            </Link>
                          </>
                        )}
                      </li>
                    ))}
                </ul>
              </div>
            );
          })}
          {futureLevels.length > 0 && (
            <p className="small muted">
              Planned, with no checks in this version yet:{" "}
              {futureLevels.map((l) => `Level ${l.id} · ${l.name}`).join(", ")}. Nobody can be "behind" on them yet.
            </p>
          )}
        </div>

        <div className="card">
          <h2>Repo health</h2>
          <p>
            These checks are good hygiene. They show up as suggestions and on the organization page, but they never
            change a repo's level.
          </p>
          <ul>
            {health.map((c) => (
              <li key={c.id}>
                <strong>{c.title}.</strong> {c.topic ? topics.get(c.topic)?.why : ""}
              </li>
            ))}
          </ul>
        </div>

        <div className="card">
          <h2>What each result means</h2>
          <table>
            <tbody>
              {STATUSES.map((s) => (
                <tr key={s}>
                  <th scope="row" style={{ width: 160 }}>
                    <span aria-hidden="true">{STATUS_LOOK[s].icon}</span> {STATUS_LOOK[s].label}
                  </th>
                  <td className="wrap">{STATUS_TEXT[s]}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="card">
          <h2>Goals, settings and comparisons</h2>
          <ul>
            <li>
              <strong>Everyone is scored the same way.</strong> Every repo is checked against the same rule pack with
              the same thresholds, so a level means the same thing for every team and over time.
            </li>
            <li>
              <strong>Your team picks its goal.</strong> A team can aim for Level 1 and stop there. The goal decides
              what Footing suggests to you; it doesn't change any score.
            </li>
            <li>
              <strong>No leaderboards.</strong> Footing never orders teams by score or shows per-person numbers. Where
              it shows a company-wide share, it's context for your own progress.
            </li>
            <li>
              <strong>Fresh data.</strong> Repos are re-checked when they change, and at least weekly. A change shows up
              after the next run.
            </li>
          </ul>
        </div>
      </div>
    </section>
  );
}
