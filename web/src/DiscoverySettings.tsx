import { useEffect, useId, useRef, useState } from 'react'
import { ArrowRight, GitBranch, LoaderCircle, RefreshCw, ShieldCheck } from 'lucide-react'
import { api, ApiError, formatDate, providerName, type DiscoveryModel, type JourneyDiscovery } from './api'
import { discoveryURL, preparationTitle } from './journeyDiscovery'
import { ReviewModelFields, useReviewModel } from './ReviewModel'
import { errorText } from './workspace'

type PreparationAction = 'start' | 'retry_failed' | 'retry_one' | 'refresh_draft' | 'retry_selected' | 'pause' | 'resume'

function active(scan?: JourneyDiscovery) {
  return scan?.status === 'queued' || scan?.status === 'scanning' ||
    scan?.setup?.status === 'queued' || scan?.setup?.status === 'working'
}

export function useJourneyDiscovery(token: string, project: string, revision: number, summary: boolean) {
  const [scan, setScan] = useState<JourneyDiscovery>()
  const [error, setError] = useState('')
  const [changeError, setChangeError] = useState('')
  const [saving, setSaving] = useState(false)
  const [reload, setReload] = useState(0)
  const changing = useRef<AbortController | null>(null)
  const reading = useRef<AbortController | null>(null)
  const path = '/api/projects/' + project + '/journey-discovery'
  const query = summary ? '?summary=1' : ''
  const pending = active(scan)

  useEffect(() => setChangeError(''), [scan?.version, scan?.status, scan?.setup?.status])

  useEffect(() => {
    const abort = new AbortController()
    reading.current = abort
    let timer: ReturnType<typeof setTimeout>
    function refresh() {
      if (!changing.current) setReload(value => value + 1)
    }
    async function load(previous?: JourneyDiscovery) {
      try {
        // The steps and sources can be large. During preparation poll just
        // the counts until a new version is ready to replace the list.
        const light = !!previous?.proposal && !!previous.setup && !summary
        let next = await api<JourneyDiscovery>(token, path + (light ? '?summary=1' : query), { signal: abort.signal })
        if (light && next.status === 'ready') {
          if (previous.version === next.version) {
            next = { ...next, proposal: previous.proposal, changes: previous.changes }
          } else {
            next = await api<JourneyDiscovery>(token, path, { signal: abort.signal })
          }
        }
        if (abort.signal.aborted) return
        setScan(next)
        setError('')
        if (active(next)) timer = setTimeout(() => void load(next), next.setup?.resume_at ? 20000 : next.setup ? 5000 : 3000)
      } catch (err) {
        if (!abort.signal.aborted) {
          setError(errorText(err))
          if (previous && active(previous)) timer = setTimeout(() => void load(previous), 9000)
        }
      }
    }
    void load()
    window.addEventListener('focus', refresh)
    window.addEventListener('online', refresh)
    return () => {
      abort.abort()
      clearTimeout(timer)
      window.removeEventListener('focus', refresh)
      window.removeEventListener('online', refresh)
    }
  }, [token, path, query, summary, revision, reload])
  useEffect(() => () => changing.current?.abort(), [])

  async function update(change: DiscoveryModel | 'off' | 'rescan' | PreparationAction, item?: string | string[]) {
    if (changing.current) return false
    const abort = new AbortController()
    changing.current = abort
    reading.current?.abort()
    setSaving(true)
    setError('')
    setChangeError('')
    try {
      const rescan = change === 'rescan'
      const prepare = change === 'start' || change === 'retry_failed' || change === 'retry_one' || change === 'refresh_draft' || change === 'retry_selected' || change === 'pause' || change === 'resume'
      const payload = prepare ? { version: scan?.version, action: change, ...(Array.isArray(item) ? {items:item} : {item}) } : rescan ? { version: scan?.version } :
        change === 'off' ? { enabled: false } : { ...change, enabled: true, consent: true }
      const next = await api<JourneyDiscovery>(token, path + (prepare ? '/prepare' : rescan ? '/rescan' : '') + query, {
        method: rescan || prepare ? 'POST' : 'PUT', body: JSON.stringify(payload), signal: abort.signal,
      })
      if (abort.signal.aborted) return false
      setScan(next)
      return true
    } catch (err) {
      if (!abort.signal.aborted && !(err instanceof ApiError && err.status === 409)) {
        setChangeError(err instanceof ApiError && err.status === 0
          ? 'We couldn’t confirm the change. Check the current status before trying again.'
          : errorText(err))
      }
      return false
    } finally {
      changing.current = null
      if (!abort.signal.aborted) {
        setSaving(false)
        // A lost reply can hide an accepted command. Restart status reads
        // even on failure, without repeating the command.
        setReload(value => value + 1)
      }
    }
  }

  function refresh() {
    setChangeError('')
    setReload(value => value + 1)
  }

  return { scan, error: error || changeError, saving, pending, update, refresh }
}

