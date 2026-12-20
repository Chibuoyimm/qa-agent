import { useEffect, useState } from 'react'
import { ArrowRight, CheckCircle2, Globe2, LoaderCircle, LockKeyhole, PencilLine, RefreshCw } from 'lucide-react'
import { api, formatDate, type Discovery, type Scenario } from './api'
import SignInSetup, { type SignIn } from './SignInSetup'
import { errorText, stepLabel } from './workspace'

export type VerifiedAccess = {
  discovery_id: string
  setup_scenario_id: string
  verified_at?: string
  verification_id?: string
  verification_status?: string
  verification_error?: string
  requested_setup?: string
  sign_ins?: Scenario[]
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
  onRepos: () => void
  resumeSignIn: boolean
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
  onRepos,
  resumeSignIn,
}: Props) {
  const [selection, setSelection] = useState<string | null>(resumeSignIn ? 'new' : null)
  const [revising, setRevising] = useState<Scenario>()
  const [error, setError] = useState('')
  const [starting, setStarting] = useState(false)
  const [finding, setFinding] = useState(false)
  const [created, setCreated] = useState<Discovery>()
  const [copied, setCopied] = useState(false)
  useEffect(onVerificationStarted, [onVerificationStarted])
  useEffect(() => {
    if (!created) return
    if (access?.verification_id === created.id) {
      setCreated(undefined)
      return
    }
    // A newer verification in another tab can supersede our request.
    const timeout = window.setTimeout(() => {
      setCreated(undefined)
      setSelection(null)
      onVerificationStarted()
    }, 10000)
    return () => window.clearTimeout(timeout)
  }, [created, access?.verification_id, onVerificationStarted])
  const pending = starting || Boolean(created) || ['queued', 'running'].includes(access?.verification_status || '')
  const disabled = pending || finding || !access
  async function cancelVerification() {
    if (!access?.verification_id || starting) return
    setStarting(true)
    try {
      await api(token, '/api/discoveries/' + access.verification_id + '/cancel', { method: 'POST' })
    } catch {
      setError('The verification may have just finished. Check the latest result below.')
    } finally {
      setStarting(false)
      onVerificationStarted()
    }
  }
  const active = access?.setup_scenario_id ?? ''
  const saved = access?.verification_status ? access.requested_setup || '' : active
  const setup = selection ?? saved
  const editing = setup === 'new'
  const isPrivate = setup !== ''
  const approved = scenarios.filter(
    (s) =>
      s.approved && s.steps.every((step) => ['navigate', 'fill', 'click', 'assert_text', 'assert_visible'].includes(step.action)),
  )
  const signIns = access?.sign_ins ?? []
  const choices = [...signIns, ...approved]
  if (created?.setup_scenario && !choices.some((s) => s.id === created.setup_scenario?.id))
    choices.unshift(created.setup_scenario)
  const selected = choices.find((s) => s.id === setup)
  const activeName = active ? choices.find((s) => s.id === active)?.name || 'Saved sign-in check' : 'Public access'
  const failed = !pending && !editing && saved === setup && ['error', 'cancelled'].includes(access?.verification_status || '')
  const matches = Boolean(access?.discovery_id && setup === active && !failed && !pending)
  const handoff = `Please set up browser sign-in for ${projectName} at ${target}. Set QA_TEST_EMAIL and QA_TEST_PASSWORD for a test account on the browser worker. Review and verify the sign-in steps here: ${handoffURL}`
  function choose(value: string, base?: Scenario) {
    setSelection(value)
    setRevising(base)
    setError('')
  }
  async function verify(draft?: SignIn) {
    if (disabled || (!draft && isPrivate && !selected)) return
    setStarting(true)
    setError('')
    try {
      const path = draft ? 'access/verify-sign-in' : 'discoveries'
      const job = await api<Discovery>(token, `/api/projects/${projectId}/${path}`, {
        method: 'POST',
        body: JSON.stringify(
          draft
            ? { ...draft, target, approved: true }
            : { start_path: '/', max_pages: 1, setup_scenario_id: setup, save_access_default: true },
        ),
      })
      setCreated(job)
      choose(job.setup_scenario?.id ?? '')
      onVerificationStarted()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setStarting(false)
    }
  }
  return (
    <section className="flow-card app-readiness">
      <div className="access-header">
        <div>
          <h2>{matches ? 'Browser access verified' : 'Connect the test browser'}</h2>
          <p>
            {projectName} · {target}
          </p>
        </div>
        {matches && (
          <button className="button button-primary" onClick={onTest}>
            Return to test request <ArrowRight size={16} />
          </button>
        )}
      </div>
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
          <Globe2 size={18} aria-hidden="true" />
          <span>
            Public app<small>Open the app without signing in.</small>
          </span>
        </label>
        <label>
          <input
            type="radio"
            name="access-method"
            checked={isPrivate}
            onChange={() => choose(saved || active || signIns[0]?.id || 'new')}
          />
          <LockKeyhole size={18} aria-hidden="true" />
          <span>
            Sign-in required<small>Use a test account to open private pages.</small>
          </span>
        </label>
      </fieldset>
      {isPrivate && (choices.length > 0 || !editing) && (
        <label className="access-select">
          Sign-in check
          <select value={setup} disabled={disabled} onChange={(e) => choose(e.target.value)}>
            {!editing && !selected && (
              <option value={setup} disabled>
                Unavailable check
              </option>
            )}
            <option value="new">Create a sign-in check</option>
            {choices.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {editing ? (
        <SignInSetup
          key={revising?.id || 'new'}
          token={token}
          projectId={projectId}
          target={target}
          initial={revising}
          busy={disabled}
          onRepos={onRepos}
          onFinding={setFinding}
          onVerify={verify}
        />
      ) : (
        <div className="access-confirm">
          {pending ? (
            <div className="access-wait">
              <p role="status">
                <LoaderCircle size={16} className="spin" />{' '}
                {access?.verification_status === 'queued'
                  ? 'Waiting for the test browser…'
                  : 'Verifying ' + (isPrivate ? 'sign-in' : 'public access') + '…'}{' '}
                You can leave and return to the result.
              </p>
              {access?.verification_id && !starting && (
                <button className="link-button" onClick={() => void cancelVerification()}>
                  Cancel verification
                </button>
              )}
            </div>
          ) : failed ? (
            <div className="error-banner" role="alert">
              <strong>{isPrivate ? 'Sign-in' : 'Public access'} could not be verified.</strong>
              <p>{access?.verification_error || 'Verification was cancelled. Try again when the app is available.'}</p>
              {access?.discovery_id && <p>Your previous default is still in use.</p>}
            </div>
          ) : isPrivate && !selected ? (
            <p role="alert">Choose a check or create one to verify sign-in.</p>
          ) : (
            <p role="status">
              {matches
                ? 'New requests will use this access automatically.'
                : isPrivate
                  ? 'The browser will run this check and save it as the default if it succeeds.'
                  : 'The browser will open the app and save public access only if it succeeds.'}
            </p>
          )}
          {selected && (
            <details className="access-steps">
              <summary>Review sign-in steps</summary>
              <ol>
                {selected.steps.map((s, i) => (
                  <li key={i}>{stepLabel(s)}</li>
                ))}
              </ol>
            </details>
          )}
          {!pending && (
            <div className="access-buttons">
              <button
                className={matches ? 'button button-outline' : 'button button-primary'}
                disabled={disabled || (isPrivate && !selected)}
                onClick={() => void verify()}
              >
                {matches ? (
                  <>
                    <RefreshCw size={15} />
                    Verify again
                  </>
                ) : failed ? (
                  'Try again'
                ) : isPrivate ? (
                  'Verify sign-in & save default'
                ) : (
                  'Verify public access & save default'
                )}
              </button>
              {selected && signIns.some((s) => s.id === selected.id) && (
                <button type="button" className="link-button" disabled={disabled} onClick={() => choose('new', selected)}>
                  <PencilLine size={15} />
                  Edit sign-in
                </button>
              )}
              {isPrivate && (
                <button className="link-button" disabled={disabled} onClick={() => choose('new')}>
                  Find a new sign-in
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {isPrivate && (
        <details
          className="access-handoff"
          open={(failed && access?.verification_error?.includes('secret is unavailable')) || undefined}
        >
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
      )}
      {error && (
        <p className="error-banner" role="alert">
          {error}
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
        <button className="link-button" disabled={finding} onClick={onAI}>
          Manage AI connection
        </button>
      </div>
      {!matches && (
        <button className="button button-outline" onClick={onTest}>
          Return to test request
        </button>
      )}
    </section>
  )
}
