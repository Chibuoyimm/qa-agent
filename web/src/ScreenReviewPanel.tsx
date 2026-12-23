import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, ChevronDown, Expand, LoaderCircle, RefreshCw, ScanEye, X, ZoomIn, ZoomOut } from 'lucide-react'
import { formatDate, providerName, type Project, type Run, type ScreenFinding, type ScreenIssue, type ScreenReview } from './api'
import AutomaticReviews from './AutomaticReviews'
import { findingCount, issueGroups, orderedFindings, recheckCoverage, reviewCaptures, reviewedCount, reviewedImages, sampleCapture, sourceLabel, type Capture } from './screenReview'
import ReviewSelection, { ScreenImage } from './ReviewSelection'

type PanelProps = {
  token: string
  run: Run
  project: Project
  onRecorded: (review: ScreenReview) => void
  onRecheck: (trigger: HTMLButtonElement) => void
}

function screenCount(count: number) {
  return count === 1 ? '1 screen' : count + ' screens'
}

function ScreenViewer({ token, runID, items, initial, close }: {
  token: string; runID: string; items: Capture[]; initial: Capture; close: () => void
}) {
  const [index, setIndex] = useState(() => items.findIndex(item =>
    item.id === initial.id && (item.runID ?? runID) === (initial.runID ?? runID)))
  const [zoomed, setZoomed] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const viewer = dialog.current!
    viewer.showModal()
    return () => viewer.close()
  }, [])
  const current = items[index]
  return <dialog className="screen-viewer" aria-label="Masked screenshot" ref={dialog} onCancel={close}
    onKeyDown={event => {
      if (zoomed) return
      if (event.key === 'ArrowLeft' && index > 0) setIndex(index - 1)
      if (event.key === 'ArrowRight' && index + 1 < items.length) setIndex(index + 1)
    }}>
    <header className="flow-row">
      <strong>Screen {index + 1} of {items.length}</strong>
      <div>
        <button aria-label={zoomed ? 'Fit to screen' : 'Show actual size'} title={zoomed ? 'Fit to screen' : 'Show actual size'}
          onClick={() => setZoomed(!zoomed)}>{zoomed ? <ZoomOut size={18}/> : <ZoomIn size={18}/>}</button>
        <button aria-label="Previous screen" disabled={!index} onClick={() => setIndex(index - 1)}><ArrowLeft size={18} /></button>
        <button aria-label="Next screen" disabled={index === items.length - 1} onClick={() => setIndex(index + 1)}><ArrowRight size={18} /></button>
        <button aria-label="Close preview" onClick={close}><X size={18}/></button>
      </div>
    </header>
    <div key={(current.runID ?? runID) + '/' + current.id} className="screen-canvas" data-zoomed={zoomed} tabIndex={zoomed ? 0 : undefined}>
      <ScreenImage token={token} runID={current.runID ?? runID} capture={current} />
    </div>
    <footer aria-live="polite">{current.label && <h3>{current.label}</h3>}{current.sources.map(s => <p key={s.check + '-' + s.step}>
      <strong>Check {s.check} · Step {s.step}</strong> · {s.name}
    </p>)}</footer>
  </dialog>
}

type Enlarge = (capture: Capture, items: Capture[]) => void
type Example = { finding: ScreenFinding; image?: Capture; earlier?: boolean; reviewedAt?: string; gallery?: Capture[] }
const stateLabel = { new: 'New', repeated: 'Seen again', reopened: 'Reopened', unverified: 'Awaiting verification', fixed: 'Verified fixed' }

