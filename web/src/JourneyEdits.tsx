import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ArrowRight, Check, History, MessageSquareText, Pencil, Play, Plus, RotateCcw, Trash2, X } from 'lucide-react'
import {
  api, ApiError, formatDate, newRequestID, type EditReceipt, type EditRequest, type JourneyChanges, type JourneyCheck,
  type JourneyEdit, type JourneyHistory, type JourneyVersion, type RunMode,
} from './api'
import { checkCount, errorText, scenarioInput } from './workspace'
import JourneyDiff, { JourneySteps } from './JourneyDiff'
import ScenarioEditor from './ScenarioEditor'
import PlanEvidence from './PlanEvidence'
import type { AiProposalResponse } from './api'

type Shared = {
  token: string
  projectId: string
  onOpenRun: (id: string) => void
  onChanged: () => void
  onEdit: (request: EditRequest, name: string, prompt?: string) => void
  onDraftState?: (draft: JourneyEdit) => void
}

function Dialog({ title, children, onClose, busy = false }: {
  title: string; children: ReactNode; onClose: () => void; busy?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return createPortal(<dialog ref={ref} className="je-dialog" aria-label={title} onCancel={event => {
    event.preventDefault()
    if (!busy) onClose()
  }}>
    <header><h2>{title}</h2><button type="button" className="icon-button" disabled={busy} aria-label={'Close ' + title} onClick={onClose}><X size={19}/></button></header>
    <div className="je-content">{children}</div>
  </dialog>, document.body)
}

type ManualInput = {token: string; projectId: string; journeyId: string; base: string; checks: JourneyCheck[]; parent?: string}

function ManualEdit({ token, projectId, journeyId, base, checks, parent, onReady, onClose }: ManualInput & {
  onReady: (edit: JourneyEdit) => void; onClose: () => void
}) {
  const [items, setItems] = useState(checks)
  const [editing, setEditing] = useState<number | null>(null)
  const [summary, setSummary] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const request = useRef(newRequestID())
  const dirty = items !== checks
  function change(next: JourneyCheck[]) {
    setItems(next)
    request.current = newRequestID()
    setError('')
  }
  async function review() {
    setBusy(true)
    setError('')
    try {
      const draft = await api<JourneyEdit>(token, '/api/projects/' + projectId + '/journeys/' + journeyId + '/edits', {
        method: 'POST', body: JSON.stringify({
          request_id: request.current, base, parent, checks: items, summary: summary.trim() || 'Manually updated journey checks',
        })
      })
      onReady(draft)
    } catch (err) { setError(errorText(err)); setBusy(false) }
  }
  if (editing !== null) {
    return <Dialog title="Edit check" onClose={() => setEditing(null)}>
      <ScenarioEditor source="proposal" initial={items[editing] ? scenarioInput(items[editing]) : null}
        token={token} projectId={projectId} onClose={() => setEditing(null)} onSaved={() => {}}
        onDraft={input => {
          const next = items.slice()
          next[editing] = {...input, key: items[editing]?.key ?? ''}
          change(next)
        }}/>
    </Dialog>
  }
  return <Dialog title="Edit checks manually" onClose={onClose} busy={busy}>
    <p>You’ll review all changes together before saving a new version.</p>
    {items.map((check, i) => <div key={i} className="je-row">
      <div><strong>{i + 1}. {check.name}</strong><p>{check.expected_outcome}</p></div>
      <button className="link-button" disabled={busy} onClick={() => setEditing(i)}><Pencil size={14}/> Edit</button>
      <button className="icon-button" disabled={busy || items.length === 1} aria-label={'Remove ' + check.name}
        onClick={() => change(items.filter((_, j) => i !== j))}><Trash2 size={16}/></button>
    </div>)}
    <div className="je-actions">
      <button className="link-button" disabled={busy || items.length >= 50} onClick={() => setEditing(items.length)}><Plus size={15}/> Add a check</button>
      {dirty && <button className="link-button" disabled={busy} onClick={() => change(checks)}>Undo all changes</button>}
    </div>
    <label className="je-summary">Change summary <small>(optional)</small>
      <input value={summary} disabled={busy} maxLength={240} placeholder="What changed in this version?" onChange={e => {
        setSummary(e.target.value)
        request.current = newRequestID()
      }}/>
    </label>
    {error && <p role="alert">{error}</p>}
    <div className="je-actions">
      <button className="button button-primary" onClick={review} disabled={!dirty || busy}>Review changes <ArrowRight size={15}/></button>
      <button className="button button-ghost" disabled={busy} onClick={onClose}>Cancel</button>
    </div>
  </Dialog>
}

function Review({ edit, onUpdate, onEdit, token, projectId, onChanged, onOpenRun, onDraftState }: Shared & {
  edit: JourneyEdit; onUpdate: (edit: JourneyEdit) => void
}) {
  const [reviewed, setReviewed] = useState(false)
  const [mode, setMode] = useState<RunMode>('advisory')
  const [manual, setManual] = useState(false)
  const [discarding, setDiscarding] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const {document: doc, changes, state} = edit
  useEffect(() => { onDraftState?.(edit) }, [edit, onDraftState])
  const {before, checks} = doc
  const needsReview = changes.changed_assertions + changes.removed_assertions > 0
  const disabled = busy || edit.stale || (needsReview && !reviewed)
  async function openRevision() {
    setBusy(true)
    try {
      onUpdate(await api<JourneyEdit>(token, '/api/projects/' + projectId + '/journey-edits/' + edit.revised_by))
    } catch (err) { setError(errorText(err)) }
    finally { setBusy(false) }
  }
  async function decide(action: 'approve' | 'discard', run = false) {
    setBusy(true)
    setError('')
    try {
      const result = await api<JourneyEdit>(token, '/api/projects/' + projectId + '/journey-edits/' + edit.id + '/' + action, {
        method: 'POST', body: JSON.stringify(action === 'discard' ? {} : {reviewed_assertions: reviewed, run, mode}),
      })
      onUpdate(result)
      onChanged()
      if (result.run_id) onOpenRun(result.run_id)
    } catch (err) {
      setError(errorText(err))
      if (err instanceof ApiError && err.status === 409) {
        try {
          const current = await api<JourneyEdit>(token, '/api/projects/' + projectId + '/journey-edits/' + edit.id)
          onUpdate(current)
          if (current.stale || current.state !== 'draft') setError('')
        } catch (refreshError) { setError(errorText(refreshError)) }
      }
    }
    finally { setBusy(false) }
  }
  const diff = <>
    <JourneyDiff before={before.checks} after={checks} changes={changes} journeyName={state === 'draft' ? doc.name : undefined}/>
    <JourneySteps checks={checks} title={state === 'approved' ? 'Saved journey' : 'Full proposed journey'}/>
  </>
  if (state !== 'draft') return <div className="je-saved" role="status">
    <strong>{state === 'approved' ? 'Version ' + edit.version + ' saved' : state === 'discarded' ? 'Draft discarded' : 'Replaced by a newer draft'} · {doc.name}</strong>
    <div className="je-actions">
      {edit.revised_by && <button className="link-button" disabled={busy} onClick={openRevision}>Open revision <ArrowRight size={14}/></button>}
      {edit.run_id && <button className="link-button" onClick={() => onOpenRun(edit.run_id!)}>View run <ArrowRight size={14}/></button>}
      <a className="link-button" href={'#/coverage?project=' + projectId + '&journey=' + edit.journey_id}>View journey in Coverage</a>
    </div>
    {error && <p role="alert">{error}</p>}
    <details><summary>View changes</summary>{diff}</details>
  </div>
  return <section className="je-review" aria-label="Review journey changes">
    <div className="je-heading">
      <small>{before.number ? 'Version ' + before.number + ' → Draft' : 'First draft'}</small>
      <h3>{doc.name}</h3>
      <p>{doc.summary}</p>
    </div>
    {diff}
    {edit.stale && <div role="status" className="je-stale">
      The saved journey has changed since this draft was made. Review the latest version before editing again.
      <button className="link-button" onClick={() => onEdit({journey_id: edit.journey_id}, doc.name)}>Edit latest version <ArrowRight size={14}/></button>
    </div>}
    {!edit.stale && needsReview && <label className="je-confirm">
      <input type="checkbox" checked={reviewed} disabled={busy} onChange={e => setReviewed(e.target.checked)}/>
      <span>I reviewed the {[changes.changed_assertions && changes.changed_assertions + ' changed', changes.removed_assertions && changes.removed_assertions + ' removed'].filter(Boolean).join(' and ')} {changes.changed_assertions + changes.removed_assertions === 1 ? 'assertion' : 'assertions'}.</span>
    </label>}
    {!edit.stale && <div className="je-target">
      <span>{checkCount(checks.length)} · {edit.target}</span>
      <select value={mode} disabled={busy} aria-label="Run policy" onChange={e => setMode(e.target.value as RunMode)}>
        <option value="advisory">Report findings</option>
        <option value="blocking">Block release on failure</option>
      </select>
    </div>}
    {error && <p role="alert">{error}</p>}
    {discarding ? <div className="je-actions">
      <strong>Discard this draft?</strong>
      <button className="button button-outline" disabled={busy} onClick={() => decide('discard')}>Discard draft</button>
      <button className="link-button" disabled={busy} onClick={() => setDiscarding(false)}>Keep editing</button>
    </div> : <>
      {!edit.stale && <div className="je-actions">
        <button className="button button-primary" disabled={disabled} onClick={() => decide('approve')}><Check size={16}/>Approve &amp; save</button>
        <button className="button button-outline" disabled={disabled} onClick={() => decide('approve', true)}><Play size={15}/>Approve &amp; run</button>
      </div>}
      <div className="je-actions">
        {!edit.stale && <button className="link-button" disabled={busy} onClick={() => onEdit({journey_id:edit.journey_id, parent:edit.id}, doc.name)}><MessageSquareText size={15}/>Request changes</button>}
        {!edit.stale && <button className="link-button" disabled={busy} onClick={() => setManual(true)}><Pencil size={14}/>Edit manually</button>}
        <button className="link-button je-discard" disabled={busy} onClick={() => setDiscarding(true)}>Discard</button>
      </div>
    </>}
    {manual && <ManualEdit token={token} projectId={projectId} journeyId={edit.journey_id} base={doc.base} checks={checks} parent={edit.id}
      onClose={() => setManual(false)} onReady={next => { setManual(false); onUpdate(next); onChanged() }}/>}
  </section>
}

function SavedDraft({ id, revision, ...props }: Shared & {id: string; revision: number}) {
  const [edit, setEdit] = useState<JourneyEdit>()
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const {token, projectId} = props
  const draftId = edit?.id ?? id
  useEffect(() => {
    const controller = new AbortController()
    void api<JourneyEdit>(token, '/api/projects/' + projectId + '/journey-edits/' + draftId, {signal: controller.signal})
      .then(value => { if (!controller.signal.aborted) { setEdit(value); setError('') } })
      .catch(err => { if (!controller.signal.aborted) setError(errorText(err)) })
    return () => controller.abort()
  }, [token, projectId, draftId, revision, retry])
  if (error) return <p role="alert">{error} <button className="link-button" onClick={() => setRetry(retry + 1)}>Try again</button></p>
  if (!edit) return <p role="status">Loading changes…</p>
  return <Review {...props} key={edit.id} edit={edit} onUpdate={setEdit}/>
}

export function JourneyEditReply({ receipt, turnId, prompt, revision, proposal, ...props }: Shared & {
  receipt: EditReceipt; turnId: string; prompt: string; revision: number; proposal: AiProposalResponse
}) {
  const [filter, setFilter] = useState('')
  const [attached, setAttached] = useState(receipt.draft_id)
  const choices = receipt.choices?.filter(c => c.name.toLowerCase().includes(filter.trim().toLowerCase()))
  return <div className="je-reply">
    {attached ? <SavedDraft {...props} id={attached} revision={revision} key={attached}/>
      : receipt.choices?.length ? <div className="je-choices">
        {receipt.choices.length > 6 && <input type="search" aria-label="Find a journey" placeholder="Find a journey" value={filter} onChange={e => setFilter(e.target.value)}/>}
        {choices?.map(c => <button key={c.item} onClick={() => props.onEdit({journey_id:c.item, reply_to:turnId}, c.name, prompt)}>{c.name}<ArrowRight size={16}/></button>)}
        {!choices?.length && <p>No matching journeys.</p>}
      </div> : receipt.journey_id && <button className="link-button" onClick={() => props.onEdit({
        journey_id: receipt.journey_id, parent: receipt.parent, reply_to: turnId
      }, receipt.name ?? '')}>Reply about this journey <ArrowRight size={15}/></button>}
    {receipt.parent && !attached && <button className="link-button" onClick={() => setAttached(receipt.parent)}>View draft</button>}
    {receipt.journey_id && <VersionHistory {...props} journeyId={receipt.journey_id}/>}
    {receipt.tools?.length > 0 && <details className="je-sources"><summary>How QA Agent handled this request</summary>
      <ol>{receipt.tools.map((tool, i) => <li key={i}>{({
        find_journey:'Matched saved journeys', get_journey:'Read journey steps', search_repositories:'Searched project repositories',
        get_test_setup:'Checked available setup', get_previous_runs:'Looked up earlier tests',
        propose_journey_edit:'Proposed changes', ask_user:'Asked for clarification'
      } as Record<string,string>)[tool] || tool}</li>)}</ol>
      {receipt.journey_id && proposal.evidence && <PlanEvidence proposal={proposal}/>}
    </details>}
  </div>
}

type Comparison = {before: JourneyVersion; after: JourneyVersion; changes: JourneyChanges}

function HistoryPanel({ journeyId, onClose, startManual, ...props }: Shared & {journeyId: string; startManual: boolean; onClose: () => void}) {
  const {token, projectId, onChanged} = props
  const [history, setHistory] = useState<JourneyHistory>()
  const [edit, setEdit] = useState<JourneyEdit>()
  const [manual, setManual] = useState(startManual)
  const [compare, setCompare] = useState<Comparison>()
  const [from, setFrom] = useState(0)
  const [to, setTo] = useState(0)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [revision, setRevision] = useState(0)
  const root = '/api/projects/' + projectId
  const path = root + '/journeys/' + journeyId
  const restoreRequest = useRef({version:0, id:''})
  useEffect(() => {
    const abort = new AbortController()
    void api<JourneyHistory>(token, path + '/versions', {signal:abort.signal}).then(h => {
      if (abort.signal.aborted) return
      setHistory(h)
      setTo(h.current.number)
      setFrom(h.versions[1]?.number ?? 0)
      setError('')
    }).catch(err => { if (!abort.signal.aborted) setError(errorText(err)) })
    return () => abort.abort()
  }, [token, path, revision])
  async function loadDraft(id: string) {
    setError('')
    setBusy(true)
    try { setEdit(await api<JourneyEdit>(token, root + '/journey-edits/' + id)) }
    catch (err) { setError(errorText(err)) }
    finally { setBusy(false) }
  }
  async function compareVersions() {
    setBusy(true)
    setError('')
    try { setCompare(await api<Comparison>(token, path + '/compare?from=' + from + '&to=' + to)) }
    catch (err) { setError(errorText(err)) }
    finally { setBusy(false) }
  }
  async function restore(version: number) {
    setBusy(true)
    setError('')
    if (restoreRequest.current.version !== version) restoreRequest.current = {version, id:newRequestID()}
    try {
      const next = await api<JourneyEdit>(token, path + '/edits', {
        method: 'POST', body: JSON.stringify({request_id:restoreRequest.current.id, base:history?.base, restore:version})
      })
      restoreRequest.current = {version:0,id:''}
      setEdit(next)
      onChanged()
    } catch (err) { setError(errorText(err)) }
    finally { setBusy(false) }
  }
  function back() {
    setEdit(undefined)
    setCompare(undefined)
    setError('')
    setHistory(undefined)
    setRevision(v => v + 1)
  }
  if (edit || compare) return <Dialog title={edit ? 'Journey changes' : 'Compare versions'} onClose={onClose}>
    <button className="link-button je-back" onClick={back}>← Version history</button>
    {edit && <Review {...props} key={edit.id} edit={edit} onUpdate={setEdit}/>}
    {compare && <>
      <h3>Version {compare.before.number} → Version {compare.after.number}</h3>
      <JourneyDiff before={compare.before.checks} after={compare.after.checks} changes={compare.changes}/>
      {[compare.before,compare.after].map(v => <JourneySteps key={v.number} title={'Version ' + v.number} checks={v.checks}/>)}
    </>}
  </Dialog>
  return <Dialog title="Version history" onClose={onClose} busy={busy}>
    {error && <p role="alert">{error} <button className="link-button" onClick={back}>Reload history</button></p>}
    {!history && !error && <p role="status">Loading journey…</p>}
    {history && <>
      <div className="je-heading">
        <small>{history.current.number ? 'Current · Version ' + history.current.number : 'No approved version yet'}</small>
        <h3>{history.name}</h3><p>{checkCount(history.current.checks.length)} · {history.target}</p>
      </div>
      {!!history.current.checks.length && <JourneySteps checks={history.current.checks} title="Current checks"/>}
      <div className="je-actions">
        <button className="button button-primary" disabled={busy} onClick={() => props.onEdit({journey_id:journeyId}, history.name)}><MessageSquareText size={16}/> Edit in chat</button>
        <button className="button button-outline" disabled={busy} onClick={() => setManual(true)}><Pencil size={14}/> Edit manually</button>
      </div>
      {!!history.drafts.length && <section className="je-history"><h3>Pending review</h3>
        {history.drafts.map(d => <div className="je-row" key={d.id}>
          <div><strong>{d.summary}</strong><small>{formatDate(d.created_at)}</small></div>
          <button className="link-button" disabled={busy} onClick={() => loadDraft(d.id)}>Review draft <ArrowRight size={15}/></button>
        </div>)}
      </section>}
      {!!history.versions.length && <section className="je-history"><h3>Saved versions</h3>
        {history.versions.length > 1 && <div className="je-actions je-compare">
          <label>From <select aria-label="Compare from" value={from} disabled={busy} onChange={e => setFrom(+e.target.value)}>
            {history.versions.map(v => <option key={v.number} value={v.number}>Version {v.number}</option>)}
          </select></label>
          <label>To <select aria-label="Compare to" value={to} disabled={busy} onChange={e => setTo(+e.target.value)}>
            {history.versions.map(v => <option key={v.number} value={v.number}>Version {v.number}</option>)}
          </select></label>
          <button className="link-button" disabled={from === to || busy} onClick={compareVersions}>Compare <ArrowRight size={14}/></button>
        </div>}
        {history.versions.map(v => <div className="je-row" key={v.number}>
          <div><strong>Version {v.number}{v.number === history.current.number ? ' · Current' : ''}</strong>
            <p>{v.summary}</p><small>{formatDate(v.created_at)}</small></div>
          {v.number !== history.current.number && <button className="link-button" disabled={busy}
            onClick={() => restore(v.number)}><RotateCcw size={14}/> Review restore</button>}
        </div>)}
        {history.versions.length > 1 && <p>Restoring creates a draft. Once approved, it becomes a new version and keeps earlier results intact.</p>}
      </section>}
      {manual && <ManualEdit token={token} projectId={projectId} journeyId={journeyId} base={history.base} checks={history.current.checks}
        onClose={() => startManual ? onClose() : setManual(false)} onReady={d => {setManual(false); setEdit(d); onChanged()}}/>}
    </>}
  </Dialog>
}

export function VersionHistory({ journeyId, pending, manualAction, ...props }: Shared & {journeyId: string; pending?: number; manualAction?: boolean}) {
  const [open, setOpen] = useState<'history' | 'manual' | null>(null)
  return <>
    {manualAction && <button type="button" className="link-button" onClick={() => setOpen('manual')}><Pencil size={14}/> Edit manually</button>}
    <button type="button" className="link-button je-history-button" onClick={() => setOpen('history')}><History size={15}/>
      Version history{pending ? ' · ' + pending + ' pending' : ''}
    </button>
    {open && <HistoryPanel {...props} startManual={open === 'manual'} journeyId={journeyId} onClose={() => setOpen(null)}
      onEdit={(...args) => {setOpen(null); props.onEdit(...args)}}
      onOpenRun={id => {setOpen(null); props.onOpenRun(id)}}/>}
  </>
}
