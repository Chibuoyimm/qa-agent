import { useEffect, useId, useRef, useState } from 'react'
import { LoaderCircle, Repeat2, ShieldCheck } from 'lucide-react'
import { api, ApiError, newRequestID, providerName, type Project, type Run, type ScreenReview, type ScreenReviewSettings } from './api'
import { ReviewModelFields, useReviewModel } from './ReviewModel'
import { maxReviewImages } from './screenReview'
import { errorText } from './workspace'

type ReviewTarget = { id: string; count: number; onRecorded: (review: ScreenReview) => void }
type Props = { token: string; project: Project; compact?: boolean; recent?: ScreenReview; target?: ReviewTarget }

function ReviewSetup({ token, project, recent, settings, busy, save, close, clearError }: Props & {
  settings: ScreenReviewSettings; busy: boolean; save: (value: ScreenReviewSettings) => void
  close: () => void; clearError: () => void
}) {
  const choice = useReviewModel(token, project.id, settings, recent)
  const { connection, model, loading, configError } = choice
  const ready = connection && connection.mode !== 'byok' && model && !loading && !configError
  function submit() {
    if (!ready || connection.mode === 'byok' || connection.mode === 'opencode') return
    save({
      enabled: true, all_screens: true, compare_findings: true, provider: connection.provider, credential_mode: connection.mode,
      chatgpt_profile_id: connection.profileID, model,
    })
  }
  return <div className="review-setup" onKeyDown={event => {
    if (event.key === 'Escape' && !busy) close()
  }}>
    <div className="screen-model">
      <ReviewModelFields choice={choice} disabled={busy} onChange={clearError}/>
    </div>
    {connection && <div className="review-disclosure-note">
      <ShieldCheck size={18} aria-hidden="true"/>
      <div>
        <p>After each new run in <strong>{project.name}</strong>, QA Agent will send every distinct screen to {providerName(connection.provider)}{connection.mode === 'chatgpt' && ' through ChatGPT'} in batches of up to {maxReviewImages} masked screenshots. The model can also see brief descriptions of earlier findings for these screens to spot repeats and verify fixes on rechecks. Each batch uses your {connection.mode === 'chatgpt' ? 'plan' : 'workspace allowance'}.</p>
        <p>Names and other page text may still be visible. Only enable this if all test environments in this project are safe to share.</p>
      </div>
    </div>}
    <div className="review-actions">
      <button type="button" className="button button-outline" disabled={busy} onClick={close}>Cancel</button>
      <button type="button" className="button button-primary" disabled={busy || !ready} onClick={submit}>
        {busy && <LoaderCircle className="spin" size={16}/>}
        {settings.enabled ? 'Save changes' : 'Turn on automatic reviews'}
      </button>
    </div>
  </div>
}

function FullReview({ token, target, settings }: {
  token: string; target: ReviewTarget; settings: Extract<ScreenReviewSettings, {enabled: true}>
}) {
  const [confirm, setConfirm] = useState(false)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const [id] = useState(newRequestID)
  const request = useRef<AbortController | null>(null)
  const button = useRef<HTMLButtonElement>(null)
  const panel = useId()
  const batches = Math.ceil(target.count / maxReviewImages)
  useEffect(() => () => request.current?.abort(), [])

  async function start() {
    if (request.current) return
    const abort = new AbortController()
    request.current = abort
    setSending(true)
    setError('')
    const path = '/api/runs/' + target.id
    const { provider, model, credential_mode, chatgpt_profile_id } = settings
    try {
      const review = await api<ScreenReview>(token, path + '/screen-reviews', {
        method: 'POST', signal: abort.signal,
        body: JSON.stringify({ request_id: id, provider, model, credential_mode, chatgpt_profile_id, all_screens: true, compare_findings: true, consent: true }),
      })
      if (!abort.signal.aborted) target.onRecorded(review)
    } catch (err) {
      if (abort.signal.aborted) return
      // A lost acknowledgement must not turn a retry into another paid review.
      const run = await api<Run>(token, path, { signal: abort.signal }).catch(() => null)
      if (abort.signal.aborted) return
      const recorded = run?.screen_reviews?.find(item => item.id === id || item.status === 'pending')
      if (recorded) target.onRecorded(recorded)
      else setError(errorText(err))
    } finally {
      if (!abort.signal.aborted) setSending(false)
      request.current = null
    }
  }

  function close() {
    setConfirm(false)
    setError('')
    button.current?.focus()
  }

  return <div className="full-review" onKeyDown={event => {
    if (event.key === 'Escape' && !sending && confirm) close()
  }}>
    <button ref={button} className="link-button" type="button" aria-expanded={confirm} aria-controls={panel}
      disabled={sending} onClick={() => confirm ? close() : setConfirm(true)}>
      {target.count === 1 ? 'Review this screen' : 'Review all ' + target.count + ' screens'}
    </button>
    <div id={panel}>
      {confirm && <div className="review-disclosure-note">
        <ShieldCheck size={18} aria-hidden="true"/>
        <div>
          <p>Send {target.count === 1 ? 'this masked screenshot' : 'all ' + target.count + ' distinct masked screenshots'} from this run to <strong>{settings.model}</strong> via {settings.credential_mode === 'chatgpt' ? 'ChatGPT' : providerName(settings.provider)}? {batches > 1 && 'This takes at least ' + batches + ' batches. '}Each batch uses your {settings.credential_mode === 'chatgpt' ? 'plan' : 'workspace allowance'}.</p>
          <p>This includes brief descriptions of earlier findings for these screens. Page text may still be visible. No tests will run again. A fix needs changed screens from a recheck.</p>
          {error && <p role="alert">{error}</p>}
          <div className="review-actions">
            <button type="button" className="button button-outline" disabled={sending} onClick={close}>Cancel</button>
            <button type="button" className="button button-primary" disabled={sending} onClick={() => void start()}>{sending ? 'Starting…' : 'Start review'}</button>
          </div>
        </div>
      </div>}
    </div>
  </div>
}