function Finding({ examples, issue, runID, images, token, enlarge, expanded }: {
  examples: Example[]; issue?: ScreenIssue; runID: string; images: Capture[]; token: string; expanded: boolean; enlarge: Enlarge
}) {
  const [selected, setSelected] = useState(0)
  const { finding, image: capture, earlier, reviewedAt, gallery } = examples[selected] ?? examples[0]
  const lead = examples[0].finding
  const priority = issue?.priority ?? lead.priority
  const checks = new Set(examples.flatMap(item => item.image?.sources.map(source => source.scenario_id ?? source.check) ?? []))
  const grouped = examples.length > 1
  return <details open={expanded}>
    <summary>
      <span className="visual-priority" title={issue ? 'Highest priority reported for this finding' : undefined} data-priority={priority}>{priority}</span>
      <span className="finding-heading"><strong>{lead.title}</strong>
        {issue && <small data-state={issue.status}>{stateLabel[issue.status]}</small>}
      </span>
      {grouped
        ? <span className="visual-source">{screenCount(examples.length)} · {checks.size === 1 ? '1 check' : checks.size + ' checks'}</span>
        : capture && <span className="visual-source">{sourceLabel(capture)}</span>}
      <ChevronDown size={17} aria-hidden="true" />
    </summary>
    {grouped && <div className="finding-examples" role="group" aria-label="Screens showing this issue">
      {examples.map((example, i) => <button key={i} type="button" aria-pressed={i === selected}
        onClick={() => setSelected(i)}>
        Screen {example.finding.screen}{example.earlier ? <span> · Earlier</span> : example.image?.batch && <span> · Batch {example.image.batch}</span>}
      </button>)}
    </div>}
    <div className="visual-evidence" aria-live={grouped ? 'polite' : undefined}>
      {capture && <button className="finding-preview" onClick={() => enlarge(capture, gallery ?? images)} aria-label={'View ' + sourceLabel(capture)}>
        <ScreenImage token={token} runID={capture.runID ?? runID} capture={capture}/>
        <span><Expand size={14}/>{capture.label ?? 'View screen ' + finding.screen}</span>
      </button>}
      <div>
        {(grouped || issue) && capture && <p className="visual-source">
          {earlier ? 'Earlier evidence · ' : ''}{sourceLabel(capture)}
          {issue && ' · ' + formatDate(reviewedAt ?? issue.last_seen)}
          {finding.priority !== priority && ' · This example was rated ' + finding.priority}</p>}
        {finding !== lead && finding.title !== lead.title && <h4>{finding.title}</h4>}
        <p><strong>{finding.category}</strong> · {finding.observation}</p>
        <p>{finding.impact}</p>
        <p className="visual-suggestion"><strong>Suggested change</strong>{finding.suggestion}</p>
      </div>
    </div>
  </details>
}

function Findings({ review, captures, token, enlarge, tracked = false }: {
  review: ScreenReview; captures: Capture[]; token: string; enlarge: Enlarge; tracked?: boolean
}) {
  const images = reviewedImages(review, captures)
  const reviewed = reviewedCount(review)
  return <>
    {(review.status === 'skipped' || review.status === 'failed') &&
      <p role="status" className="screen-warning">{review.reason || 'The review didn’t finish.'}</p>}
    {review.status === 'pending' && <div className="batch-progress" role="status">
      <div className="review-progress">
        <LoaderCircle size={16} className="spin" aria-hidden="true"/>
        <span>{reviewed} of {screenCount(review.screen_ids.length)} reviewed · {review.queued && !reviewed ? 'Waiting to start' : 'Batch ' + ((review.batch_sizes?.length ?? 0) + 1)}. You can leave this page.</span>
      </div>
      <progress aria-label="Screens reviewed" value={reviewed} max={review.screen_ids.length}/>
    </div>}
    {!tracked && review.status === 'completed' && !review.findings.length && <p>The model didn’t flag any issues in the reviewed screens.</p>}
    {!tracked && review.findings.length > 0 && <div className="visual-findings">
      {orderedFindings(review).map((group, index) =>
        <Finding key={review.id + '-' + group[0].screen + '-' + group[0].title}
          examples={group.map(finding => ({ finding, image: images.find(image => image.id === review.screen_ids[finding.screen - 1]) }))}
          runID={review.run_id} images={images} token={token} enlarge={enlarge} expanded={index === 0} />
      )}
    </div>}
  </>
}

