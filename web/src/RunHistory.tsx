import { SectionArt } from './Scenery'
import { useState } from 'react'
import { ArrowUpRight, ChevronRight, RefreshCw, Search, X } from 'lucide-react'
import { formatDate, type Journey, type Run, type TestingTask } from './api'
import { checkCount, groupRuns, scopeLabel, runCounts, runJourneyID, runTitle } from './workspace'
import { uxCount, uxLabel } from './uxNotes'
import { reviewSummary } from './screenReview'

type Props = {
  runs: Run[]
  tasks: TestingTask[]
  journeys: Journey[]
  onOpen: (id: string) => void
  onRefresh: () => void
  onTest: () => void
}

export default function RunHistory({ runs, tasks, journeys, onOpen, onRefresh, onTest }: Props) {
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState('all')
  const term = query.trim().toLowerCase()
  const taskTitles = new Map(tasks.map(task => [task.id, task.title]))
  const groups = groupRuns(runs).map(group => {
    const original = group.find(run => !run.source_run_id)
    const journeyId = original && runJourneyID(original)
    const journey = journeys.find(item => item.id === journeyId)
    const first = original ?? group[0]
    const title = journey?.name || (first.scenarios.length === 1 ? first.scenarios[0].name : runTitle(first, tasks, journeys))
    return { group, title }
  }).filter(({group, title}) => group.some(run =>
    (status === 'all' || run.status === status) &&
    [title, taskTitles.get(run.task_id ?? ''), ...run.scenarios.map(s => s.name),
      ...run.plan_scopes?.flatMap(p => [...p.needs_setup, ...p.omitted ?? []]) ?? []].some(name => name?.toLowerCase().includes(term))
  ))

  return (
    <div className="flow-page results-page">
      <header className="page-heading">
        <div>
          <h1>Your testing history</h1>
          {runs.length > 0 && <p>Latest results first, with earlier attempts and rechecks grouped together.</p>}
        </div>
        <button className="button button-outline refresh-action" title="Refresh results" aria-label="Refresh" onClick={onRefresh}>
          <RefreshCw size={15} />
          <span>Refresh</span>
        </button>
      </header>
      {runs.length > 0 && (
        <div className="history-filters">
          <div className="search-control">
            <Search size={17} aria-hidden="true" />
            <input
              aria-label="Find a journey or request"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search requests and journeys"
            />
            {query && (
              <button className="search-clear" onClick={() => setQuery('')} aria-label="Clear search">
                <X size={15} />
              </button>
            )}
          </div>
          <select aria-label="Groups with outcome" value={status} onChange={(event) => setStatus(event.target.value)}>
            <option value="all">All outcomes</option>
            {['passed', 'failed', 'blocked', 'error', 'cancelled', 'queued', 'running'].map((value) => (
              <option value={value} key={value}>
                {value[0].toUpperCase() + value.slice(1)}
              </option>
            ))}
          </select>
        </div>
      )}
      {status !== 'all' && <p className="muted">Matching groups include their other attempts for context.</p>}
      {!runs.length && (
        <section className="flow-card first-results">
          <SectionArt name="results" />
          <h2>No runs yet</h2>
          <p>
            Start with a request in Test. Once you approve and run a plan, you can review each check, screenshot and recording
            here.
          </p>
          <button className="button button-primary" onClick={onTest}>
            Start testing <ArrowUpRight size={16} />
          </button>
        </section>
      )}
      {runs.length > 0 && !groups.length && (
        <div className="no-results">
          <p>No runs match these filters.</p>
          <button
            className="link-button"
            onClick={() => {
              setQuery('')
              setStatus('all')
            }}
          >
            Clear filters
          </button>
        </div>
      )}
      {groups.map(({ group, title }) => {
        const repeated = group.filter((run) => !run.source_run_id).length > 1
        const numbers = new Map(group.map((run, index) => [run.id, group.length - index]))
        function attempt(run: Run, index: number) {
          const counts = runCounts(run)
          const notes = uxCount(run)
          const visual = reviewSummary(run)
          const request = taskTitles.get(run.task_id ?? '')
          const source = run.source_run_id && numbers.get(run.source_run_id)
          const label = run.source_run_id ? (source && repeated ? 'Recheck of run ' + source : 'Recheck') : 'Original run'
          const scope = scopeLabel(run)
          return (
            <button className="history-attempt" key={run.id} onClick={() => onOpen(run.id)}>
              <span className={`pill pill-${run.status}`}>{run.status}</span>
              <span className="attempt-name">
                <strong>
                  {repeated ? 'Run ' + numbers.get(run.id) + (run.source_run_id ? ' · ' + label : '') : label} ·{' '}
                  {checkCount(run.scenarios.length)}
                </strong>
                <small>
                  {counts.passed} passed · {counts.failed} failed
                  {counts.blocked + counts.error > 0 && ` · ${counts.blocked + counts.error} unverified`}
                  {counts.incomplete > 0 && ` · ${counts.incomplete} unfinished`}
                  {notes > 0 && <span className="ux-caption"> · {uxLabel(notes)}</span>}
                  {visual && <span className="ux-caption"> · {visual}</span>}
                </small>
                {scope && <small className="scope-caption">{scope}</small>}
                {request && request !== title && <small>{request}</small>}
              </span>
              <span className="attempt-target">
                {index === 0 && group.length > 1 && <strong>Latest</strong>}
                <time dateTime={run.created_at}>{formatDate(run.created_at, group.length > 1)}</time>
                <small>{run.base_url}</small>
              </span>
              <ChevronRight size={16} aria-hidden="true" />
            </button>
          )
        }
        const rows = group.map(attempt)
        return (
          <section className="flow-card history-group" key={group.at(-1)!.id}>
            <header>
              <h2>{title}</h2>
              <span>
                {group.length} {group.length === 1 ? 'run' : 'runs'}
              </span>
            </header>
            {rows[0]}
            {repeated ? (
              <details className="previous-attempts" open={Boolean(term) || status !== 'all'}>
                <summary>
                  {group.length - 1} {group.length === 2 ? 'previous attempt' : 'previous attempts'}
                </summary>
                {rows.slice(1)}
              </details>
            ) : (
              rows.slice(1)
            )}
          </section>
        )
      })}
      {runs.length >= 100 && (
        <p className="muted">Showing the latest 100 runs. Older evidence remains available from Coverage and saved run links.</p>
      )}
    </div>
  )
}
