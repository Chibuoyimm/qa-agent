import { useEffect, useRef, useState } from 'react'
import { Check, Expand, LoaderCircle, ScanEye } from 'lucide-react'
import { api, newRequestID, providerName, type AiConfig, type ChatGptModel, type Run, type ScreenReview } from './api'
import { initialSelection, maxReviewImages, reviewConnections, sourceLabel, type Capture, type ReviewConnection } from './screenReview'
import { errorText } from './workspace'

type ImageProps = {
  token: string
  runID: string
  capture: Capture
  onReady?: (id: string) => void
}

export function ScreenImage({ token, runID, capture, onReady }: ImageProps) {
  const [url, setURL] = useState('')
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const abort = new AbortController()
    let src = ''
    setURL('')
    setFailed(false)
    async function load() {
      try {
        const response = await fetch(`/api/runs/${runID}/screens/${capture.id}`, {
          signal: abort.signal, headers: { Authorization: 'Bearer ' + token },
        })
        if (!response.ok || response.headers.get('Content-Type') !== 'image/png') throw Error('Unavailable')
        const blob = await response.blob()
        if (abort.signal.aborted) return
        src = URL.createObjectURL(blob)
        setURL(src)
      } catch {
        if (!abort.signal.aborted) setFailed(true)
      }
    }
    void load()
    return () => { abort.abort(); if (src) URL.revokeObjectURL(src) }
  }, [token, runID, capture.id])
  if (failed) return <span className="screen-placeholder">Preview unavailable</span>
  if (!url) return <span className="screen-placeholder"><LoaderCircle size={18} className="spin" aria-label="Loading preview" /></span>
  return <img alt={(capture.label || 'Masked screenshot') + ' · ' + sourceLabel(capture)} src={url} onLoad={() => onReady?.(capture.id)} onError={() => setFailed(true)} />
}

function preferredModel(projectId: string) {
  try {
    return (JSON.parse(localStorage.getItem('qa-ai-choice:' + projectId) || '{}') ?? {}) as {
      provider?: string; credentialMode?: string; model?: string; selectedProfileId?: string
    }
  } catch { return {} }
}

type SelectionProps = {
  token: string
  run: Run
  captures: Capture[]
  enlarge: (capture: Capture, items: Capture[]) => void
  onRecorded: (review: ScreenReview) => void
  onClose: () => void
  submitting: boolean
  setSubmitting: (value: boolean) => void
}