function TrackedFindings({ run, captures, token, enlarge, onRecheck }: {
  run: Run; captures: Capture[]; token: string; enlarge: Enlarge; onRecheck: PanelProps['onRecheck']
}) {
  const { open, fixed, fresh, repeated, waiting } = issueGroups(run.screen_issues ?? [])
  const latest = run.screen_reviews?.[0]
  const galleries = new Map(run.screen_reviews?.map(review => [review.id, reviewedImages(review, captures)]))
  const images = latest ? galleries.get(latest.id) ?? [] : []
  const [filter, setFilter] = useState('open')
  const filters = [
    { id: 'open', label: 'Open', count: open.length },
    { id: 'new', label: 'New', count: fresh },
    { id: 'repeated', label: 'Seen again', count: repeated },
    { id: 'unverified', label: 'Awaiting verification', count: waiting },
    { id: 'fixed', label: 'Verified fixed', count: fixed.length },
  ].filter(item => item.count)
  const uniform = [fresh, repeated, waiting, fixed.length].filter(Boolean).length === 1
  const tabs = filters.filter(item => item.id === 'open' || item.id === 'fixed' || item.count !== open.length)
  const active = tabs.some(item => item.id === filter) ? filter : tabs[0].id
  const visible = active === 'fixed' ? fixed : open.filter(issue =>
    active === 'open' || issue.status === active || (issue.status === 'reopened' && active === 'repeated'))
  return <div className="tracked-findings">
    <div className="flow-row issue-toolbar">
      {uniform ? <h3 aria-live="polite">
        {open.length ? <>{open.length} open <span>· {filters[1].label}</span></> : fixed.length + ' verified fixed'}
      </h3> : <div className="issue-filters" role="group" aria-label="Filter visual findings">
        {tabs.map(item => <button key={item.id} type="button" aria-pressed={item.id === active}
            onClick={() => setFilter(item.id)}>{item.label} <b>{item.count}</b></button>)}
      </div>}
      {open.length > 0 && latest?.status !== 'pending' &&
        <button type="button" className="link-button" onClick={event => onRecheck(event.currentTarget)}>
          <RefreshCw size={14} aria-hidden="true"/>Recheck for fixes
        </button>}
    </div>
    {active !== 'fixed' && <p className="issue-note">
      {uniform && repeated > 0 && latest?.status === 'completed' && 'No new findings or verified fixes. '}
      {waiting > 0 && 'Earlier findings stay open even when a review misses them. '}
      A fix needs a fresh screenshot showing the change at each affected step.
    </p>}
    <div className="visual-findings">
      {visible.map((issue, index) => {
        if (issue.status === 'fixed') {
          const before = issue.evidence.map(sampleCapture)
          // A mask can make a return visit look identical to an earlier one.
          // Show the locations that actually match this finding in its proof.
          const after = issue.proof?.map(proof => ({
            ...sampleCapture(proof),
            sources: proof.sources.filter(s => issue.evidence.some(e => e.sources.some(old =>
              old.scenario_id === s.scenario_id && old.step === s.step))),
          })) ?? []
          return <details className="verified-issue" key={issue.id} open={index === 0}>
            <summary><strong>{issue.evidence[0].finding.title}</strong><span className="visual-source">Verified fixed</span><ChevronDown size={17} aria-hidden="true"/></summary>
            <div className="verification-pair">
              {[before, after].map((items, i) => <div key={i}>
                <h4>{i ? issue.proof?.[0].run_id === run.id ? 'Verified on this recheck' : 'Verified on an earlier recheck' : 'Earlier evidence'}</h4>
                {items.map((image, j) => <div key={(image.runID ?? run.id) + '/' + image.id}>
                  <button className="finding-preview" onClick={() => enlarge(image, items)} aria-label={'View ' + (i ? 'fix' : 'original') + ' · ' + sourceLabel(image)}>
                    <ScreenImage token={token} runID={image.runID ?? run.id} capture={image}/>
                    <span><Expand size={14}/>{sourceLabel(image)}</span>
                  </button>
                  <p>{i ? issue.proof?.[j].change : issue.evidence[j].finding.observation}</p>
                </div>)}
              </div>)}
            </div>
          </details>
        }
        const examples = issue.evidence.map(sample => ({
          finding: sample.finding, image: sampleCapture(sample), reviewedAt: sample.reviewed_at,
          gallery: sample.run_id === run.id ? galleries.get(sample.review_id) : [sampleCapture(sample)],
          earlier: sample.run_id !== run.id || sample.review_id !== latest?.id,
        })).sort((a, b) => Number(a.earlier) - Number(b.earlier) ||
          Number(b.finding.priority === issue.priority) - Number(a.finding.priority === issue.priority) ||
          a.finding.screen - b.finding.screen)
        return <Finding key={issue.id + active} examples={examples} issue={issue} runID={run.id}
          images={images} token={token} enlarge={enlarge} expanded={index === 0}/>
      })}
    </div>
  </div>
}

function reviewLabel(review: ScreenReview, total: number) {
  const distinct = findingCount(review)
  const findings = (distinct === 1 ? '1 finding' : distinct + ' findings') +
    (distinct < review.findings.length ? ' from ' + review.findings.length + ' observations' : '')
  const count = reviewedCount(review)
  const status = { completed: findings, pending: review.queued && !count ? 'Queued' : 'Reviewing',
    failed: count ? 'Partial review' : 'Unavailable', skipped: count ? 'Partial review' : 'Skipped' }
  const coverage = total > 1 ? count + ' of ' + screenCount(total) : screenCount(count)
  const batches = review.batch_sizes?.length ?? 0
  return [review.automatic ? 'Automatic' : review.requested && review.status === 'completed' && 'Full review', status[review.status],
    review.status !== 'completed' && review.findings.length > 0 && findings,
    review.status !== 'pending' && count > 0 && coverage,
    batches > 1 && review.status !== 'pending' && batches + ' batches',
    providerName(review.provider), review.model].filter(Boolean).join(' · ')
}

