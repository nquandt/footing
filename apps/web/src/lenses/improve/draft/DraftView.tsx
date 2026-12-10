import type { CheckDetailDto, RepoDetail } from "@footing/api-contract";
import { getRouteApi, Link } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { useMe, usePackInfo, useRepo } from "../../../api/client.ts";
import { LevelBadge } from "../../../ui/Level.tsx";
import { clearProposal, loadProposals, saveProposal } from "../../../ui/proposals.ts";
import { ErrorNote, Loading } from "../../../ui/states.tsx";
import {
  type Draft,
  type DraftFile,
  draftFor,
  type LintRoute,
  lineDiff,
  lintFindings,
  type Outcome,
  questionsFor,
  type Remedy,
  stepsFor,
} from "./fakeDraft.ts";

// Propose and apply one topic on one repo (docs/specs/improve-flow.md#propose-and-apply).
// PROTOTYPE: the draft is simulated in the browser; the stages, wording and layout are the design.

const route = getRouteApi("/repos/$repoId/draft/$topic");

type Stage = "measure" | "questions" | "drafting" | "review" | "apply" | "opened";

const DRAFT_STEPS = [
  "Cloning the default branch",
  "Reading the repo",
  "Writing the change",
  "Assessing it the way Footing will after merge",
  "Revising from the feedback",
];

/** The level the repo would reach if the given checks passed: the gate rule, with those checks flipped. */
export function levelIfPassing(checks: CheckDetailDto[], fixed: Set<string>): number {
  const passes = (c: CheckDetailDto) => c.status === "pass" || fixed.has(c.checkId);
  const levels = [...new Set(checks.filter((c) => c.required && c.level !== null).map((c) => c.level as number))].sort(
    (a, b) => a - b,
  );
  let reached = 0;
  for (const l of levels) {
    if (l === 0) continue;
    if (!checks.filter((c) => c.required && c.level === l).every(passes)) break;
    reached = l;
  }
  return reached;
}

export function DraftView() {
  const { repoId, topic } = route.useParams();
  const repo = useRepo(repoId);
  const me = useMe();
  const { topics } = usePackInfo();

  if (repo.isPending) return <Loading what="repository" />;
  if (repo.isError) return <ErrorNote error={repo.error} />;
  const t = topics.get(topic);
  if (!t) return <Loading what="topic" />;
  return (
    <DraftFlow
      r={repo.data}
      topic={topic}
      title={t.title}
      remedy={t.remedy as Remedy}
      effort={t.effort}
      risk={t.riskAdopt}
      who={me.data?.displayName ?? "you"}
    />
  );
}

