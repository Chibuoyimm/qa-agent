import { useId, useLayoutEffect, useState } from 'react'
import { MessageSquareText } from 'lucide-react'
import { planAnswerPrompt } from './workspace'

export type PlanReply = {
  turnId: string
  questions: string[]
  hasChecks: boolean
  target: HTMLDivElement
  onChat: () => void
}

// Answers belong to a single version of a plan. Keep the regular chat draft separate.
export function usePlanAnswers(projectId: string, reply?: PlanReply) {
  const key = reply ? `qa-answers:${projectId}:${reply.turnId}` : ''
  const count = reply?.questions.length ?? 0
  const [answers, setAnswers] = useState<string[]>([])
  useLayoutEffect(() => {
    if (!key) return
    let saved: unknown
    try { saved = JSON.parse(sessionStorage.getItem(key) || 'null') } catch { /* Storage is optional. */ }
    setAnswers(Array.from({ length: count }, (_, i) =>
      Array.isArray(saved) && typeof saved[i] === 'string' ? saved[i] : '',
    ))
  }, [key, count])

  function edit(index: number, value: string) {
    const next = answers.map((answer, i) => i === index ? value : answer)
    setAnswers(next)
    try { sessionStorage.setItem(key, JSON.stringify(next)) } catch { /* Keep editing in memory. */ }
  }

  function clear() {
    try { sessionStorage.removeItem(key) } catch { /* Storage is optional. */ }
    setAnswers(previous => previous.map(() => ''))
  }

  const text = reply ? planAnswerPrompt(answers) : ''
  const tooLong = Boolean(text) && new TextEncoder().encode(text).length > 4000
  return { answers, edit, clear, text, tooLong }
}

export function PlanAnswerFields({ reply, draft, disabled }: {
  reply: PlanReply
  draft: ReturnType<typeof usePlanAnswers>
  disabled: boolean
}) {
  const id = useId()
  const { questions, hasChecks } = reply
  const answered = draft.answers.filter(answer => answer.trim()).length
  const mentionsCredentials = questions.some(q => /\b(passwords?|secrets?|credentials?|tokens?|api keys?)\b/i.test(q))
  return (
    <div className="plan-answers">
      <div className="answers-heading">
        <h3><MessageSquareText size={17} aria-hidden="true" />{questions.length === 1 ? 'One question for you' : `${questions.length} questions for you`}</h3>
        {questions.length > 1 && <span role="status">{answered} of {questions.length} answered</span>}
      </div>
      <p id={`${id}-hint`}>
        {questions.length > 1 && 'Answer what you can. '}
        {hasChecks ? 'You’ll review the updated plan before any checks run.' : 'You’ll review the plan before any checks run.'}
      </p>
      {mentionsCredentials && <p className="answer-safety" id={`${id}-credentials`}>Use reference names like <code>QA_TEST_EMAIL</code>. Never enter passwords or keys here.</p>}
      {questions.map((question, i) => (
        <div className="plan-answer" key={i}>
          <label htmlFor={`${id}-answer-${i}`}>
            {questions.length > 1 && <span className="answer-number">{i + 1}</span>}
            <span>{question}</span>
          </label>
          <textarea
            id={`${id}-answer-${i}`}
            aria-describedby={`${id}-hint${mentionsCredentials ? ' ' + id + '-credentials' : ''}`}
            rows={1}
            disabled={disabled}
            value={draft.answers[i] ?? ''}
            onChange={event => draft.edit(i, event.target.value)}
            placeholder="Your answer…"
          />
        </div>
      ))}
      <button type="button" className="link-button answers-alternative" onClick={reply.onChat} disabled={disabled}>Reply in chat instead</button>
      {draft.tooLong && <p role="alert">These answers are too long to send together. Shorten them or send fewer at a time.</p>}
    </div>
  )
}