export default function ScreenReviewPanel({ token, run, project, onRecorded, onRecheck }: PanelProps) {
  const [choosing, setChoosing] = useState(false)
  const [sending, setSending] = useState(false)
  const [showHistory, setShowHistory] = useState(false)
  const [viewer, setViewer] = useState<{ initial: Capture; items: Capture[] }>()
  const toggle = useRef<HTMLButtonElement>(null)
  const captures = run.status === 'cancelled' ? [] : reviewCaptures(run)
  const [latest, ...previous] = run.screen_reviews ?? []
  const tracked = !!run.screen_issues?.length
  const incomplete = run.results.some(r => r.screen_capture_incomplete)
  const coverage = recheckCoverage(run)
  if (!['passed', 'failed', 'blocked', 'error'].includes(run.status) && !(tracked && run.status === 'cancelled')) return null
  if (!captures.length && !latest && !incomplete && !tracked) return null
  const enlarge = (initial: Capture, items = captures) => setViewer({ initial, items })
  const showImages = (review: ScreenReview) => {
    const items = reviewedImages(review, captures)
    if (items.length) enlarge(items[0], items)
  }
  const close = () => {
    setSending(false)
    setChoosing(false)
    requestAnimationFrame(() => toggle.current?.focus())
  }
  const choose = !latest || latest.status === 'skipped' ? 'Choose screens' : latest.status === 'failed' ? 'Try again' : 'New review'
  return <section className="flow-card visual-review" aria-label="Visual UX review">
    <header className="flow-row">
      <div>
        <h2><ScanEye size={20} aria-hidden="true" />Visual UX review</h2>
        <p>{previous.length > 0 && !choosing && 'Latest · '}{latest && !choosing ? reviewLabel(latest, captures.length) : captures.length ? `Review ${screenCount(captures.length)} for confusing feedback, layout and navigation.` : 'No masked screens available.'}</p>
      </div>
      {!!captures.length && latest?.status !== 'pending' && <button className="button button-outline" ref={toggle}
        aria-expanded={choosing} disabled={sending} onClick={() => choosing ? close() : setChoosing(true)}>
        {sending ? 'Reviewing…' : choosing ? 'Close selection' : choose}
      </button>}
    </header>
    {coverage ? <div className="capture-note">
      {coverage.missing.length > 0 ? <details>
        <summary>Captured {coverage.saved} of {coverage.total} previously flagged steps. See what’s missing</summary>
        <ul>{coverage.missing.map(label => <li key={label}>{label}</li>)}</ul>
      </details> : <span>{coverage.total === 1 ? 'Captured the previously flagged step.' : `Captured all ${coverage.total} previously flagged steps.`}</span>}
      {incomplete && !coverage.missing.length && ' Some other steps have no screenshot.'}
    </div> : incomplete && <p className="capture-note">Some steps have no screenshot. The review covers only saved screens.</p>}
    {choosing && <ReviewSelection token={token} run={run} captures={captures} enlarge={enlarge} onClose={close} onRecorded={onRecorded} submitting={sending} setSubmitting={setSending} />}
    {latest && !choosing && <Findings review={latest} captures={captures} token={token} enlarge={enlarge} tracked={tracked}/>}
    {!choosing && tracked && <TrackedFindings key={latest?.id} run={run} captures={captures} token={token} enlarge={enlarge} onRecheck={onRecheck}/>}
    {latest && !choosing && <>
      {reviewedCount(latest) > 0 && <div className="flow-row review-foot">
        <span>Suggestions only · Test results unchanged</span>
        <button className="link-button" onClick={() => showImages(latest)}>View {screenCount(reviewedCount(latest))} <ArrowRight size={14}/></button>
      </div>}
      {previous.length > 0 && <details className="review-history" open={showHistory} onToggle={event => setShowHistory(event.currentTarget.open)}><summary>Earlier reviews ({previous.length})</summary>
        {showHistory && previous.map(review => <article key={review.id}>
          <h3>{reviewLabel(review, captures.length)}</h3><small>{formatDate(review.created_at)}</small>
          <Findings review={review} captures={captures} token={token} enlarge={enlarge}/>
          {reviewedCount(review) > 0 && <button className="link-button" onClick={() => showImages(review)}>View {screenCount(reviewedCount(review))}</button>}
        </article>)}
      </details>}
    </>}
    {!choosing && project.id === run.project_id && <AutomaticReviews compact token={token} project={project}
      target={latest?.status !== 'pending' && captures.length ? { id: run.id, count: captures.length, onRecorded } : undefined}
      recent={run.screen_reviews?.find(item => item.status === 'completed')} />}
    {viewer && <ScreenViewer {...viewer} token={token} runID={run.id} close={() => setViewer(undefined)} />}
  </section>
}