type DiscoveryState = ReturnType<typeof useJourneyDiscovery>

function ModelSetup({ token, project, state, close }: {
  token: string; project: string; state: DiscoveryState; close: () => void
}) {
  const { scan, saving, update } = state
  const settings = scan?.settings
  const [prepare, setPrepare] = useState(!!settings?.prepare_setup)
  const choice = useReviewModel(token, project, settings ? { enabled: true, ...settings } : { enabled: false }, undefined, true)
  const { connection, model, loading, configError } = choice
  const ready = connection && connection.mode !== 'byok' && model && !loading && !configError
  async function save() {
    if (!ready || !connection || connection.mode === 'byok') return
    if (await update({
      model, provider: connection.provider, credential_mode: connection.mode, chatgpt_profile_id: connection.profileID,
      prepare_setup: prepare,
    })) close()
  }
  return <div className="discovery-config">
    <div className="screen-model">
      <ReviewModelFields choice={choice} disabled={saving} />
    </div>
    <label className="setup-preference">
      <input type="checkbox" disabled={saving} checked={prepare} onChange={e => setPrepare(e.target.checked)} />
      <span><strong>Prepare missing setup after each scan</strong>
        <span>Future scans will use additional model requests to work through gaps in the background. You still approve every run.</span>
      </span>
    </label>
    {connection && <div className="discovery-privacy">
      <ShieldCheck size={18} aria-hidden="true" />
      <p>For this project, share file names, selected code, the app address, setup details, saved browser observations and prior check summaries with{' '}
        <strong>{providerName(connection.provider)}{connection.mode === 'chatgpt' && ' through ChatGPT'}</strong>.
        This includes repositories you add later. Each scan uses your {connection.mode === 'managed' ? 'workspace allowance' : 'plan'}.
        You decide what to save and run.</p>
    </div>}
    {configError && <a className="link-button" href={'#/settings?project=' + project + '&tab=AI+connections'}>Open AI connections</a>}
    <div className="journey-actions">
      <button type="button" className="button button-primary" disabled={!ready || saving} onClick={() => void save()}>
        {saving && <LoaderCircle className="spin" size={16} />}
        {settings ? 'Save discovery settings' : 'Turn on discovery'}
      </button>
      <button type="button" className="link-button" onClick={close} disabled={saving}>Cancel</button>
    </div>
  </div>
}

function RepositoryProgress({ sources }: { sources: NonNullable<JourneyDiscovery['sources']> }) {
  return <ul className="discovery-stages" aria-label="Repository progress">
    {sources.map(source => {
      const { status, batches, batches_read, files } = source
      const caption = status === 'unavailable' ? 'Couldn’t read this repository' :
        status === 'no_files' ? 'No files selected' : status === 'saved' ? 'Used saved files' :
        status === 'live' ? 'Source review complete' : batches_read + ' of ' + batches + ' batches read'
      return <li key={source.repository}>
        <strong>{source.repository}</strong>
        <span>{source.role} · {files} {files === 1 ? 'file' : 'files'} inspected</span>
        <span>{caption}</span>
        {batches > 0 && <progress aria-label={source.repository + ' batches read'} max={batches} value={batches_read} />}
      </li>
    })}
  </ul>
}

