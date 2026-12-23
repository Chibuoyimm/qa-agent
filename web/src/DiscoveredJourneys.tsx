import { useEffect, useRef, useState } from 'react'
import {
  ArrowRight, Bookmark, BookmarkCheck, ChevronDown, CircleCheck, GitBranch, ListChecks, LoaderCircle,
  RefreshCw, Search, Settings2, SlidersHorizontal, X,
} from 'lucide-react'
import { api, ApiError, formatDate, type CoverageData } from './api'
import { discoveryItems, isTracked, type DiscoveredJourney } from './journeyDiscovery'
import { DiscoverySettings, type useJourneyDiscovery } from './DiscoverySettings'
import { PreparationPanel, type ResultFilter } from './PreparationPanel'
import { EvidenceFiles } from './WholeAppReview'
import { accountSummary, profileID, TemporaryAccounts, useTestProfiles } from './TemporaryAccounts'
import { errorText, matchesJourney, stepLabel } from './workspace'

type Props = {
  token: string
  project: string
  data: CoverageData
  state: ReturnType<typeof useJourneyDiscovery>
  onChanged: () => void
}

type Review = { task_id: string; turn_id: string; journey_id?: string }
type Action = 'review' | 'save' | 'prepare'
type Filter = 'All' | 'Ready for review' | 'Needs setup' | 'Already tracked'

function JourneyDetails({ item, retry, disabled }: { item: DiscoveredJourney; retry?: () => void; disabled: boolean }) {
  return <div className="suggestion-body">
    <h4>Expected outcome</h4>
    <p>{item.outcome}</p>
    {item.preparation && <>
      <h4>What QA Agent found</h4>
      {item.preparation.retry_problem && <p role="note"><strong>Showing the earlier {item.preparation.status === 'partial' ? 'partial check' : 'draft'}.</strong> {item.preparation.retry_problem}</p>}
      <p>{item.preparation.summary}</p>
      {!!item.preparation.answered?.length && <>
        <h4>Earlier questions covered by this outcome</h4>
        <ul>{item.preparation.answered.map((question,i) => <li key={i}>{question}</li>)}</ul>
        <p>Check the proposed outcome before approving.</p>
      </>}
    </>}
    {item.preparation?.status === 'partial' && item.preparation.check && <div className="partial-scope">
      <h4>Partial check · {item.preparation.check.name}</h4>
      <p>{item.preparation.check.expected_outcome}</p>
      {item.preparation.adapted && <p>Uses the setup from “{item.preparation.adapted.from_check}”.</p>}
      <details>
        <summary>{item.preparation.check.steps.length} test steps</summary>
        <ol>{item.preparation.check.steps.map((step,i) => <li key={i}>{stepLabel(step)}</li>)}</ol>
      </details>
    </div>}
    {item.missing.length > 0 && <>
      <h4>What’s missing</h4>
      <ul>{item.missing.map((line,i) => <li key={i}>{line}</li>)}</ul>
      {retry && <button className="link-button" disabled={disabled} type="button" onClick={retry}>
        <RefreshCw size={14} /> Retry setup for this journey
      </button>}
    </>}
    {retry && item.preparation?.status === 'ready' && !item.reused && <div>
      <button type="button" className="link-button" disabled={disabled} onClick={retry}>
        <RefreshCw size={14} /> Refresh setup for this journey
      </button>
      <p>Uses the model to draft the same outcome again. Saved journeys and earlier reviews stay unchanged.</p>
    </div>}
    {item.adapted && <p>Uses the setup from “{item.adapted}”.</p>}
    {item.savedDiffers && <div className="discovery-comparison">
      <h4>Your saved version</h4>
      <p>{item.tracked?.saved_plan?.expected_outcome}</p>
      <p>This suggestion differs from the saved journey. Reviewing it keeps your saved version intact.</p>
    </div>}
    {item.steps.length > 0 && <details>
      <summary>{item.steps.length} test steps</summary>
      <ol>{item.steps.map((step,i) => <li key={i}>{stepLabel(step)}</li>)}</ol>
    </details>}
    <details>
      <summary>Source evidence</summary>
      {item.evidence.map(({source,paths}) => <div key={source.source_id} className="suggestion-files">
        <strong>{source.repository}</strong> · {source.role} · <code>{source.commit_sha.slice(0, 10)}</code>
        <p><EvidenceFiles source={source} paths={paths} /></p>
      </div>)}
    </details>
  </div>
}

