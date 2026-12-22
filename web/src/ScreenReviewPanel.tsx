import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, ChevronDown, Expand, LoaderCircle, ScanEye, X, ZoomIn, ZoomOut } from 'lucide-react'
import { formatDate, providerName, type Project, type Run, type ScreenFinding, type ScreenReview } from './api'
import AutomaticReviews from './AutomaticReviews'
import { findingCount, orderedFindings, reviewCaptures, reviewedCount, reviewedImages, sourceLabel, type Capture } from './screenReview'
import ReviewSelection, { ScreenImage } from './ReviewSelection'

type PanelProps = {
  token: string
  run: Run
  project: Project
  onRecorded: (review: ScreenReview) => void
}

function screenCount(count: number) {
  return count === 1 ? '1 screen' : count + ' screens'
}

function ScreenViewer({ token, runID, items, initial, close }: {
  token: string; runID: string; items: Capture[]; initial: Capture; close: () => void
}) {
  const [index, setIndex] = useState(() => items.findIndex(item => item.id === initial.id))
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
    <div key={current.id} className="screen-canvas" data-zoomed={zoomed} tabIndex={zoomed ? 0 : undefined}>
      <ScreenImage token={token} runID={runID} capture={current} />
    </div>
    <footer aria-live="polite">{current.label && <h3>{current.label}</h3>}{current.sources.map(s => <p key={s.check + '-' + s.step}>
      <strong>Check {s.check} · Step {s.step}</strong> · {s.name}
    </p>)}</footer>
  </dialog>
}

function Finding({ group, review, images, token, enlarge, expanded }: {
  group: ScreenFinding[]; review: ScreenReview; images: Capture[]; token: string; expanded: boolean
  enlarge: (capture: Capture, items: Capture[]) => void
}) {
  const [selected, setSelected] = useState(0)
  const [lead] = group
  const finding = group[selected] ?? lead
  const examples = group.map(item => images.find(c => c.id === review.screen_ids[item.screen - 1]))
  const capture = examples[selected]
  const checks = new Set(examples.flatMap(image => image?.sources.map(source => source.check) ?? []))
  const grouped = group.length > 1
  return <details open={expanded}>
    <summary>
      <span className="visual-priority" data-priority={lead.priority}>{lead.priority}</span>
      <strong>{lead.title}</strong>
      {grouped
        ? <span className="visual-source">{screenCount(group.length)} · {checks.size === 1 ? '1 check' : checks.size + ' checks'}</span>
        : capture && <span className="visual-source">{sourceLabel(capture)}</span>}
      <ChevronDown size={17} aria-hidden="true" />
    </summary>
    {grouped && <div className="finding-examples" role="group" aria-label="Screens showing this issue">
      {group.map((example, i) => <button key={example.screen} type="button" aria-pressed={i === selected}
        onClick={() => setSelected(i)}>
        Screen {example.screen}{examples[i]?.batch && <span> · Batch {examples[i]?.batch}</span>}
      </button>)}
    </div>}
    <div className="visual-evidence" aria-live={grouped ? 'polite' : undefined}>
      {capture && <button className="finding-preview" onClick={() => enlarge(capture, images)} aria-label={'View ' + sourceLabel(capture)}>
        <ScreenImage token={token} runID={review.run_id} capture={capture}/>
        <span><Expand size={14}/>{capture.label ?? 'View screen ' + finding.screen}</span>
      </button>}
      <div>
        {grouped && capture && <p className="visual-source">{sourceLabel(capture)}
          {finding.priority !== lead.priority && ' · ' + finding.priority + ' priority here'}</p>}
        {finding !== lead && finding.title !== lead.title && <h4>{finding.title}</h4>}
        <p><strong>{finding.category}</strong> · {finding.observation}</p>
        <p>{finding.impact}</p>
        <p className="visual-suggestion"><strong>Suggested change</strong>{finding.suggestion}</p>
      </div>
    </div>
  </details>
}

function Findings({ review, captures, token, enlarge }: {
  review: ScreenReview; captures: Capture[]; token: string; enlarge: (capture: Capture, items: Capture[]) => void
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
    {review.status === 'completed' && !review.findings.length && <p>The model didn’t flag any issues in the reviewed screens.</p>}
    {review.findings.length > 0 && <div className="visual-findings">
      {orderedFindings(review).map((group, index) =>
        <Finding key={review.id + '-' + group[0].screen + '-' + group[0].title}
          group={group} review={review} images={images} token={token} enlarge={enlarge} expanded={index === 0} />
      )}
    </div>}
  </>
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

export default function ScreenReviewPanel({ token, run, project, onRecorded }: PanelProps) {
  const [choosing, setChoosing] = useState(false)
  const [sending, setSending] = useState(false)
  const [showHistory, setShowHistory] = useState(false)
  const [viewer, setViewer] = useState<{ initial: Capture; items: Capture[] }>()
  const toggle = useRef<HTMLButtonElement>(null)
  const captures = reviewCaptures(run)
  const [latest, ...previous] = run.screen_reviews ?? []
  const incomplete = run.results.some(r => r.screen_capture_incomplete)
  if (!['passed', 'failed', 'blocked', 'error'].includes(run.status)) return null
  if (!captures.length && !latest && !incomplete) return null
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
        <p>{latest && !choosing ? reviewLabel(latest, captures.length) : captures.length ? `Review ${screenCount(captures.length)} for confusing feedback, layout and navigation.` : 'No masked screens available.'}</p>
      </div>
      {!!captures.length && latest?.status !== 'pending' && <button className="button button-outline" ref={toggle}
        aria-expanded={choosing} disabled={sending} onClick={() => choosing ? close() : setChoosing(true)}>
        {sending ? 'Reviewing…' : choosing ? 'Close selection' : choose}
      </button>}
    </header>
    {incomplete && <p className="capture-note">Some steps have no screenshot. The review covers only saved screens.</p>}
    {choosing && <ReviewSelection token={token} run={run} captures={captures} enlarge={enlarge} onClose={close} onRecorded={onRecorded} submitting={sending} setSubmitting={setSending} />}
    {latest && !choosing && <>
      <Findings review={latest} captures={captures} token={token} enlarge={enlarge}/>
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
