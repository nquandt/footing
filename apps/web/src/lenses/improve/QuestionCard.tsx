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
}) {
  const { question: q, canAnswer, busy, onAnswer } = props;
  const [text, setText] = useState("");
  const field = `answer-${q.id}`;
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
