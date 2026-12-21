import { useEffect, useId, useRef, useState } from 'react'
import { LoaderCircle, Repeat2, ShieldCheck } from 'lucide-react'
import { api, ApiError, providerName, type Project, type ScreenReview, type ScreenReviewSettings } from './api'
import { ReviewModelFields, useReviewModel } from './ReviewModel'
import { maxReviewImages } from './screenReview'
import { errorText } from './workspace'

type Props = { token: string; project: Project; compact?: boolean; recent?: ScreenReview }

function ReviewSetup({ token, project, recent, settings, busy, save, close, clearError }: Props & {
  settings: ScreenReviewSettings; busy: boolean; save: (value: ScreenReviewSettings) => void
  close: () => void; clearError: () => void
}) {
  const choice = useReviewModel(token, project.id, settings, recent)
  const { connection, model, loading, configError } = choice
  const ready = connection && connection.mode !== 'byok' && model && !loading && !configError
  function submit() {
    if (!ready || connection.mode === 'byok') return
    save({
      enabled: true, provider: connection.provider, credential_mode: connection.mode,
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
        <p>After each new run in <strong>{project.name}</strong>, QA Agent will automatically send up to {maxReviewImages} masked screenshots to {providerName(connection.provider)}{connection.mode === 'chatgpt' && ' through ChatGPT'}. This uses your {connection.mode === 'chatgpt' ? 'plan' : 'workspace allowance'}.</p>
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

export default function AutomaticReviews({ token, project, compact = false, recent }: Props) {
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
          (current.model !== value.model || current.provider !== value.provider ||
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
          ? <p>{settings.model} · {settings.credential_mode === 'chatgpt' ? 'ChatGPT' : providerName(settings.provider) + ' workspace'} · New runs in {project.name}</p>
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
          {settings.enabled ? 'Change model' : 'Set up automatic reviews'}
        </button>
      </div>}
    </div>
    <div id={editorID}>
      {settings && editing && <ReviewSetup token={token} project={project} recent={recent} settings={settings} busy={saving}
        save={value => void save(value)} close={close} clearError={() => setError('')}/>}
    </div>
    {error && <p role="alert">{error}{' '}
      {!settings && <button type="button" className="link-button" onClick={() => setRevision(current => current + 1)}>Retry</button>}
    </p>}
  </section>
}