export default function ReviewSelection({ token, run, captures: allCaptures, enlarge, onRecorded, onClose, submitting, setSubmitting }: SelectionProps) {
  const [{ ordered: captures, reviewed, selectedIDs }] = useState(() => initialSelection(run, allCaptures))
  const [connections, setConnections] = useState<ReviewConnection[]>([])
  const [connection, setConnection] = useState<ReviewConnection>()
  const [models, setModels] = useState<ChatGptModel[]>([])
  const [model, setModel] = useState('')
  const [key, setKey] = useState('')
  const [workspace, setWorkspace] = useState('')
  const [loading, setLoading] = useState(true)
  const [configError, setConfigError] = useState('')
  const [ready, setReady] = useState<Set<string>>(new Set())
  const [limit, setLimit] = useState(maxReviewImages)
  const [selected, setSelected] = useState(selectedIDs)
  const [error, setError] = useState('')
  const submission = useRef<AbortController | null>(null)
  const request = useRef({ selection: '', id: '' })
  const [preferred] = useState(() => preferredModel(run.project_id))

  useEffect(() => {
    const abort = new AbortController()
    void api<AiConfig>(token, '/api/ai/config', { signal: abort.signal }).then(config => {
      if (abort.signal.aborted) return
      const choices = reviewConnections(config)
      setConnections(choices)
      const saved = choices.find(c => c.provider === preferred.provider && c.mode === preferred.credentialMode &&
        (!c.profileID || !preferred.selectedProfileId || preferred.selectedProfileId === c.profileID))
      setConnection(saved ?? choices[0])
      if (choices.length === 0) {
        setConfigError('Connect an image-capable model in Settings to review these screens.')
        setLoading(false)
      }
    }).catch(err => {
      if (!abort.signal.aborted) { setConfigError(errorText(err)); setLoading(false) }
    })
    return () => { abort.abort(); submission.current?.abort() }
  }, [preferred, token])

  useEffect(() => {
    if (!connection) return
    const abort = new AbortController()
    setConfigError('')
    setLoading(true)
    async function loadModels(choice: ReviewConnection) {
      try {
        const available = choice.profileID
          ? await api<ChatGptModel[]>(token, '/api/ai/chatgpt/models?profile_id=' + encodeURIComponent(choice.profileID), { signal: abort.signal })
          : choice.models.map(slug => ({ slug, display_name: slug }))
        if (abort.signal.aborted) return
        setModels(available)
        setModel(available.find(m => m.slug === preferred.model)?.slug ?? available[0]?.slug ?? '')
        if (!available.length) setConfigError('No models available. Choose another connection or check Settings.')
      } catch (err) {
        if (!abort.signal.aborted) setConfigError(errorText(err))
      } finally {
        if (!abort.signal.aborted) setLoading(false)
      }
    }
    void loadModels(connection)
    return () => abort.abort()
  }, [connection, token, preferred])

  const ids = captures.filter(item => selected.has(item.id)).map(item => item.id)
  const missing = ids.filter(id => !ready.has(id)).length
  const byok = connection?.mode === 'byok'
  const canSend = !submitting && !loading && !configError && !!model && (!byok || key.trim() !== '') &&
    ids.length > 0 && ids.length <= maxReviewImages && !missing

  function toggle(id: string) {
    const next = new Set(selected)
    if (next.has(id)) next.delete(id)
    else if (next.size < maxReviewImages) next.add(id)
    setSelected(next)
  }

  async function send() {
    if (!canSend || !connection || submission.current) return
    const abort = new AbortController()
    submission.current = abort
    setSubmitting(true)
    setError('')
    const payload = {
      provider: connection.provider, credential_mode: connection.mode, chatgpt_profile_id: connection.profileID,
      model, screen_ids: ids, consent: true,
    }
    const selection = JSON.stringify([payload, workspace.trim()])
    if (selection !== request.current.selection) request.current = { selection, id: newRequestID() }
    const id = request.current.id
    const headers: Record<string, string> = {}
    if (byok) {
      headers['X-QA-Provider-Key'] = key.trim()
      if (connection.provider === 'anthropic' && workspace.trim()) headers['X-QA-Anthropic-Workspace'] = workspace.trim()
    }
    setKey('')
    try {
      const review = await api<ScreenReview>(token, '/api/runs/' + run.id + '/screen-reviews', {
        method: 'POST', signal: abort.signal, headers, body: JSON.stringify({ ...payload, request_id: id }),
      })
      if (abort.signal.aborted) return
      onRecorded(review)
      if (review.status === 'failed') {
        request.current.selection = ''
        setError('That review could not be completed. Try again.')
      } else onClose()
    } catch (err) {
      if (abort.signal.aborted) return
      setError(errorText(err))
      // Reconcile a lost reply before spending a second model request.
      try {
        const latest = await api<Run>(token, '/api/runs/' + run.id, { signal: abort.signal })
        if (abort.signal.aborted) return
        const recorded = latest.screen_reviews?.find(item => item.id === id) ?? latest.screen_reviews?.find(item => item.status === 'pending')
        if (recorded) {
          onRecorded(recorded)
          if (recorded.status === 'failed') request.current.selection = ''
          else onClose()
        }
      } catch { /* Keep the original error and idempotency key. */ }
    } finally {
      submission.current = null
      if (!abort.signal.aborted) setSubmitting(false)
    }
  }

  return <div className="review-selection">
    <p><strong>Check what you’ll share.</strong> Blue-grey blocks cover form entries and marked private areas. Other page content may still be visible. Leave out anything sensitive.</p>
    <div className="flow-row screen-select-count">
      <strong aria-live="polite">{ids.length} of {captures.length} selected{captures.length > maxReviewImages && ' · Up to 12 at a time'}</strong>
      <button className="link-button" disabled={submitting} onClick={() => setSelected(ids.length ? new Set() : new Set(captures.slice(0, maxReviewImages).map(c => c.id)))}>
        {ids.length ? 'Clear selection' : captures.length > maxReviewImages ? 'Select first 12' : 'Select all'}
      </button>
    </div>
    <div className="screen-grid">
      {captures.slice(0, limit).map(capture => <div className="screen-tile" key={capture.id} data-selected={selected.has(capture.id)}>
        <button className="preview-thumbnail" onClick={() => enlarge(capture, captures)} aria-label={'Enlarge ' + sourceLabel(capture)}>
          <ScreenImage token={token} runID={run.id} capture={capture} onReady={id => setReady(loaded => new Set(loaded).add(id))} />
          <Expand size={14} />
        </button>
        <label title={capture.sources.map(s => s.name).join(' · ')}>
          <input type="checkbox" disabled={submitting || (!selected.has(capture.id) && ids.length >= maxReviewImages)}
            checked={selected.has(capture.id)} onChange={() => toggle(capture.id)} />
          {sourceLabel(capture)}
          {reviewed.size > 0 && reviewed.size < captures.length && reviewed.has(capture.id) && <small>Reviewed</small>}
        </label>
        <small className="screen-purpose">{capture.sources[0].name}</small>
      </div>)}
    </div>
    {limit < captures.length && <button className="link-button" onClick={() => setLimit(limit + maxReviewImages)}>Show more screens ({captures.length - limit} remaining)</button>}
    <div className="screen-model">
      {connections.length > 0 && <label>Connection
        <select value={connection ? connections.indexOf(connection) : ''} disabled={submitting} onChange={event => {
          setModel(''); setModels([]); setKey(''); setWorkspace(''); setError(''); setConnection(connections[Number(event.target.value)])
        }}>
          {connections.map((c, i) => <option key={c.label} value={i}>{c.label}</option>)}
        </select>
      </label>}
      {connection && <label>Review model
        <select value={model} disabled={submitting || loading || !models.length} onChange={event => setModel(event.target.value)}>
          {!models.length && <option value="">{loading ? 'Loading models…' : 'No models available'}</option>}
          {models.map(m => <option key={m.slug} value={m.slug}>{m.display_name || m.slug}</option>)}
        </select>
      </label>}
      {byok && <label>One-time API key<input type="password" autoComplete="off" maxLength={4096} disabled={submitting} value={key} onChange={event => setKey(event.target.value)} /></label>}
      {byok && connection?.provider === 'anthropic' && <label>Workspace ID (optional)<input value={workspace} disabled={submitting} onChange={event => setWorkspace(event.target.value)} /></label>}
    </div>
    {loading && !connection && <p role="status">Checking connections…</p>}
    {configError && <p role="alert">{configError}</p>}
    {missing > 0 && <p role="status">Each selected preview must load first. Deselect any unavailable screens.</p>}
    {error && <p role="alert">{error}</p>}
    <div className="flow-row screen-send">
      {connection && <p>Only the selected images go to {providerName(connection.provider)}{connection.mode === 'chatgpt' && ' through ChatGPT'}. This uses your {byok ? 'API key' : connection.mode === 'managed' ? 'workspace allowance' : 'plan'}.</p>}
      <button className="button button-primary" disabled={!canSend} onClick={() => void send()}>
        {submitting ? <><LoaderCircle size={16} className="spin" /> Reviewing screens…</>
          : <><ScanEye size={16} />Send {ids.length} {ids.length === 1 ? 'screen' : 'screens'} for review</>}
      </button>
    </div>
    {submitting && <p role="status" className="review-progress"><Check size={15}/> Your checks are complete. The model is reviewing the selected images.</p>}
  </div>
}
