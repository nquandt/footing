import type { ProposalDto } from "@footing/api-contract";
import { useState } from "react";
import { useProposalAnswer } from "../../api/client.ts";
import { fmtDateTime } from "../../ui/format.ts";

type Question = NonNullable<ProposalDto["waiting"]>["questions"][number];

/**
 * The author agent waits for the engineer: one card with its open questions. The person who started the Draft
 * answers; others see the questions only. The Draft waits up to 7 days, then it fails (`unanswered`).
 */
export function QuestionCard({ proposal, canAnswer }: { proposal: ProposalDto; canAnswer: boolean }) {
  const waiting = proposal.waiting;
  const answer = useProposalAnswer();
  if (!waiting) return null;
  return (
    <section className="card question-card" aria-labelledby="question-title">
      <h2 id="question-title">The agent waits for {canAnswer ? "your" : "the engineer's"} answer</h2>
      <p className="small muted">
        Asked {fmtDateTime(waiting.since)}. The Draft waits until it gets an answer, for 7 days at most.
      </p>
      {waiting.questions.map((q) => (
        <QuestionForm
          key={q.id}
          question={q}
          canAnswer={canAnswer}
          busy={answer.isPending}
          onAnswer={(text) => answer.mutate({ id: proposal.id, questionId: q.id, answer: text })}
          onAnswers={(texts) => answer.mutate({ id: proposal.id, questionId: q.id, answers: texts })}
        />
      ))}
      {answer.isError && (
        <p className="notice" role="alert">
          {answer.error.message}
        </p>
      )}
    </section>
  );
}

function QuestionForm(props: {
  question: Question;
  canAnswer: boolean;
  busy: boolean;
  onAnswer: (text: string) => void;
  onAnswers: (texts: string[]) => void;
}) {
  const { question: q, canAnswer, busy, onAnswer, onAnswers } = props;
  const [text, setText] = useState("");
  const field = `answer-${q.id}`;
  if (q.parts)
    return <PartsForm question={q} parts={q.parts} canAnswer={canAnswer} busy={busy} onAnswers={onAnswers} />;
  return (
    <div className="question">
      <p>
        <strong>{q.title}</strong>
      </p>
      {canAnswer ? (
        <>
          {q.options.length > 0 && (
            <div className="actions">
              {q.options.map((o) => (
                <button key={o} type="button" disabled={busy} onClick={() => onAnswer(o)}>
                  {o}
                </button>
              ))}
            </div>
          )}
          {q.allowOther && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (text.trim()) onAnswer(text.trim());
              }}
            >
              <label htmlFor={field} className="small">
                {q.options.length > 0 ? "Or write your answer" : "Your answer"}
              </label>
              <textarea id={field} rows={3} maxLength={4000} value={text} onChange={(e) => setText(e.target.value)} />
              <div className="actions">
                <button type="submit" disabled={busy || !text.trim()}>
                  Send the answer
                </button>
              </div>
            </form>
          )}
        </>
      ) : (
        q.options.length > 0 && <p className="small muted">Options: {q.options.join(" · ")}</p>
      )}
    </div>
  );
}

type Part = NonNullable<Question["parts"]>[number];

/** A question with several parts: one answer for each part (a choice, or free text), sent together. */
function PartsForm(props: {
  question: Question;
  parts: Part[];
  canAnswer: boolean;
  busy: boolean;
  onAnswers: (texts: string[]) => void;
}) {
  const { question: q, parts, canAnswer, busy, onAnswers } = props;
  const [values, setValues] = useState<string[]>(() => parts.map(() => ""));
  const set = (n: number, v: string) => setValues((cur) => cur.map((x, i) => (i === n ? v : x)));
  const complete = values.every((v) => v.trim() !== "");
  return (
    <form
      className="question"
      onSubmit={(e) => {
        e.preventDefault();
        if (complete) onAnswers(values.map((v) => v.trim()));
      }}
    >
      <p>
        <strong>{q.title}</strong>
      </p>
      {parts.map((part, n) => {
        const id = `answer-${q.id}-${n}`;
        return (
          <div key={id}>
            <label htmlFor={id} className="small">
              {part.label}
            </label>
            {part.options.length > 0 && !part.allowOther ? (
              <select id={id} disabled={!canAnswer || busy} value={values[n]} onChange={(e) => set(n, e.target.value)}>
                <option value="">Choose</option>
                {part.options.map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </select>
            ) : (
              <>
                <input
                  id={id}
                  list={part.options.length > 0 ? `${id}-options` : undefined}
                  disabled={!canAnswer || busy}
                  maxLength={4000}
                  value={values[n]}
                  onChange={(e) => set(n, e.target.value)}
                />
                {part.options.length > 0 && (
                  <datalist id={`${id}-options`}>
                    {part.options.map((o) => (
                      <option key={o} value={o} />
                    ))}
                  </datalist>
                )}
              </>
            )}
          </div>
        );
      })}
      {canAnswer && (
        <div className="actions">
          <button type="submit" disabled={busy || !complete}>
            Send the answers
          </button>
        </div>
      )}
    </form>
  );
}
