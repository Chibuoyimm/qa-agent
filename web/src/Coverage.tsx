import { VersionHistory } from './JourneyEdits'
import { SectionArt } from './Scenery'
import { PlanGaps } from './PlanScope'
import { useEffect, useState, type FormEvent } from 'react'
import { MessageSquareText, ArrowRight, GitBranch, LoaderCircle, Plus, RefreshCw } from 'lucide-react'
import { useJourneyDiscovery } from './DiscoverySettings'
import { discoveryURL, preparationTitle } from './journeyDiscovery'
import DiscoveredJourneys from './DiscoveredJourneys'
import { api, formatDate, type CoverageData, type Project } from './api'
import { coverageGroups, coverageSummary, checkOutcome, checkOutcomes, untrackedGaps, errorText, stepLabel } from './workspace'

export default function Coverage({ token, project, revision, discovered, selectedJourney, onChanged, onOpenRun, onTest }: { token: string; project: Project; revision: number; discovered: boolean; selectedJourney?: string; onChanged: () => void; onOpenRun: (id: string) => void; onTest: (journey: string, edit?: string) => void }) {
  const [data, setData] = useState<CoverageData | null>(null)
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const discovery = useJourneyDiscovery(token, project.id, refresh + revision, !discovered)
  const [target, setTarget] = useState('')
  const [filter, setFilter] = useState('All journeys')
  const [name, setName] = useState('')
  const [saving, setSaving] = useState(false)
  const root = `/api/projects/${project.id}`
  useEffect(() => {
    const abort = new AbortController()
    void api<CoverageData>(token, `${root}/coverage?target=${encodeURIComponent(target)}`, { signal: abort.signal }).then(value => { if (abort.signal.aborted) return
      setData(value)
      setError('') }).catch(err => { if (!abort.signal.aborted) setError(errorText(err)) })
    return () => abort.abort()
  }, [token, root, revision, refresh, target])
  const selectedLoaded = Boolean(selectedJourney && data?.journeys.some(j => j.id === selectedJourney))
  useEffect(() => {
    if (selectedLoaded) document.getElementById(`journey-${selectedJourney}`)?.focus()
  }, [selectedJourney, selectedLoaded])
  async function add(event: FormEvent) {
    event.preventDefault(); setSaving(true); setError('')
    try { await api(token, `${root}/journeys`, { method: 'POST', body: JSON.stringify({ name }) }); setName(''); setFilter('All journeys'); onChanged() } catch (err) { setError(errorText(err)) } finally { setSaving(false) }
  }
  async function organize(scenarioId: string, journeyId: string) {
    try { await api(token, `${root}/scenarios/${scenarioId}/journey`, { method: 'POST', body: JSON.stringify({ journey_id: journeyId }) }); onChanged() } catch (err) { setError(errorText(err)) }
  }
  const groups = data ? coverageGroups(data) : []
  const gaps = data ? untrackedGaps(data) : []
  const { journeyCount, untested, checkCount, attempted, outcomes } = coverageSummary(groups)
  const hasCoverage = journeyCount > 0 || checkCount > 0
  const byOutcome = checkOutcomes.some(label => label === filter)
  const missingChecks = untested.filter(group => !group.checks.length).length
  const visibleGroups = groups.map(group => ({
    ...group,
    checks: byOutcome ? group.checks.filter(({latest})=>checkOutcome(latest?.result.status) === filter) : group.checks
  })).filter(group => {
    if (filter === 'Untested') return group.id && !group.attempted
    if (filter === 'Attempted') return group.id && group.attempted > 0
    if (byOutcome) return group.checks.length > 0
    return true
  })
  const firstJourney = !hasCoverage && !gaps.length
  return (
    <div className="flow-page coverage-page">
      <div className="page-heading">
        <div>
          <h1>{discovered ? 'Discovered journeys' : 'What’s been checked?'}</h1>
          {discovered && <p>Review what the repositories suggest. Save a journey for later or choose checks to run.</p>}
          {!discovered && hasCoverage && (
            <p>A journey counts as attempted when at least one check has run. Each check shows its latest result.</p>
          )}
        </div>
        <button
          className="button button-outline refresh-action"
          onClick={() => setRefresh((value) => value + 1)}
          title="Refresh coverage"
          aria-label="Refresh"
        >
          <RefreshCw size={15} />
          <span>Refresh</span>
        </button>
      </div>
      <nav className="coverage-views" aria-label="Coverage views">
        <a href={'#/coverage?project=' + project.id} aria-current={!discovered ? 'page' : undefined}>Tracked journeys</a>
        <a href={discoveryURL(project.id)} aria-current={discovered ? 'page' : undefined}>
          {discovery.pending && !discovered && !discovery.scan?.setup?.resume_at ? <LoaderCircle className="spin" size={16} aria-label="Scanning" /> : <GitBranch size={16} aria-hidden="true" />}
          Discovered
          {discovery.scan?.status === 'ready' && <span className="discovered-total">{(discovery.scan.ready_count ?? 0) + (discovery.scan.setup_count ?? 0)}</span>}
        </a>
      </nav>
      {!discovered && (discovery.pending || discovery.scan?.setup) && <p role="status" className="discovery-progress">
        {discovery.scan?.setup ? `${preparationTitle(discovery.scan.setup)} · ${discovery.scan.setup.finished} of ${discovery.scan.setup.total} reviewed` :
          discovery.scan?.progress || 'Journey discovery is queued.'} <a href={discoveryURL(project.id)}>{discovery.pending ? 'View progress' : 'View setup'}</a>
      </p>}
      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}
      {!data && !error && <p>Loading coverage…</p>}
      {discovered && data && <DiscoveredJourneys key={discovery.scan?.version} token={token}
        project={project.id} data={data} state={discovery} onChanged={onChanged} />}
      {!discovered && (checkCount > 0 || target || Boolean(data?.targets?.length)) && (
        <label className="target-filter">
          Deployment target
          <select
            value={target}
            onChange={(e) => {
              setData(null)
              setTarget(e.target.value)
              setFilter('All journeys')
            }}
          >
            <option value="">All targets</option>
            {[...new Set([project.base_url, ...(target ? [target] : []), ...(data?.targets ?? [])])].map((url) => (
              <option key={url}>{url}</option>
            ))}
          </select>
        </label>
      )}
      {!discovered && data && (
        <>
          {hasCoverage && (
            <div className="coverage-overview flow-card">
              <section aria-label="Tracked journeys">
                {journeyCount > 0 && (
                  <svg className="journey-meter" viewBox="0 0 100 100" aria-hidden="true">
                    <circle cx="50" cy="50" r="42" fill="none" stroke="var(--line)" strokeWidth="9" />
                    <circle
                      cx="50"
                      cy="50"
                      r="42"
                      fill="none"
                      stroke="var(--accent)"
                      strokeWidth="9"
                      transform="rotate(-90 50 50)"
                      pathLength="100"
                      strokeDasharray={`${((journeyCount - untested.length) / journeyCount) * 100} 100`}
                    />
                    <text x="50" y="58" textAnchor="middle">
                      {untested.length ? Math.min(99, Math.round(((journeyCount - untested.length) / journeyCount) * 100)) : 100}%
                    </text>
                  </svg>
                )}
                <h2>
                  {journeyCount ? (
                    <>
                      {journeyCount - untested.length} of {journeyCount} {journeyCount === 1 ? 'journey' : 'journeys'} attempted
                    </>
                  ) : (
                    'No tracked journeys'
                  )}
                </h2>
                {untested.length ? (
                  <>
                    <strong className="coverage-gap">
                      {untested.length} {untested.length === 1 ? 'journey still untested' : 'journeys still untested'}
                    </strong>
                    <p>
                      {untested
                        .slice(0, 3)
                        .map((group) => group.name)
                        .join(' · ')}
                      {untested.length > 3 && ' and ' + (untested.length - 3) + ' more'}
                    </p>
                    {missingChecks > 0 && (
                      <p>{missingChecks === 1 ? '1 journey has' : missingChecks + ' journeys have'} no checks yet.</p>
                    )}
                  </>
                ) : (
                  <p>
                    {journeyCount
                      ? 'Every tracked journey has at least one attempt.'
                      : 'Add a journey below or save one from a plan.'}
                  </p>
                )}
              </section>
              <section aria-label="Defined checks">
                <h2>
                  {checkCount ? (
                    <>
                      {attempted} of {checkCount} {checkCount === 1 ? 'check' : 'checks'} attempted
                    </>
                  ) : (
                    'No checks defined'
                  )}
                </h2>
                {checkCount ? (
                  <>
                    <div className="coverage-meter" aria-hidden="true">
                      {outcomes.map(({ label, count }) => (
                        <span key={label} data-outcome={label} style={{ flexGrow: count }} />
                      ))}
                    </div>
                    <div className="coverage-counts">
                      {outcomes.map(({ label, count }) => (
                        <button
                          key={label}
                          data-outcome={label}
                          aria-pressed={filter === label}
                          onClick={() => setFilter(filter === label ? 'All journeys' : label)}
                        >
                          <strong>{count}</strong>
                          <span>{label}</span>
                        </button>
                      ))}
                    </div>
                  </>
                ) : (
                  <p>Save or approve checks to track them here. Draft plans stay separate.</p>
                )}
              </section>
            </div>
          )}
          {gaps.length > 0 && filter === 'All journeys' && (
            <section className="coverage-plans">
              <h2>Open items from test plans</h2>
              <p>{hasCoverage && 'These items are outside the totals above. '}Open a plan to review checks or finish setup.</p>
              {gaps.map((scope) => (
                <PlanGaps key={scope.turn_id} scope={scope} coverage project={project.id} />
              ))}
            </section>
          )}
          {(journeyCount > 0 || byOutcome) && (
            <div className="flow-row coverage-toolbar">
              <div className="flow-tabs">
                {['All journeys', 'Untested', 'Attempted'].map((item) => (
                  <button
                    className={filter === item ? 'active' : ''}
                    key={item}
                    aria-pressed={filter === item}
                    onClick={() => setFilter(item)}
                  >
                    {item}
                  </button>
                ))}
              </div>
              {byOutcome && (
                <button className="link-button" onClick={() => setFilter('All journeys')}>
                  {filter} checks · Clear filter
                </button>
              )}
            </div>
          )}
          {visibleGroups.length === 0 && groups.length > 0 && <p>No matches for this filter.</p>}
          <div className="journey-list">
            {visibleGroups.map((group) => (
              <details
                className="flow-card journey-card"
                key={group.id}
                open={group.id === selectedJourney || group.executed === 0 || byOutcome}
              >
                <summary id={`journey-${group.id}`}>
                  <span>
                    <strong>{group.name}</strong>
                    <small>
                      {group.scenarios.length
                        ? `${group.attempted} of ${group.scenarios.length} ${group.scenarios.length === 1 ? 'check' : 'checks'} attempted`
                        : 'No checks defined'}
                      {!!group.version && ' · Version ' + group.version}
                      {!!group.pending_edits && <span className="je-pending">{group.pending_edits} pending review</span>}
                    </small>
                  </span>
                  <span className={`pill ${group.executed ? 'pill-neutral' : 'pill-pending'}`}>
                    {!group.id
                      ? 'Not organized'
                      : group.checks.some((c) => c.latest && checkOutcome(c.latest.result.status) === 'Inconclusive')
                        ? 'Includes inconclusive attempts'
                        : group.executed
                          ? `${group.checks.filter((c) => c.latest?.result.status === 'failed').length} failed · ${group.checks.filter((c) => c.latest?.result.status === 'passed').length} passed`
                          : group.attempted
                            ? 'Latest attempt inconclusive'
                            : 'Untested'}
                  </span>
                </summary>
                {group.id && (!target || target === project.base_url) && <div className="je-actions je-coverage">
                  <button className="link-button" onClick={() => onTest(group.id, 'new')}><MessageSquareText size={15}/> Edit journey</button>
                  <VersionHistory manualAction token={token} projectId={project.id} journeyId={group.id} pending={group.pending_edits}
                    onChanged={onChanged} onOpenRun={onOpenRun} onEdit={request => onTest(group.id, request.parent ?? 'new')}/>
                </div>}
                {group.saved_plan && (
                  <div className="saved-journey-plan">
                    <strong>{group.version ? 'Original plan outcome' : 'Expected outcome'}</strong>
                    <p>{group.saved_plan.expected_outcome}</p>
                    {Boolean(group.saved_plan.missing_setup?.length) && (
                      <>
                        <strong>
                          {group.saved_state !== 'setup' || group.scenarios.length
                            ? 'Setup recorded in the source plan'
                            : 'Needs setup'}
                        </strong>
                        <ul>
                          {group.saved_plan.missing_setup!.map((item, i) => (
                            <li key={i}>{item}</li>
                          ))}
                        </ul>
                      </>
                    )}
                    {Boolean(group.saved_plan.steps?.length) && (
                      <details>
                        <summary>{group.saved_plan.steps!.length} {group.version ? 'original' : 'draft'} steps</summary>
                        <ol>
                          {group.saved_plan.steps!.map((step, i) => (
                            <li key={i}>{stepLabel(step)}</li>
                          ))}
                        </ol>
                      </details>
                    )}
                    <a
                      className="link-button"
                      href={`#/test?project=${project.id}&task=${group.saved_plan.task_id}&plan=${group.saved_plan.turn_id}&item=${encodeURIComponent(group.saved_plan.item)}`}
                    >
                      Open source plan
                    </a>
                  </div>
                )}
                {group.id && (
                  <button className="link-button journey-test" onClick={() => onTest(group.id)}>
                    {group.saved_state === 'setup'
                      ? 'Finish setup'
                      : group.saved_state === 'approved' || group.scenarios.some(s => s.approved)
                        ? 'Run saved checks'
                        : group.saved_state === 'review'
                          ? 'Review checks'
                          : 'Test this journey'}{' '}
                    <ArrowRight size={15} />
                  </button>
                )}
                {!group.id && (
                  <p>
                    These checks have no journey assigned. Access checks used during app exploration may not have a separate
                    test-run result.
                  </p>
                )}
                {!group.checks.length && !group.saved_plan && (
                  <p>No checks have been defined for this journey. Start a test request and select this journey.</p>
                )}
                {group.checks.map(({ scenario, latest }) => (
                  <article className="coverage-check" key={scenario.id}>
                    <div className="flow-row">
                      <strong>{scenario.name}</strong>
                      <span className={`pill pill-${latest?.result.status ?? 'pending'}`}>
                        {latest?.run_status === 'cancelled' && !['passed', 'failed'].includes(latest.result.status)
                          ? 'Cancelled'
                          : (latest?.result.status ?? 'Never run')}
                      </span>
                    </div>
                    <p>{latest?.scenario.expected_outcome ?? scenario.expected_outcome}</p>
                    {latest ? (
                      <>
                        <small>
                          {latest.base_url} · {formatDate(latest.finished_at)}
                        </small>
                        <button className="link-button" onClick={() => onOpenRun(latest.run_id)}>
                          View latest result <ArrowRight size={14} />
                        </button>
                        {latest.last_verified && latest.last_verified.run_id !== latest.run_id && (
                          <div className="prior-proof">
                            <strong>Previously {latest.last_verified.status}</strong>
                            <small>
                              {latest.last_verified.base_url} · {formatDate(latest.last_verified.finished_at)}
                            </small>
                            <button className="link-button" onClick={() => onOpenRun(latest.last_verified!.run_id)}>
                              View last verified result
                            </button>
                          </div>
                        )}
                      </>
                    ) : (
                      <small>
                        {scenario.approved ? 'Approved · Awaiting its first run' : 'Draft · Approval needed before running'}
                      </small>
                    )}
                    {!group.id && (
                      <label className="organize-check">
                        Move to journey
                        <select defaultValue="" onChange={(event) => void organize(scenario.id, event.target.value)}>
                          <option value="" disabled>
                            Choose journey
                          </option>
                          {data.journeys.map((journey) => (
                            <option key={journey.id} value={journey.id}>
                              {journey.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                  </article>
                ))}
              </details>
            ))}
          </div>
          <form className={`flow-card add-journey${firstJourney ? ' first-journey' : ''}`} onSubmit={(event) => void add(event)}>
            {firstJourney && (
              <>
                <SectionArt name="coverage" />
                <h2>Track your first journey</h2>
                <p>
                  Give a flow like checkout a name, or save it from a test plan. You’ll see which journeys ran and which still
                  need a test.
                </p>
              </>
            )}
            <label htmlFor="journey-name">{journeyCount ? 'Add a journey to track' : 'Journey name'}</label>
            <div className="flow-row">
              <input
                id="journey-name"
                required
                maxLength={200}
                placeholder="e.g. Invite a teammate"
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
              <button className="button button-outline" disabled={saving || !name.trim()}>
                <Plus size={16} />
                {saving ? 'Adding…' : 'Add journey'}
              </button>
            </div>
          </form>
        </>
      )}
    </div>
  )
}