export default function AutomaticReviews({ token, project, compact = false, recent, target }: Props) {
  const [settings, setSettings] = useState<ScreenReviewSettings>()
  const [editing, setEditing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const editButton = useRef<HTMLButtonElement>(null)
  const reading = useRef<AbortController | null>(null)
  const request = useRef<AbortController | null>(null)
  const editorID = useId()
  const path = '/api/projects/' + project.id + '/screen-review-settings'
  useEffect(() => {
    function refresh() {
      if (!editing && !request.current) setRevision(value => value + 1)
    }
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [editing])
  useEffect(() => {
    const abort = new AbortController()
    reading.current = abort
    setError('')
    void api<ScreenReviewSettings>(token, path, { signal: abort.signal }).then(value => {
      if (!abort.signal.aborted) setSettings(value)
    }).catch(err => { if (!abort.signal.aborted) setError(errorText(err)) })
    return () => abort.abort()
  }, [path, token, revision])
  useEffect(() => () => request.current?.abort(), [])

  function close() {
    setError('')
    setEditing(false)
    requestAnimationFrame(() => editButton.current?.focus())
  }

  async function save(value: ScreenReviewSettings) {
    if (request.current) return
    reading.current?.abort()
    const abort = new AbortController()
    request.current = abort
    setSaving(true)
    setError('')
    try {
      const saved = await api<ScreenReviewSettings>(token, path, {
        method: 'PUT', signal: abort.signal,
        body: JSON.stringify(value.enabled ? { ...value, consent: true } : value),
      })
      if (abort.signal.aborted) return
      setSettings(saved)
      close()
    } catch (err) {
      if (abort.signal.aborted) return
      if (err instanceof ApiError && err.status >= 400 && err.status < 500) {
        setError(errorText(err))
        return
      }
      // The server might have committed the opt-in before losing the reply.
      // Confirm the actual state without repeating a permission change.
      try {
        const current = await api<ScreenReviewSettings>(token, path, { signal: abort.signal })
        if (abort.signal.aborted) return
        setSettings(current)
        close()
        if (current.enabled !== value.enabled || (current.enabled && value.enabled &&
          (current.model !== value.model || current.provider !== value.provider || !!current.all_screens !== !!value.all_screens ||
            !!current.compare_findings !== !!value.compare_findings ||
            current.credential_mode !== value.credential_mode || current.chatgpt_profile_id !== value.chatgpt_profile_id))) {
          setError('The change didn’t save. The current project setting is shown.')
        }
      } catch {
        if (abort.signal.aborted) return
        setSettings(undefined)
        setEditing(false)
        setError('Couldn’t confirm whether automatic reviews are on. Check the project setting again.')
      }
    } finally {
      if (!abort.signal.aborted) setSaving(false)
      request.current = null
    }
  }

  return <section aria-label="Automatic UX reviews" className={compact ? 'auto-reviews compact' : 'flow-card auto-reviews'}>
    <div className="flow-row">
      <div className="auto-description">
        <div className="auto-title">
          <Repeat2 size={compact ? 16 : 20} aria-hidden="true"/>
          {compact ? <h3>Automatic UX reviews</h3> : <h2>Automatic UX reviews</h2>}
          {settings && <span role="status" data-on={settings.enabled}>{settings.enabled ? 'On' : 'Off'}</span>}
        </div>
        {settings?.enabled
          ? <p>{settings.model} · {settings.credential_mode === 'chatgpt' ? 'ChatGPT' : providerName(settings.provider) + ' workspace'} · {settings.all_screens ? 'All distinct screens' : 'Up to ' + maxReviewImages + ' screens'} on new runs in {project.name}{settings.compare_findings && ' · Fix verification on'}</p>
          : settings && !compact && <p>Check screenshots for confusing feedback, layout and navigation issues after each run.</p>}
        {!settings && !error && <p role="status">Checking project settings…</p>}
      </div>
      {settings && !editing && <div className="review-actions">
        {settings.enabled && <button className="link-button" type="button" disabled={saving}
          aria-label="Turn off automatic reviews" onClick={() => void save({ enabled: false })}>
          {saving ? 'Turning off…' : 'Turn off'}
        </button>}
        <button ref={editButton} type="button" className={compact ? 'link-button' : 'button button-outline'} disabled={saving}
          aria-controls={editorID} aria-expanded={editing} onClick={() => { setError(''); setEditing(true) }}>
          {settings.enabled ? !settings.all_screens ? 'Review every screen' : settings.compare_findings ? 'Change model' : 'Enable fix verification' : 'Set up automatic reviews'}
        </button>
      </div>}
    </div>
    {settings?.enabled && settings.all_screens && target && !editing && !saving &&
      <FullReview key={JSON.stringify([target.id, recent?.id, settings])} token={token} target={target} settings={settings}/>}
    <div id={editorID}>
      {settings && editing && <ReviewSetup token={token} project={project} recent={recent} settings={settings} busy={saving}
        save={value => void save(value)} close={close} clearError={() => setError('')}/>}
    </div>
    {error && <p role="alert">{error}{' '}
      {!settings && <button type="button" className="link-button" onClick={() => setRevision(current => current + 1)}>Retry</button>}
    </p>}
  </section>
}
