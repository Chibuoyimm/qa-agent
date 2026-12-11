import { useEffect, useState } from 'react'
import { CheckCircle2, Globe2, LockKeyhole } from 'lucide-react'
import { api, formatDate, type Scenario, type ScenarioInput } from './api'
import { errorText, stepLabel } from './workspace'

export type VerifiedAccess = {
  discovery_id: string
  setup_scenario_id: string
  verified_at?: string
  verification_status?: string
  verification_error?: string
  requested_setup?: string
}
export type AIReadiness = 'ready' | 'per_request' | 'unavailable'
type Props = {
  token: string
  projectId: string
  projectName: string
  handoffURL: string
  target: string
  scenarios: Scenario[]
  access: VerifiedAccess | null
  aiReady: AIReadiness
  onVerificationStarted: () => void
  onAI: () => void
  onTest: () => void
}
export default function AppReadiness({
  token,
  projectId,
  projectName,
  target,
  handoffURL,
  scenarios,
  access,
  aiReady,
  onVerificationStarted,
  onAI,
  onTest,
}: Props) {
  const savedSetup = (access?.verification_status ? access.requested_setup : access?.setup_scenario_id) || ''
  const [selection, setSelection] = useState<string | null>(null)
  const setup = selection ?? savedSetup
  const editing = setup === 'new'
  const isPrivate = setup !== ''
  const [error, setError] = useState('')
  const [starting, setStarting] = useState(false)
  const [reviewSignIn, setReviewSignIn] = useState(false)
  const [savingSignIn, setSavingSignIn] = useState(false)
  const [savedSignIn, setSavedSignIn] = useState<Scenario | null>(null)
  const [copied, setCopied] = useState(false)
  const [path, setPath] = useState('/login')
  const [email, setEmail] = useState('Email')
  const [password, setPassword] = useState('Password')
  const [submit, setSubmit] = useState('Sign in')
  const [heading, setHeading] = useState('')
  useEffect(onVerificationStarted, [onVerificationStarted])
  const pending = starting || ['queued', 'running'].includes(access?.verification_status || '')
  const choices = savedSignIn && !scenarios.some((s) => s.id === savedSignIn.id) ? [...scenarios, savedSignIn] : scenarios
  const approved = choices.filter(
    (s) =>
      s.approved && s.steps.every((step) => ['navigate', 'fill', 'click', 'assert_text', 'assert_visible'].includes(step.action)),
  )
  const selected = approved.find((s) => s.id === setup)
  const active = access?.setup_scenario_id
  const activeName = active ? choices.find((s) => s.id === active)?.name || 'Saved sign-in check' : 'Public access'
  const matches = Boolean(access?.discovery_id && setup === active && !access.verification_error && !pending)
  const disabled = pending || savingSignIn || !access
  function choose(value: string) {
    setSelection(value)
    setReviewSignIn(false)
    setError('')
  }
  const handoff = `Please set up private browser sign-in for ${projectName} at ${target}. Configure the worker's QA_TEST_EMAIL and QA_TEST_PASSWORD for a test account, review the sign-in steps and verify access here: ${handoffURL}`
  async function verify() {
    if (disabled || (isPrivate && !selected)) return
    setStarting(true)
    setError('')
    try {
      await api(token, `/api/projects/${projectId}/discoveries`, {
        method: 'POST',
        body: JSON.stringify({ start_path: '/', max_pages: 1, setup_scenario_id: setup, save_access_default: true }),
      })
      onVerificationStarted()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setStarting(false)
    }
  }
  function signInDraft(): ScenarioInput {
    return {
      name: `Sign in to ${projectName}`,
      description: 'Open the private app with the configured test account.',
      expected_outcome: `After sign-in, the heading “${heading}” is visible.`,
      approved: false,
      steps: [
        { action: 'navigate', path },
        { action: 'fill', locator: { label: email }, secret_env: 'QA_TEST_EMAIL' },
        { action: 'fill', locator: { label: password }, secret_env: 'QA_TEST_PASSWORD' },
        { action: 'click', locator: { role: 'button', name: submit } },
        { action: 'assert_visible', locator: { role: 'heading', name: heading } },
      ],
    }
  }
  async function saveSignIn() {
    if (!editing || !reviewSignIn || disabled) return
    setSavingSignIn(true)
    setError('')
    try {
      const saved = await api<Scenario>(token, `/api/projects/${projectId}/scenarios`, {
        method: 'POST',
        body: JSON.stringify({ ...signInDraft(), approved: true }),
      })
      setSavedSignIn(saved)
      choose(saved.id)
      onVerificationStarted()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setSavingSignIn(false)
    }
  }
  return (
    <section className="flow-card app-readiness">
      <h2>{matches ? 'Browser access verified' : 'Connect the test browser'}</h2>
      <p>
        {projectName} · {target}
      </p>
      {access?.discovery_id && (
        <div className="access-default">
          <CheckCircle2 size={17} aria-hidden="true" />
          <span>
            Verified default · <strong>{activeName}</strong>
          </span>
          <time dateTime={access.verified_at}>{formatDate(access.verified_at)}</time>
        </div>
      )}
      <fieldset className="access-method" disabled={disabled}>
        <legend>How should the browser access this app?</legend>
        <label>
          <input type="radio" name="access-method" checked={!isPrivate} onChange={() => choose('')} />
          <Globe2 size={17} aria-hidden="true" />
          <span>
            Public app<small>Open the app without signing in.</small>
          </span>
        </label>
        <label>
          <input
            type="radio"
            name="access-method"
            checked={isPrivate}
            onChange={() => choose(savedSignIn?.id || savedSetup || active || 'new')}
          />
          <LockKeyhole size={17} aria-hidden="true" />
          <span>
            Sign-in required<small>Use a test account before checking pages.</small>
          </span>
        </label>
      </fieldset>
      {isPrivate && (approved.length > 0 || !editing) && (
        <label className="access-select">
          Sign-in check
          <select value={setup} disabled={disabled} onChange={(event) => choose(event.target.value)}>
            {!editing && !selected && (
              <option value={setup} disabled>
                Unavailable check
              </option>
            )}
            {approved.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
            <option value="new">Create a sign-in check</option>
          </select>
        </label>
      )}
      {editing && (
        <section className="access-guide">
          <h3>Set up sign-in</h3>
          <p>Use the labels shown on the sign-in page. An engineer can supply the test account on the worker.</p>
          <fieldset disabled={disabled} onChange={() => setReviewSignIn(false)}>
            <label>
              Sign-in page path
              <input value={path} onChange={(e) => setPath(e.target.value)} />
            </label>
            <label>
              Email field label
              <input value={email} onChange={(e) => setEmail(e.target.value)} />
            </label>
            <label>
              Password field label
              <input value={password} onChange={(e) => setPassword(e.target.value)} />
            </label>
            <label>
              Sign-in button name
              <input value={submit} onChange={(e) => setSubmit(e.target.value)} />
            </label>
            <label>
              Heading visible after sign-in
              <input value={heading} placeholder="e.g. Your dashboard" onChange={(e) => setHeading(e.target.value)} />
            </label>
          </fieldset>
          {!reviewSignIn && (
            <button
              className="button button-primary"
              disabled={disabled || ![path, email, password, submit, heading].every((v) => v.trim())}
              onClick={() => setReviewSignIn(true)}
            >
              Review sign-in check
            </button>
          )}
          {reviewSignIn && (
            <div className="sign-in-review">
              <h4>What the browser will do</h4>
              <ol>
                {signInDraft().steps.map((step, i) => (
                  <li key={i}>{stepLabel(step)}</li>
                ))}
              </ol>
              <button className="button button-primary" disabled={disabled} onClick={() => void saveSignIn()}>
                {savingSignIn ? 'Saving…' : 'Approve & select sign-in check'}
              </button>
            </div>
          )}
          <details>
            <summary>Share setup with an engineer</summary>
            <p>{handoff}</p>
            <button
              className="link-button"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(handoff)
                  setCopied(true)
                } catch {
                  setError('Select and copy the setup request above.')
                }
              }}
            >
              {copied ? 'Copied' : 'Copy setup request'}
            </button>
          </details>
        </section>
      )}
      {!editing && (
        <div className="access-confirm">
          {pending ? (
            <p role="status">
              The browser is verifying {isPrivate ? 'sign-in' : 'public access'}. You can leave and return to the result.
            </p>
          ) : isPrivate && !selected ? (
            <p role="alert">Choose an available check or create a new one to verify sign-in.</p>
          ) : (
            <p>
              {isPrivate ? 'The browser will run the selected check.' : 'The browser will open the app without using an account.'}{' '}
              {matches
                ? 'You can verify this default again.'
                : 'This becomes the default for new requests only after verification succeeds.'}
            </p>
          )}
          <button
            type="button"
            className="button button-primary"
            disabled={disabled || (isPrivate && !selected)}
            onClick={() => void verify()}
          >
            {pending ? 'Verifying access…' : isPrivate ? 'Verify sign-in & save default' : 'Verify public access & save default'}
          </button>
        </div>
      )}
      {savedSignIn?.id === setup && !matches && !pending && (
        <p role="status">Sign-in check selected. Verify access to finish setup.</p>
      )}
      {error && (
        <p className="error-banner" role="alert">
          {error}
        </p>
      )}
      {!pending && access?.verification_error && (
        <p className="error-banner" role="alert">
          Last {access.requested_setup ? 'sign-in' : 'public access'} verification failed. {access.verification_error}
        </p>
      )}
      <div className="readiness-next">
        <strong>
          {aiReady === 'per_request'
            ? 'AI key required per request'
            : aiReady === 'ready'
              ? 'AI ready'
              : 'Choose an AI connection'}
        </strong>
        <button className="link-button" onClick={onAI}>
          Manage AI connection
        </button>
      </div>
      <button className="button button-outline" onClick={onTest}>
        Return to test request
      </button>
    </section>
  )
}