export function DiscoverySettings({ token, project, state, compact = false }: {
  token: string; project: string; state: DiscoveryState; compact?: boolean
}) {
  const [editing, setEditing] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const editor = useId()
  const toggle = useRef<HTMLButtonElement>(null)
  const { scan, pending, saving, update, error, refresh } = state
  const enabled = !!scan?.settings
  function close() {
    setEditing(false)
    setConfirm(false)
    requestAnimationFrame(() => toggle.current?.focus())
  }
  if (!scan && !error) return <p role="status">Checking journey discovery…</p>
  return <section className="discovery-settings flow-card" aria-label="Automatic journey discovery"
    onKeyDown={event => { if (event.key === 'Escape' && !saving) close() }}>
    <div className="discovery-setting-row">
      <span className="discovery-mark" aria-hidden="true">{pending ? <LoaderCircle className="spin" /> : <GitBranch />}</span>
      <div>
        <h3>Automatic journey discovery {enabled && <span className="discovery-on">On</span>}</h3>
        <p>{enabled ? 'QA Agent looks for journeys when you connect a repository or update its revision.' :
          'Get suggested journeys when you connect or update repositories. Review them in Coverage before running any checks.'}</p>
        {enabled && <p className="discovery-model">{scan?.settings?.model}
          {scan?.completed_at && ' · Last scan ' + formatDate(scan.completed_at)}</p>}
        {scan?.settings?.prepare_setup && <p className="discovery-model">Automatic setup is on</p>}
        {scan?.setup ? <p role="status" className="discovery-progress">
          {preparationTitle(scan.setup)} · {scan.setup.finished} of {scan.setup.total} reviewed
        </p> : pending && <p role="status" className="discovery-progress">{scan?.progress || 'Queued for discovery…'}</p>}
        {scan?.status === 'waiting' && <p role="status">Ready for your first repository.</p>}
      </div>
      {scan && !confirm && <div className="discovery-setting-actions">
        {compact && enabled && scan.status !== 'waiting' && <a className="button button-outline" href={discoveryURL(project)}>
          {pending ? 'View progress' : scan.status === 'failed' ? 'View details' : 'View journeys'} <ArrowRight size={15} />
        </a>}
        <button type="button" ref={toggle} className={enabled ? 'link-button' : 'button button-primary'}
          aria-expanded={editing} aria-controls={editor} disabled={saving}
          onClick={() => setEditing(!editing)}>{editing ? 'Close' : enabled ? 'Manage' : 'Set up discovery'}</button>
      </div>}
    </div>
    {!compact && !!scan?.sources?.length && <RepositoryProgress sources={scan.sources} />}
    <div id={editor}>
      {editing && !confirm && <>
        <ModelSetup token={token} project={project} state={state} close={close} />
        {enabled && <button type="button" className="link-button discovery-turn-off" disabled={saving} onClick={() => setConfirm(true)}>
          Turn off discovery
        </button>}
      </>}
      {confirm && <div className="discovery-config">
        <p>Stop future scans and remove unsaved suggestions? Your saved journeys, plans and results will stay. A model request already sent may finish.</p>
        <div className="journey-actions">
          <button type="button" className="button button-outline" disabled={saving} onClick={async () => {
            if (await update('off')) close()
          }}>Turn off discovery</button>
          <button type="button" className="link-button" disabled={saving} onClick={close}>Keep discovery on</button>
        </div>
      </div>}
    </div>
    {scan?.status === 'failed' && <div className="discovery-problem">
      <p role="alert">{scan.progress || 'The scan couldn’t finish.'}</p>
      <button type="button" className="button button-outline" disabled={saving} onClick={() => void update('rescan')}>
        <RefreshCw size={15} /> Retry scan
      </button>
    </div>}
    {error && <p className="discovery-error" role="alert">{error} <button className="link-button" onClick={refresh}>Refresh</button></p>}
  </section>
}
