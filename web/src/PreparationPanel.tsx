import { ChevronRight, CircleCheck, Clock3, ListChecks, LoaderCircle, Pause, Play, RotateCw } from 'lucide-react'
import { formatDate, type PreparationItem } from './api'
import type { useJourneyDiscovery } from './DiscoverySettings'
import { preparationActivity, preparationTitle } from './journeyDiscovery'

const labels = {
  ready: 'newly ready', partial: 'partial', blocked: 'blocked', failed: 'unverified',
}
export type ResultFilter = PreparationItem['status']
type Props = {
  state: ReturnType<typeof useJourneyDiscovery>
  locked: boolean
  filter?: ResultFilter
  onFilter: (status?: ResultFilter) => void
}

export function PreparationPanel({ state, locked, filter, onFilter }: Props) {
  const { scan, update, saving } = state
  const job = scan?.setup
  const plan = scan?.proposal?.whole_app
  const report = plan?.preparation
  const count = plan?.needs_setup?.length ?? 0
  const unverified = report?.items.filter(item => item.status === 'failed').length ?? 0
  const disabled = saving || locked
  if (job) {
    const stopped = job.status === 'paused' || job.status === 'failed'
    const activity = preparationActivity(job)
    const unresolved = job.finished - job.ready - job.partial
    const failed = job.reviewed?.filter(entry => entry.status === 'failed').length ?? 0
    return <section className="setup-panel" aria-label="Journey preparation">
      <div className="setup-main">
        <div className="setup-line" role="status">
          {job.resume_at ? <Clock3 size={16} aria-hidden="true" /> : !stopped && <LoaderCircle size={16} className="spin" aria-hidden="true" />}
          <h3>{preparationTitle(job)}</h3>
          <span>{job.finished} of {job.total} reviewed</span>
        </div>
        <progress aria-label="Journeys reviewed" value={job.finished} max={job.total} />
        {job.status === 'working' && job.current && <p className="setup-current">{job.current}</p>}
        {activity && <p>{activity}</p>}
        {job.finished > 0 && <p>{job.ready} ready to add · {job.partial} partial · {job.reviewed?.length === job.finished
          ? <>{unresolved - failed} blocked · {failed} unverified</> : <>{unresolved} unresolved</>}</p>}
        {!!job.reviewed?.length && <details className="setup-receipts">
          <summary>See reviewed journeys</summary>
          <ul>{job.reviewed.map(entry => {
            const [scope, index] = entry.item.split(':')
            const goal = scope === 'ready' ? scan?.proposal?.scenarios[Number(index)] : plan?.needs_setup?.[Number(index)]
            if (!goal) return null
            const label = <><span>{goal.name}</span><strong>{labels[entry.status]}</strong></>
            return <li key={entry.item}>{entry.summary ? <details>
              <summary><ChevronRight size={15} aria-hidden="true" />{label}</summary>
              <p>{entry.summary}</p>
            </details> : <div>{label}</div>}</li>
          })}</ul>
        </details>}
        {job.resume_at ? <p>The repository provider reached its request limit. QA Agent will retry automatically at <time dateTime={job.resume_at}>{formatDate(job.resume_at, true)}</time>. You can close this page.</p> :
          <p>{job.problem || (stopped ? 'Completed work is saved. Resume to finish the remaining journeys.' :
            'You can leave this page. The updated plan will appear here when preparation finishes.')}</p>}
      </div>
      <button type="button" className="button button-outline" disabled={disabled}
        onClick={() => void update(stopped ? 'resume' : 'pause')}>
        {stopped ? <Play size={14} /> : <Pause size={14} />}{stopped ? 'Resume setup' : 'Pause setup'}
      </button>
    </section>
  }
  if (!report && !count) return null
  const statuses = Object.keys(labels) as ResultFilter[]
  return <section className="setup-panel" aria-label="Journey preparation">
    <div className="setup-main">
      {report ? <>
        <div className="setup-line">
          <CircleCheck size={17} aria-hidden="true" />
          <h3>Setup reviewed for {report.items.length} {report.items.length === 1 ? 'journey' : 'journeys'}</h3>
          <span>{formatDate(report.completed_at)}</span>
        </div>
        <div className="setup-results" role="group" aria-label="Filter by setup result">
          {statuses.map(status => {
            const number = report.items.filter(item => item.status === status).length
            return number > 0 && <button key={status} type="button" aria-pressed={filter === status}
              onClick={() => onFilter(filter === status ? undefined : status)}>
              <strong>{number}</strong> {labels[status]}
            </button>
          })}
        </div>
        <p>{report.items.some(item => item.status === 'partial') && 'Partial checks cover only part of a journey and stay out of the full plan. '}Preparation didn’t run any checks.</p>
        {report.items.some(item => item.retry_problem) && <p role="status">Some retries were inconclusive. Open the journeys to see which earlier drafts were kept.</p>}
        {count > 0 && <p>Retrying uses additional model requests.</p>}
      </> : <>
        <div className="setup-line"><ListChecks size={18} aria-hidden="true" /><h3>Let QA Agent work through the gaps</h3></div>
        <p>It will look for ways to test {count === 1 ? 'this journey' : `these ${count} journeys`} using your repositories, approved setup and earlier checks.</p>
        <p>Uses additional model requests. Nothing runs without your approval.</p>
      </>}
    </div>
    {count > 0 && <div className="setup-options">
      {unverified > 0 && unverified < count && <button type="button" className="button button-outline" disabled={disabled} onClick={() => void update('retry_failed')}>
        <RotateCw size={15} /> Retry {unverified} unverified
      </button>}
      <button type="button" className={unverified > 0 && unverified < count ? 'link-button' : 'button button-outline'} disabled={disabled} onClick={() => void update('start')}>
        {saving ? <LoaderCircle className="spin" size={15} /> : !report ? <ListChecks size={16} /> : unverified === 0 && <RotateCw size={15} />}
        {report ? `Retry ${unverified > 0 && unverified < count ? 'all ' : ''}${count} remaining` : 'Prepare missing setup'}
      </button>
    </div>}
  </section>
}