function DraftFlow({
  r,
  topic,
  title,
  remedy,
  effort,
  risk,
  who,
}: {
  r: RepoDetail;
  topic: string;
  title: string;
  remedy: Remedy;
  effort: string | null;
  risk: string | null;
  who: string;
}) {
  const questions = useMemo(() => questionsFor(topic, r), [topic, r]);
  // Topics that change what fails the build measure first, so the proposal can keep the build green.
  const measures = topic === "compile-time-enforcement";
  const existing = loadProposals().find((p) => p.repoId === r.id && p.topic === topic);
  const [stage, setStage] = useState<Stage>(
    existing?.state === "pr_open" ? "opened" : measures ? "measure" : questions.length > 0 ? "questions" : "drafting",
  );
  const [route, setRoute] = useState<LintRoute>("baseline");
  const [answers, setAnswers] = useState<Record<string, string>>(() =>
    Object.fromEntries(questions.map((q) => [q.id, q.guess])),
  );
  const [notes, setNotes] = useState("");
  const [round, setRound] = useState(0);
  const [prNumber, setPrNumber] = useState(existing?.prNumber ?? 0);

  const now = r.assessment?.level ?? 0;
  // biome-ignore lint/correctness/useExhaustiveDependencies: round forces a new draft on "draft again"
  const draft = useMemo(() => draftFor(topic, r, answers, notes, route), [topic, r, answers, notes, route, round]);
  const after = levelIfPassing(
    r.checks,
    new Set(draft.outcomes.filter((o) => o.state === "pass").map((o) => o.checkId)),
  );

  return (
    <section aria-labelledby="draft-title">
      <p className="small">
        <Link to="/repos/$repoId" params={{ repoId: r.id }}>
          ← {r.name}
        </Link>{" "}
        ·{" "}
        <Link to="/improve" search={{ topic }}>
          About this topic
        </Link>
      </p>
      <div className="page-head">
        <h1 id="draft-title">{title}</h1>
        <span className="sub">
          {r.namespace}/{r.name}
        </span>
        <span className="tag prototype" title="The draft below is made up in your browser to show the design.">
          Prototype: drafts are simulated
        </span>
      </div>

      <Stepper stage={stage} remedy={remedy} first={measures ? "Measure" : questions.length > 0 ? "Answer" : null} />

      {remedy === "outside-repo" ? (
        <OutsideRepo r={r} topic={topic} />
      ) : (
        <>
          {stage === "measure" && (
            <Measure
              r={r}
              route={route}
              onRoute={setRoute}
              onNext={() => setStage(questions.length > 0 ? "questions" : "drafting")}
            />
          )}

          {stage === "questions" && (
            <div className="card">
              <h2>A few things first</h2>
              <p className="muted small">
                Footing guessed these from the repo. Fix anything that's wrong; the draft is only as good as these
                answers. You can still edit everything afterwards.
              </p>
              <form
                className="draft-questions"
                onSubmit={(e) => {
                  e.preventDefault();
                  setStage("drafting");
                }}
              >
                {questions.map((q) => (
                  <label key={q.id}>
                    <span>{q.label}</span>
                    <textarea
                      rows={2}
                      value={answers[q.id] ?? ""}
                      onChange={(e) => setAnswers({ ...answers, [q.id]: e.target.value })}
                    />
                    <span className="small muted">{q.source}</span>
                  </label>
                ))}
                <div className="row-actions">
                  <button type="submit" className="primary">
                    Draft it
                  </button>
                  <button type="button" onClick={() => setStage("drafting")}>
                    Skip: leave TODOs for me
                  </button>
                </div>
              </form>
            </div>
          )}

          {stage === "drafting" && <Drafting key={round} onDone={() => setStage("review")} />}

          {(stage === "review" || stage === "apply") && (
            <Review
              key={round}
              r={r}
              topic={topic}
              draft={draft}
              now={now}
              effort={effort}
              risk={risk}
              who={who}
              applying={stage === "apply"}
              onApply={() => setStage("apply")}
              onCancelApply={() => setStage("review")}
              onRedraft={(n) => {
                setNotes(n);
                setRound((x) => x + 1);
                setStage("drafting");
              }}
              onOpened={(n, ttl) => {
                setPrNumber(n);
                saveProposal({
                  repoId: r.id,
                  repoName: r.name,
                  topic,
                  title: ttl,
                  state: "pr_open",
                  prNumber: n,
                  at: new Date().toISOString(),
                });
                setStage("opened");
              }}
            />
          )}

          {stage === "opened" && (
            <div className="card">
              <h2>Pull request opened</h2>
              <p>
                <a
                  href={
                    r.platform === "azure-devops" ? `${r.url}/pullrequest/${prNumber}` : `${r.url}/pull/${prNumber}`
                  }
                  target="_blank"
                  rel="noreferrer"
                >
                  {r.name} #{prNumber}: {title} ↗
                </a>
              </p>
              <ul className="small">
                <li>It's yours: you're the author and the assignee. The repo's owners review it as usual.</li>
                <li>
                  When it merges, Footing re-checks {r.name} and the level moves
                  {after > now ? ` to Level ${after}` : ""}. Nothing changes here until then.
                </li>
                <li>
                  Footing adds a check to the pull request and re-assesses on every push. If a review change would undo
                  the gain, the check says so before it merges.
                </li>
                <li>If it's closed without merging, Footing asks once whether to stop suggesting this.</li>
              </ul>
              <div className="row-actions">
                <Link to="/repos/$repoId" params={{ repoId: r.id }}>
                  Back to {r.name}
                </Link>
                <button
                  type="button"
                  className="link"
                  onClick={() => {
                    clearProposal(r.id, topic);
                    setStage(measures ? "measure" : questions.length ? "questions" : "drafting");
                  }}
                >
                  Reset prototype
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function Stepper({ stage, remedy, first }: { stage: Stage; remedy: Remedy; first: "Measure" | "Answer" | null }) {
  if (remedy === "outside-repo") return null;
  const steps: Array<[Stage, string]> = [
    ...(first ? [[first === "Measure" ? "measure" : "questions", first] as [Stage, string]] : []),
    ["drafting", "Draft"],
    ["review", "Review"],
    ["apply", "Propose"],
    ["opened", "Pull request"],
  ];
  const at = steps.findIndex(([s]) => s === stage);
  return (
    <ol className="stepper" aria-label="Steps">
      {steps.map(([s, label], i) => (
        <li
          key={s}
          className={i < at ? "done" : i === at ? "current" : ""}
          aria-current={i === at ? "step" : undefined}
        >
          {label}
        </li>
      ))}
    </ol>
  );
}

function Drafting({ onDone }: { onDone: () => void }) {
  const [i, setI] = useState(0);
  useEffect(() => {
    if (i >= DRAFT_STEPS.length) {
      onDone();
      return;
    }
    const t = setTimeout(() => setI(i + 1), 550);
    return () => clearTimeout(t);
  }, [i, onDone]);
  return (
    <div className="card" aria-live="polite">
      <h2>Drafting…</h2>
      <ul className="draft-progress">
        {DRAFT_STEPS.map((s, k) => (
          <li key={s} className={k < i ? "done" : k === i ? "current" : ""}>
            {k < i ? "✓" : k === i ? "…" : "·"} {s}
          </li>
        ))}
      </ul>
      <p className="small muted">
        This usually takes under a minute. You can leave this page: the draft waits under "Your drafts" on Home.
      </p>
    </div>
  );
}

function Review({
  r,
  topic,
  draft: initial,
  now,
  effort,
  risk,
  who,
  applying,
  onApply,
  onCancelApply,
  onRedraft,
  onOpened,
}: {
  r: RepoDetail;
  topic: string;
  draft: Draft;
  now: number;
  effort: string | null;
  risk: string | null;
  who: string;
  applying: boolean;
  onApply: () => void;
  onCancelApply: () => void;
  onRedraft: (notes: string) => void;
  onOpened: (prNumber: number, title: string) => void;
}) {
  const [files, setFiles] = useState<DraftFile[]>(initial.files);
  const [rejected, setRejected] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<string | null>(null);
  const [notes, setNotes] = useState("");
  const [done, setDone] = useState<Set<number>>(new Set());
  const kept = files.filter((f) => !rejected.has(f.path));
  const todos = kept.reduce((n, f) => n + (f.after.match(/TODO/g)?.length ?? 0), 0);
  const lines = kept.reduce((n, f) => n + lineDiff(f.before, f.after).filter((l) => l.kind !== " ").length, 0);
  // A rejected file can mean the check no longer passes: say so instead of promising the level.
  const allKept = rejected.size === 0;

  return (
    <>
      <Preview
        r={r}
        outcomes={initial.outcomes}
        now={now}
        todos={todos}
        leftOut={!allKept}
        checklistDone={initial.followUps.length > 0 && done.size === initial.followUps.length}
        verified={initial.verified}
        rounds={initial.rounds}
        effort={effort}
      />
      {risk && (
        <p className="small risk-strip">
          <strong>Risk of this change:</strong> {risk}
        </p>
      )}

      {initial.series && (
        <div className="card">
          <h2>This is the first of {initial.series.length} pull requests</h2>
          <p className="small muted">
            Each one leaves the build green. Enforcement is the last step, so nobody gets a wall of new failures.
          </p>
          <ol className="series">
            {initial.series.map((x, i) => (
              <li key={x} className={i === 0 ? "current" : ""}>
                {x}
              </li>
            ))}
          </ol>
        </div>
      )}

      {initial.bulk && (
        <div className="card">
          <div className="card-head">
            <h2>
              {initial.bulk.files.toLocaleString()} files · {initial.bulk.changes.toLocaleString()} automatic fixes
            </h2>
            <span className="tag">made by a tool</span>
          </div>
          <p className="small">
            Made by running <code>{initial.bulk.tool}</code>, not written by an agent: the same command gives the same
            result, so reviewers can re-run it instead of reading every line.
          </p>
          <div className="draft-file">
            <div className="draft-file-head">
              <code>{initial.bulk.sample.path}</code>
              <span className="small muted">{initial.bulk.sample.why}</span>
            </div>
            <Diff before={initial.bulk.sample.before} after={initial.bulk.sample.after} />
          </div>
        </div>
      )}

      {files.length > 0 && (
        <div className="card">
          <div className="card-head">
            <h2>
              {kept.length} {kept.length === 1 ? "file" : "files"} · {lines} lines
            </h2>
            {todos > 0 && (
              <span className="tag warn" title="Places the draft needs you to fill in or confirm">
                {todos} to fill in
              </span>
            )}
          </div>
          {files.map((f) => {
            const off = rejected.has(f.path);
            return (
              <div key={f.path} className={`draft-file${off ? " rejected" : ""}`}>
                <div className="draft-file-head">
                  <code>{f.path}</code>
                  <span className="tag">{f.before === null ? "new" : "changed"}</span>
                  <span className="small muted">{f.why}</span>
                  <span className="row-actions">
                    {!off && (
                      <button type="button" onClick={() => setEditing(editing === f.path ? null : f.path)}>
                        {editing === f.path ? "Done editing" : "Edit"}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        const next = new Set(rejected);
                        if (off) next.delete(f.path);
                        else next.add(f.path);
                        setRejected(next);
                      }}
                    >
                      {off ? "Put back" : "Leave out"}
                    </button>
                  </span>
                </div>
                {!off &&
                  (editing === f.path ? (
                    <textarea
                      className="draft-edit"
                      aria-label={`Edit ${f.path}`}
                      value={f.after}
                      rows={Math.min(24, f.after.split("\n").length + 1)}
                      onChange={(e) =>
                        setFiles(files.map((x) => (x.path === f.path ? { ...x, after: e.target.value } : x)))
                      }
                    />
                  ) : (
                    <Diff before={f.before} after={f.after} />
                  ))}
              </div>
            );
          })}
        </div>
      )}

      {initial.followUps.length > 0 && (
        <div className="card">
          <h2>Still yours to do</h2>
          <p className="small muted">
            Footing can't do these from the repo. They aren't part of the pull request; it lists them in its description
            so reviewers see them too.
          </p>
          <ul className="checklist">
            {initial.followUps.map((s, i) => (
              <li key={s}>
                <label>
                  <input
                    type="checkbox"
                    checked={done.has(i)}
                    onChange={() => {
                      const next = new Set(done);
                      if (next.has(i)) next.delete(i);
                      else next.add(i);
                      setDone(next);
                    }}
                  />{" "}
                  {s}
                </label>
              </li>
            ))}
          </ul>
        </div>
      )}

      {!applying ? (
        <div className="card">
          <div className="row-actions">
            <button type="button" className="primary" disabled={kept.length === 0 && !initial.bulk} onClick={onApply}>
              Propose this change…
            </button>
            <details className="inline-details">
              <summary>Not quite right? Draft again</summary>
              <textarea
                rows={2}
                placeholder="What should be different, e.g. 'we use pnpm, not npm'"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
              <button type="button" onClick={() => onRedraft(notes)}>
                Draft again with these notes
              </button>
            </details>
          </div>
          <details style={{ marginTop: "0.6rem" }}>
            <summary className="small">Do it in your own editor instead</summary>
            <p className="small">
              Run the same change with your coding agent; nothing leaves your machine until you push. Footing notices
              the change at the next check.
            </p>
            <pre className="copy-block">{`footing draft ${topic} --repo ${r.namespace}/${r.name}`}</pre>
            <p className="small muted">Or download the draft as a patch and apply it yourself.</p>
          </details>
        </div>
      ) : (
        <ApplySheet
          r={r}
          topic={topic}
          files={kept}
          draft={initial}
          who={who}
          onCancel={onCancelApply}
          onOpened={onOpened}
        />
      )}
    </>
  );
}

function Diff({ before, after }: { before: string | null; after: string }) {
  const rows = lineDiff(before, after);
  return (
    <pre className="diff">
      {rows.map((l, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: lines repeat; position is the identity
        <span key={i} className={l.kind === "+" ? "add" : l.kind === "-" ? "del" : ""}>
          {l.kind} {l.text}
          {"\n"}
        </span>
      ))}
    </pre>
  );
}

function ApplySheet({
  r,
  topic,
  files,
  draft,
  who,
  onCancel,
  onOpened,
}: {
  r: RepoDetail;
  topic: string;
  files: DraftFile[];
  draft: Draft;
  who: string;
  onCancel: () => void;
  onOpened: (prNumber: number, title: string) => void;
}) {
  const platform = r.platform === "azure-devops" ? "Azure DevOps" : "GitHub";
  const [title, setTitle] = useState(
    draft.bulk
      ? `Apply automatic lint fixes (1 of ${draft.series?.length ?? 1})`
      : `Add ${files.map((f) => f.path.split("/").pop()).join(", ")}`,
  );
  const [body, setBody] = useState(() => prBody(draft, files));
  const [asDraft, setAsDraft] = useState(true);
  const [signedIn, setSignedIn] = useState(false);
  const [branch] = useState(() => `footing/${topic}/${Math.random().toString(36).slice(2, 7)}`);
  return (
    <div className="card apply-sheet">
      <h2>Propose as a pull request</h2>
      <dl className="kv">
        <dt>Title</dt>
        <dd>
          <input value={title} onChange={(e) => setTitle(e.target.value)} style={{ width: "100%" }} />
        </dd>
        <dt>Into</dt>
        <dd>
          <code>{r.defaultBranch ?? "main"}</code> from a new branch <code>{branch}</code>
        </dd>
        <dt>From</dt>
        <dd>
          {who}, through Footing. Your name is on the commit and the pull request; Footing is noted in the description.
        </dd>
        <dt>Reviewers</dt>
        <dd>The repo's usual owners (CODEOWNERS and branch rules apply as for any pull request).</dd>
      </dl>
      <details className="pr-body" open>
        <summary className="small">Description as it will appear</summary>
        <textarea
          aria-label="Pull request description"
          value={body}
          rows={Math.min(16, body.split("\n").length + 1)}
          onChange={(e) => setBody(e.target.value)}
        />
      </details>
      <label className="small">
        <input type="checkbox" checked={asDraft} onChange={(e) => setAsDraft(e.target.checked)} /> Open as a draft pull
        request
      </label>
      {!signedIn ? (
        <div className="next-step" style={{ marginTop: "0.6rem" }}>
          <strong>Sign in to {platform} once</strong>
          <span className="small">
            Footing opens pull requests as you, so it needs your permission on {platform}. It never falls back to its
            own account.
          </span>
          <div className="row-actions" style={{ marginTop: "0.4rem" }}>
            <button type="button" className="primary" onClick={() => setSignedIn(true)}>
              Sign in to {platform}
            </button>
            <button type="button">Download patch instead</button>
            <button type="button">Ask a teammate to propose it</button>
          </div>
        </div>
      ) : (
        <div className="row-actions" style={{ marginTop: "0.6rem" }}>
          <button
            type="button"
            className="primary"
            onClick={() => onOpened(100 + Math.floor(Math.random() * 300), title)}
          >
            Open {asDraft ? "draft " : ""}pull request
          </button>
          <button type="button" onClick={onCancel}>
            Back to the draft
          </button>
        </div>
      )}
    </div>
  );
}

function OutsideRepo({ r, topic }: { r: RepoDetail; topic: string }) {
  const [state, setState] = useState<"open" | "rechecking" | "declined">("open");
  return (
    <div className="card">
      <h2>Nothing to draft: this happens outside the repo</h2>
      <ol>
        {stepsFor(topic, r).map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ol>
      {state === "open" && (
        <div className="row-actions">
          <button type="button" className="primary" onClick={() => setState("rechecking")}>
            I've done this: check again
          </button>
          <button type="button" onClick={() => setState("declined")}>
            We won't do this…
          </button>
        </div>
      )}
      {state === "rechecking" && (
        <p className="small" aria-live="polite">
          Queued a fresh check of {r.name}. The result shows on the repo page in a few minutes.
        </p>
      )}
      {state === "declined" && (
        <p className="small" aria-live="polite">
          Noted. Footing stops suggesting this for {r.name} and shows it as "won't adopt" to your team lead, with your
          reason.
        </p>
      )}
    </div>
  );
}

/** The pull request description: what changed and why, for reviewers; Footing is credited at the end. */
function prBody(draft: Draft, files: DraftFile[]): string {
  const lines = ["## What this changes", ""];
  for (const f of files) lines.push(`- \`${f.path}\`: ${f.why}`);
  if (draft.bulk)
    lines.push(
      `- ${draft.bulk.changes.toLocaleString()} automatic fixes in ${draft.bulk.files.toLocaleString()} files, made by \`${draft.bulk.tool}\`. Re-run it to check: the result should be identical.`,
    );
  if (draft.series) {
    lines.push("", "## Part of a series", "");
    draft.series.forEach((x, i) => {
      lines.push(`${i + 1}. ${x}`);
    });
  }
  if (draft.verified) lines.push("", "## How it was checked", "", draft.verified);
  if (draft.followUps.length) {
    lines.push("", "## Still to do (outside this pull request)", "");
    for (const f of draft.followUps) lines.push(`- [ ] ${f}`);
  }
  lines.push("", "---", "Drafted with Footing and reviewed by the author before opening.");
  return lines.join("\n");
}

const STATE_TEXT: Record<Outcome["state"], [string, string]> = {
  pass: ["✓", "passes with this change"],
  "after-checklist": ["◐", "passes once the steps below are done"],
  unknown: ["?", "can't tell yet"],
};

/** What the draft does to the score, per check, without promising more than the patched tree shows. */
function Preview({
  r,
  outcomes,
  now,
  todos,
  leftOut,
  checklistDone,
  verified,
  rounds,
  effort,
}: {
  r: RepoDetail;
  rounds: Draft["rounds"];
  outcomes: Outcome[];
  now: number;
  todos: number;
  leftOut: boolean;
  checklistDone: boolean;
  verified: string | undefined;
  effort: string | null;
}) {
  const failing = outcomes.filter((o) => r.checks.find((c) => c.checkId === o.checkId)?.status !== "pass");
  const title = (id: string) => r.checks.find((c) => c.checkId === id)?.title ?? id;
  const passing = new Set(failing.filter((o) => o.state === "pass").map((o) => o.checkId));
  const withList = new Set(failing.filter((o) => o.state !== "unknown").map((o) => o.checkId));
  const levelNow = levelIfPassing(r.checks, passing);
  const levelList = levelIfPassing(r.checks, withList);
  // Prototype: an open item is intent only the person can supply; filling the TODOs stands in for the
  // re-assessment that runs after every edit.
  const resolvedByEdit = todos === 0;
  const open = (rounds ?? []).filter((x) => x.result === "open" && !resolvedByEdit);
  const ok = !leftOut && todos === 0 && open.length === 0 && failing.every((o) => o.state === "pass");
  let level: React.ReactNode;
  if (leftOut) level = <>You left out a file, so Footing doesn't promise a level change.</>;
  else if (open.length > 0)
    level = (
      <>
        The judge still has {open.length} {open.length === 1 ? "concern" : "concerns"} (below). As it stands, Footing
        would not count this change after merge.
      </>
    );
  else if (todos > 0)
    level = (
      <>
        Fill in the {todos} {todos === 1 ? "place" : "places"} marked TODO first. The level change shows once they're
        done.
      </>
    );
  else if (levelNow > now)
    level = (
      <>
        <LevelBadge level={now} state="confirmed" /> → <LevelBadge level={levelNow} state="confirmed" /> with this
        change
      </>
    );
  else if (levelList > now)
    level = (
      <>
        <LevelBadge level={now} state="confirmed" /> → <LevelBadge level={levelList} state="confirmed" /> once the steps
        below are done{checklistDone ? " (you've ticked them; Footing confirms at the next check)" : ""}
      </>
    );
  else level = <span className="muted">The level stays at {now}: other checks still block the next one.</span>;
  return (
    <div className={`card preview ${ok ? "preview-ok" : "preview-warn"}`}>
      <ul className="outcomes">
        {failing.map((o) => {
          const [icon, text] = STATE_TEXT[o.state];
          return (
            <li key={o.checkId} className={`outcome-${o.state}`}>
              <span aria-hidden="true">{icon}</span> <strong>{title(o.checkId)}</strong>: {text}
              {o.note && <span className="muted"> ({o.note})</span>}
            </li>
          );
        })}
      </ul>
      <p style={{ margin: "0.3rem 0 0" }}>{level}</p>
      {rounds && rounds.length > 0 && (
        <details className="rounds" open={open.length > 0}>
          <summary className="small">
            Assessed before you saw it: {Math.max(...rounds.map((x) => x.round))}{" "}
            {Math.max(...rounds.map((x) => x.round)) === 1 ? "round" : "rounds"} of checks and judge, same pack and
            rubric as after merge
          </summary>
          <ul className="small">
            {rounds.map((x) => (
              <li key={`${x.round}:${x.said}`} className={x.result === "open" && !resolvedByEdit ? "round-open" : ""}>
                Round {x.round} · {x.by === "judge" ? "Judge" : "Checks"}: {x.said}{" "}
                <strong>
                  {x.result === "fixed"
                    ? x.said.startsWith("All")
                      ? ""
                      : "Fixed by the agent."
                    : resolvedByEdit
                      ? "Resolved by your edit (re-assessed)."
                      : "Open: needs you."}
                </strong>
              </li>
            ))}
          </ul>
        </details>
      )}
      <p className="small muted" style={{ margin: "0.25rem 0 0" }}>
        {verified ?? "Footing re-ran its checks on the changed files."}
        {effort && ` Expected effort: about ${effort}.`}
      </p>
    </div>
  );
}

function Measure({
  r,
  route,
  onRoute,
  onNext,
}: {
  r: RepoDetail;
  route: LintRoute;
  onRoute: (x: LintRoute) => void;
  onNext: () => void;
}) {
  const f = lintFindings(r);
  const options: Array<[LintRoute, string, string]> = [
    [
      "baseline",
      "Enforce on new code only (recommended)",
      `Records today's ${f.total.toLocaleString()} findings in a baseline. The build fails only on new ones, so nothing breaks today, and the baseline shrinks as code is touched. One pull request.`,
    ],
    [
      "fix-all",
      "Fix everything, then enforce",
      `A series of pull requests: first the ${f.autofix.toLocaleString()} automatic fixes, then the rest rule by rule (drafted by an agent), and enforcement last. Each leaves the build green.`,
    ],
    [
      "clean-only",
      "Enforce only what's already clean",
      "Rules with no findings today become errors; the rest stay warnings. The smallest change; it can't break the build.",
    ],
  ];
  return (
    <div className="card">
      <h2>What turning this on would find today</h2>
      <p>
        <strong>{f.total.toLocaleString()} findings</strong>: {f.autofix.toLocaleString()} can be fixed automatically,{" "}
        {(f.total - f.autofix).toLocaleString()} need code changes in about {f.manualFiles} files.
      </p>
      <table className="findings">
        <tbody>
          {f.rules.map((x) => (
            <tr key={x.rule}>
              <td>
                <code>{x.rule}</code>
              </td>
              <td>{x.what}</td>
              <td className="num">{x.count.toLocaleString()}</td>
              <td className="small muted">{x.autofix ? "automatic fix" : "needs a code change"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="small muted">
        Measured by running <code>{f.command}</code> on a copy of {r.defaultBranch ?? "main"}. Turning enforcement on
        as-is would fail the next build, so Footing won't propose that.
      </p>
      <fieldset className="routes">
        <legend>How do you want to get there?</legend>
        {options.map(([id, label, text]) => (
          <label key={id} className={route === id ? "selected" : ""}>
            <input type="radio" name="route" checked={route === id} onChange={() => onRoute(id)} />
            <span>
              <strong>{label}</strong>
              <span className="small muted">{text}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <div className="row-actions">
        <button type="button" className="primary" onClick={onNext}>
          Draft it
        </button>
      </div>
    </div>
  );
}
