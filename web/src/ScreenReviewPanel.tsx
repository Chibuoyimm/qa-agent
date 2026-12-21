import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, ChevronDown, Expand, LoaderCircle, ScanEye, X, ZoomIn, ZoomOut } from 'lucide-react'
import { formatDate, providerName, type Project, type Run, type ScreenReview } from './api'
import AutomaticReviews from './AutomaticReviews'
import { reviewCaptures, reviewedImages, sourceLabel, type Capture } from './screenReview'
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

function Findings({ review, captures, token, enlarge }: {
  review: ScreenReview; captures: Capture[]; token: string; enlarge: (capture: Capture, items: Capture[]) => void
}) {
  const images = reviewedImages(review, captures)
  if (review.status === 'skipped' || review.status === 'failed') return <p role="status">{review.reason || 'The review didn’t finish. No conclusions were recorded.'}</p>
  if (review.queued) return <p className="review-progress" role="status"><LoaderCircle size={16} className="spin"/> Waiting to review these screens. You can leave this page.</p>
  if (review.status === 'pending') return <p className="review-progress" role="status"><LoaderCircle size={16} className="spin"/> Reviewing {screenCount(review.screen_ids.length)} with {review.model}…</p>
  if (review.findings.length === 0) return <p>The model didn’t flag any issues in the selected screens. Other states were outside this review.</p>
  return <div className="visual-findings">{review.findings.map((finding, index) => {
    const id = review.screen_ids[finding.screen - 1]
    const capture = images.find(c => c.id === id)
    return <details key={index} open={index === 0}>
      <summary>
        <span className="visual-priority" data-priority={finding.priority}>{finding.priority}</span>
        <strong>{finding.title}</strong>
        {capture && <span className="visual-source">{sourceLabel(capture)}</span>}
        <ChevronDown size={17} aria-hidden="true" />
      </summary>
      <div className="visual-evidence">
        {capture && <button className="finding-preview" onClick={() => enlarge(capture, images)} aria-label={'View ' + sourceLabel(capture)}>
          <ScreenImage token={token} runID={review.run_id} capture={capture}/>
          <span><Expand size={14}/>{capture.label ?? 'View screen ' + finding.screen}</span>
        </button>}
        <div>
          <p><strong>{finding.category}</strong> · {finding.observation}</p>
          <p>{finding.impact}</p>
          <p className="visual-suggestion"><strong>Suggested change</strong>{finding.suggestion}</p>
        </div>
      </div>
    </details>
  })}</div>
}

function reviewLabel(review: ScreenReview, total: number) {
  const findings = review.findings.length === 1 ? '1 finding' : review.findings.length + ' findings'
  const status = { completed: findings, pending: review.queued ? 'Queued' : 'Reviewing', failed: 'Unavailable', skipped: 'Skipped' }
  const count = review.screen_ids.length
  const coverage = count < total ? count + ' of ' + screenCount(total) : screenCount(count)
  return [review.automatic && 'Automatic', status[review.status], count && coverage, providerName(review.provider), review.model].filter(Boolean).join(' · ')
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
    {incomplete && <p className="screen-warning">Some screens couldn’t be captured. Only available previews can be reviewed.</p>}
    {choosing && <ReviewSelection token={token} run={run} captures={captures} enlarge={enlarge} onClose={close} onRecorded={onRecorded} submitting={sending} setSubmitting={setSending} />}
    {latest && !choosing && <>
      <Findings review={latest} captures={captures} token={token} enlarge={enlarge}/>
      {latest.status === 'completed' && <div className="flow-row review-foot">
        <span>Suggestions only · Test results unchanged</span>
        <button className="link-button" onClick={() => showImages(latest)}>View {screenCount(latest.screen_ids.length)} <ArrowRight size={14}/></button>
      </div>}
      {previous.length > 0 && <details className="review-history" open={showHistory} onToggle={event => setShowHistory(event.currentTarget.open)}><summary>Earlier reviews ({previous.length})</summary>
        {showHistory && previous.map(review => <article key={review.id}>
          <h3>{reviewLabel(review, captures.length)}</h3><small>{formatDate(review.created_at)}</small>
          <Findings review={review} captures={captures} token={token} enlarge={enlarge}/>
          {review.status === 'completed' && <button className="link-button" onClick={() => showImages(review)}>View {screenCount(review.screen_ids.length)}</button>}
        </article>)}
      </details>}
    </>}
    {!choosing && project.id === run.project_id && <AutomaticReviews compact token={token} project={project}
      recent={run.screen_reviews?.find(item => item.status === 'completed')} />}
    {viewer && <ScreenViewer {...viewer} token={token} runID={run.id} close={() => setViewer(undefined)} />}
  </section>
}