export default function DiscoveredJourneys({ token, project, data, state, onChanged }: Props) {
  const { scan, pending, saving, error, update, refresh } = state
  const [filter, setFilter] = useState<Filter>('All')
  const [result, setResult] = useState<ResultFilter>()
  const [search, setSearch] = useState('')
  const [selection, setSelection] = useState<string[] | null>(null)
  const installed = useTestProfiles(token, project, scan?.status === 'ready')
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState('')
  const [problem, setProblem] = useState('')
  const [saved, setSaved] = useState<Record<string,string>>({})
  const request = useRef<AbortController | null>(null)
  const receipt = useRef<HTMLDivElement>(null)
  useEffect(() => () => request.current?.abort(), [])

  const repoHref = '#/settings?project=' + project + '&tab=Repositories'
  const plan = scan?.proposal?.whole_app
  if (!scan || scan.status !== 'ready' || !plan) return <>
    <DiscoverySettings token={token} project={project} state={state} />
    {pending && <p className="muted">You can leave this page. Suggestions will appear here when the scan finishes.</p>}
    <a className="link-button" href={repoHref}>Manage repositories <ArrowRight size={15} /></a>
  </>

  const items = discoveryItems(scan, data)
  const ready = items.filter(item => item.steps.length)
  const approvedCount = ready.filter(item => item.reused).length
  const needsSetup = items.filter(item => item.missing.length)
  const tracked = items.filter(isTracked)
  const filters: [Filter, DiscoveredJourney[]][] = [
    ['All', items], ['Ready for review', ready], ['Needs setup', needsSetup], ['Already tracked', tracked],
  ]
  const group = result ? items.filter(item => item.preparation?.status === result) : filters.find(([name]) => name === filter)![1]
  const visible = group.filter(item => !search.trim() || matchesJourney(search, [
    item.name, item.outcome, ...item.missing, item.preparation?.summary ?? '', item.preparation?.check?.name ?? '',
    ...item.evidence.flatMap(e => e.aliases),
  ]))
  const files = plan.sources.reduce((sum,s) => sum + s.paths.length, 0)
  const excluded = plan.sources.reduce((sum,s) => sum + (s.excluded_content ?? 0), 0)
  const limited = plan.sources.some(s => s.status !== 'live')
  const questions = scan.proposal?.questions ?? []
  const version = scan.version

  async function retrySetup(item: string | string[]) {
    const action = Array.isArray(item) ? 'retry_selected' : item.startsWith('ready:') ? 'refresh_draft' : 'retry_one'
    if (await update(action, item)) {
      setSelection(null)
      setSearch('')
      setResult(undefined)
      setFilter('All')
      receipt.current?.scrollIntoView({ block: 'center' })
    }
  }

  async function open(action: Action, item?: Pick<DiscoveredJourney, 'item' | 'name'>) {
    if (request.current || !version) return
    const abort = new AbortController()
    request.current = abort
    setBusy(action + (item?.item ?? ''))
    setProblem('')
    setNotice('')
    try {
      const review = await api<Review>(token, '/api/projects/' + project + '/journey-discovery/review', {
        method: 'POST', signal: abort.signal,
        body: JSON.stringify({ version, item: item?.item, save: action !== 'review' }),
      })
      if (abort.signal.aborted) return
      onChanged()
      if (action === 'review') {
        location.hash = '/test?project=' + project + '&task=' + review.task_id + '&plan=' + review.turn_id
      } else if (item && review.journey_id) {
        const journeyID = review.journey_id
        setSaved(prior => ({ ...prior, [item.item]: journeyID }))
        setNotice('Saved “' + item.name + '” to Tracked journeys.')
        if (action === 'prepare') location.hash = '/test?project=' + project + '&journey=' + review.journey_id
      }
    } catch (err) {
      if (abort.signal.aborted) return
      if (err instanceof ApiError && err.status === 409) {
        setProblem('The suggestions or saved journeys have changed. Check the latest version before continuing.')
        refresh()
        onChanged()
      } else setProblem(errorText(err))
    } finally {
      request.current = null
      if (!abort.signal.aborted) setBusy('')
    }
  }

  return <section className="discovery-library" aria-label="Journeys from repositories">
    <div className="discovery-receipt flow-card">
      <div className="discovery-origin">
        <div>
          <h2>{items.length === 1 ? '1 journey found' : items.length + ' journeys found'}</h2>
          <p>{scan.setup && 'Current plan · '}{ready.length} ready for review{approvedCount > 0 && ' (' + approvedCount + ' previously approved)'}
            {' · '}{needsSetup.length} {needsSetup.length === 1 ? 'needs' : 'need'} setup</p>
        </div>
        {items.length > 0 && <button className="button button-primary" disabled={!!busy || saving} onClick={() => void open('review')}>
          {busy === 'review' ? <LoaderCircle size={17} className="spin" /> : <ListChecks size={17} />}
          {scan.task_id ? 'Open' : 'Review'} {scan.setup ? 'current' : 'full'} plan
        </button>}
      </div>
      <div className="discovery-metadata">
        <details>
          <summary><GitBranch size={15} /><span>{plan.sources.length} {plan.sources.length === 1 ? 'repository' : 'repositories'} · {files} {files === 1 ? 'file' : 'files'} inspected
            {excluded > 0 && ' · ' + excluded + ' excluded'}</span><ChevronDown size={15} /></summary>
          {plan.sources.map(source => <div key={source.source_id} className="discovery-source">
            <strong>{source.repository}</strong> · {source.role} · {source.ref}
            {source.commit_sha && <> · <code>{source.commit_sha.slice(0, 10)}</code></>}
            <p>{source.paths.length} {source.paths.length === 1 ? 'file' : 'files'} inspected{source.eligible_files ? ' from ' + source.eligible_files + ' eligible files' : ''}. {source.note}</p>
          </div>)}
        </details>
        <span>{scan.settings?.model}{scan.completed_at && ' · ' + formatDate(scan.completed_at)}</span>
        <div className="discovery-tools">
          <button className="link-button" disabled={saving || !!busy || pending} onClick={() => void update('rescan')}><RefreshCw size={14} /> Scan again</button>
          <a className="link-button" href={repoHref}><Settings2 size={15} /> Settings</a>
        </div>
      </div>
      {limited && <p className="discovery-limited">Some repositories had no live files to inspect. Expand the repository details to see which sources were used.</p>}
      {questions.length > 0 && <details className="discovery-questions">
        <summary>{questions.length} {questions.length === 1 ? 'question' : 'questions'} for the full plan</summary>
        <ul>{questions.map((question, i) => <li key={i}>{question}</li>)}</ul>
        {items.length > 0 && <button className="link-button" disabled={!!busy || saving} onClick={() => void open('review')}>Answer in the full plan <ArrowRight size={14} /></button>}
      </details>}
      <div ref={receipt}>
        <PreparationPanel state={state} locked={!!busy} filter={result} onFilter={next => {
          setSelection(null)
          setResult(next)
          setFilter('All')
          setSearch('')
        }} />
      </div>
    </div>
    {items.length > 0 && <div className="discovery-toolbar">
      {selection === null && <div className="flow-tabs" role="group" aria-label="Filter discovered journeys">
        {filters.map(([name]) => <button key={name} type="button" aria-pressed={!result && filter===name} className={!result && filter===name?'active':''}
          onClick={() => { setFilter(name); setResult(undefined) }}>{name}</button>)}
      </div>}
      {selection === null && <label className="discovery-filter"><SlidersHorizontal size={16} />
        <select value={result ? '' : filter} aria-label="Filter discovered journeys" onChange={e => {
          setFilter(e.target.value as Filter)
          setResult(undefined)
        }}>
          {result && <option disabled value="">Setup result</option>}
          {filters.map(([name]) => <option key={name}>{name}</option>)}
        </select>
      </label>}
      {selection !== null && <div className="setup-selection">
        <button type="button" className="button button-primary" disabled={!!busy || saving || !selection.length || !!scan.setup}
          onClick={() => void retrySetup(selection)}>Retry setup{selection.length ? ' for ' + selection.length : ''}</button>
        <button type="button" className="link-button" onClick={() => setSelection(null)}>Cancel</button>
      </div>}
      {selection === null && !!plan.preparation && !scan.setup && needsSetup.length > 1 &&
        <button type="button" className="link-button" disabled={!!busy || saving}
          onClick={() => { setFilter('Needs setup'); setResult(undefined); setSelection([]) }}>
          <ListChecks size={16} /> Choose journeys to retry
        </button>}
      <div className="discovery-search"><Search size={16} />
        <input aria-label="Search discovered journeys" placeholder="Search journeys" type="search" value={search} onChange={e => setSearch(e.target.value)} />
      </div>
    </div>}
    {(problem || error) && <p role="alert" className="discovery-error">{problem || error}{' '}
      <button type="button" className="link-button" disabled={saving || !!busy} onClick={() => { setProblem(''); refresh() }}>Refresh</button>
    </p>}
    <div role="status" className="visually-hidden">{notice || visible.length + ' journeys shown'}</div>
    {!items.length ? <p>No journeys were identified in these files. Check repository access and the selected revisions.</p> :
    !visible.length && <p>No matching journeys. <button className="link-button" onClick={() => { if (!selection) setFilter('All'); setResult(undefined); setSearch('') }}>
      <X size={14} /> Clear filters</button></p>}
    {visible.length > 0 && <div className="discovery-list">
      {visible.map(item => {
        const setup = item.missing.length > 0
        const partial = item.preparation?.status === 'partial' ? item.preparation.check : undefined
        const savedID = saved[item.item] || (item.tracked?.saved_plan ? item.tracked.id : '')
        const label = setup ? 'Needs setup' : 'Ready for review'
        const approved = item.reused && !item.savedDiffers
        const fixture = profileID(partial?.steps ?? item.steps)
        const profile = installed?.profiles.find(p => p.id === fixture)
        return <article key={item.item} className="suggestion" aria-label={item.name} data-choosing={selection !== null}>
          {selection && setup && <input type="checkbox" className="setup-choice" checked={selection.includes(item.item)}
            disabled={saving || !!busy} aria-label={'Retry setup for ' + item.name}
            onChange={e => setSelection(e.target.checked ? [...selection, item.item] : selection.filter(k => k !== item.item))} />}
          <details>
            <summary>
              <ChevronDown size={18} aria-hidden="true" />
              <span>
                <strong>{item.name}</strong>
                <span className="suggestion-facts">
                  <span className={setup ? 'requires-setup' : ''}>{label}</span>
                  {approved && <span>Previously approved</span>}
                  {item.tracked && !approved && !savedID && <span>Tracked</span>}
                  {item.savedDiffers && <span>Differs from saved</span>}
                  {partial ? <span>Partial check available</span> : item.preparation?.status === 'ready' ? <span>Setup prepared</span> :
                    item.preparation?.status === 'failed' ? <span>Couldn’t verify</span> :
                    item.savedDiffers ? null : item.change === 'changed' ? <span>Updated</span> :
                    item.change === 'new' && !isTracked(item) && <span>New</span>}
                  {!setup && <span>{item.steps.length} steps</span>}
                  {profile?.accounts && <span>{accountSummary(profile)}</span>}
                </span>
              </span>
            </summary>
            {profile?.accounts && <div className="suggestion-roster"><TemporaryAccounts profile={profile} steps={partial?.steps ?? item.steps}/></div>}
            {fixture && installed && !profile && <p role="note">{installed.error ?? 'This test data profile has changed. Retry setup before running.'}</p>}
            <JourneyDetails item={item} disabled={!!busy || saving}
              retry={item.preparation && !scan.setup && !selection ? () => void retrySetup(item.item) : undefined} />
          </details>
          {!selection && <div className="suggestion-actions">
            {savedID ? <a className="link-button" href={'#/coverage?project=' + project + '&journey=' + savedID}>
              <BookmarkCheck size={16} /> {item.savedDiffers ? 'View saved' : 'Saved'}
            </a> : <button className="link-button" disabled={!!busy || saving} onClick={() => void open('save',item)}>
              {busy === 'save'+item.item ? <LoaderCircle className="spin" size={16} /> : <Bookmark size={16} />}
              {partial ? 'Save full journey' : 'Save'}
            </button>}
            {partial ? <button className="button button-outline" disabled={!!busy || saving} onClick={() => void open('review', {
              name: partial.name, item: item.item.replace('setup:', 'partial:'),
            })}>Review partial check <ArrowRight size={14} /></button> :
            savedID && !item.savedDiffers ? <a className="button button-outline" href={'#/test?project=' + project + '&journey=' + savedID}>
              {item.tracked?.saved_state === 'approved' ? 'Run saved journey' : item.tracked?.saved_state === 'review' || !setup ? 'Review checks' : 'Finish setup'}
              <ArrowRight size={14} />
            </a> : setup && item.savedDiffers ?
              <button className="button button-outline" disabled={!!busy || saving} onClick={() => void open('review',item)}>Review suggestion</button> :
              <button className="button button-outline" disabled={!!busy || saving} onClick={() => void open(setup?'prepare':'review',item)}>
                {busy === (setup?'prepare':'review')+item.item ? <LoaderCircle className="spin" size={15} /> : setup ? <SlidersHorizontal size={15} /> : <CircleCheck size={15} />}
                {setup ? 'Save & prepare' : 'Review & run'}
              </button>}
          </div>}
        </article>
      })}
    </div>}
  </section>
}
