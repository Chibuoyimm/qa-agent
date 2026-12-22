import { providerName, type AiConfig, type Run, type ScreenIssue, type ScreenReview, type ScreenSample } from './api'

export const maxReviewImages = 12
export type Capture = {
  id: string
  priority?: boolean
  runID?: string
  label?: string
  batch?: number
  sources: { scenario_id?: string; check: number; step: number; name: string }[]
}

// A missing file keeps its place in screen_ids so later findings stay
// attached to the right evidence. Only labelled screens were reviewed.
function reviewedIDs(review: ScreenReview) {
  if (review.status === 'completed') return review.screen_ids
  if (!review.batch_sizes?.length) return []
  return review.screen_ids.filter((_, index) => review.screen_labels?.[index])
}

export function findingCount(review: ScreenReview) {
  return review.finding_groups?.length ?? review.findings.length
}

const priority = { high: 0, medium: 1, low: 2 }

export function sampleCapture(sample: ScreenSample): Capture {
  return { id: sample.screen_id, runID: sample.run_id, label: sample.label, batch: sample.batch, sources: sample.sources }
}

export function issueGroups(issues: ScreenIssue[]) {
  const open = issues.filter(issue => issue.status !== 'fixed')
    .sort((a, b) => priority[a.priority] - priority[b.priority] || Date.parse(b.last_seen) - Date.parse(a.last_seen))
  const fixed = issues.filter(issue => issue.status === 'fixed')
  const waiting = open.filter(issue => issue.status === 'unverified').length
  const fresh = open.filter(issue => issue.status === 'new').length
  const repeated = open.length - waiting - fresh
  return { open, fixed, fresh, repeated, waiting }
}

export function orderedFindings(review: ScreenReview) {
  // Group references are one-based positions in findings, not screen IDs.
  // The server puts the most urgent example first in each group.
  const groups = review.finding_groups?.map(group => group.map(n => review.findings[n - 1])) ??
    review.findings.map(finding => [finding])
  return groups.sort((a, b) => priority[a[0].priority] - priority[b[0].priority])
}

export function reviewedCount(review: ScreenReview) {
  return reviewedIDs(review).length
}

export function reviewedImages(review: ScreenReview, captures: Capture[]): Capture[] {
  const byID = new Map(captures.map(item => [item.id, item]))
  const labels = new Map(review.screen_ids.map((id, index) => [id, review.screen_labels?.[index]]))
  const batches = review.batch_sizes?.flatMap((size, index) => Array<number>(size).fill(index + 1))
  return reviewedIDs(review).flatMap((id, index) => {
    const capture = byID.get(id)
    return capture ? [{ ...capture, label: labels.get(id), batch: batches?.[index] }] : []
  })
}

export function initialSelection(run: Run, captures: Capture[]) {
  const reviewed = new Set(run.screen_reviews?.flatMap(reviewedIDs))
  const remaining = captures.filter(c => !reviewed.has(c.id))
  // Offer the next batch first. Repeating all screens is only the default
  // once each one has been reviewed at least once.
  const ordered = remaining.length ? [...remaining, ...captures.filter(c => reviewed.has(c.id))] : captures
  const first = (remaining.length ? remaining : captures).slice(0, maxReviewImages)
  return { ordered, reviewed, selectedIDs: new Set(first.map(c => c.id)) }
}

// Count exact steps, not images. Identical views can cover several visits.
export function recheckCoverage(run: Run) {
  const targets = run.priority_screen_steps
  if (!targets || run.status === 'cancelled') return
  const results = new Map(run.results.map(result => [result.scenario_id, result]))
  const missing: string[] = []
  let total = 0
  run.scenarios.forEach(({ id }, index) => {
    for (const step of targets[id] ?? []) {
      total++
      if (!results.get(id)?.review_screens?.some(s => s.step === step)) {
        missing.push(`Check ${index + 1} · Step ${step}`)
      }
    }
  })
  if (total) return { total, saved: total - missing.length, missing }
}

// Lead with the requested occurrence on a shared preview. Keep check order
// within each group even if results arrived out of order.
export function reviewCaptures(run: Run) {
  const captures = new Map<string, Capture>()
  const results = new Map(run.results.map(result => [result.scenario_id, result]))
  run.scenarios.forEach((scenario, index) => {
    for (const { step, sha256 } of results.get(scenario.id)?.review_screens ?? []) {
      const capture: Capture = captures.get(sha256) ?? { id: sha256, sources: [] }
      const source = { check: index + 1, step, name: scenario.name }
      if (!capture.priority && run.priority_screen_steps?.[scenario.id]?.includes(step)) {
        capture.priority = true
        capture.sources.unshift(source)
      } else {
        capture.sources.push(source)
      }
      captures.set(sha256, capture)
    }
  })
  return Array.from(captures.values()).sort((a, b) => Number(!!b.priority) - Number(!!a.priority))
}

export function sourceLabel(capture: Capture) {
  const first = capture.sources[0]
  if (!first) return capture.label || 'Earlier screen'
  const other = capture.sources.length - 1
  return `Check ${first.check} · Step ${first.step}${other ? ' · +' + other + ' more' : ''}`
}

export function reviewSummary(run: Run) {
  const review = run.screen_reviews?.[0]
  const { open, fixed, waiting } = issueGroups(run.screen_issues ?? [])
  const summary = [
    open.length && (open.length === 1 ? '1 open visual finding' : open.length + ' open visual findings'),
    waiting && waiting + ' awaiting verification',
    fixed.length && fixed.length + ' verified fixed',
  ].filter(Boolean).join(' · ')
  if (!review) return summary
  if (review.status === 'completed' && summary) return summary
  const current = attemptSummary(review)
  return summary ? current + ' · ' + summary : current
}

function attemptSummary(review: ScreenReview) {
  const count = reviewedCount(review)
  if (count && review.status !== 'completed') {
    const progress = count + ' of ' + review.screen_ids.length + ' screens'
    return review.status === 'pending' ? progress + ' reviewed…' : 'Partial UX review · ' + progress
  }
  if (review.status === 'skipped') return 'Screen review skipped'
  if (review.queued) return 'Screen review queued'
  if (review.status === 'pending') return 'Reviewing screens…'
  if (review.status === 'failed') return 'Screen review unavailable'
  const findings = findingCount(review)
  if (!findings) return 'No visual issues flagged'
  return findings === 1 ? '1 visual finding' : `${findings} visual findings`
}

export type ReviewConnection = {
  provider: ScreenReview['provider']
  mode: 'managed' | 'byok' | 'chatgpt'
  label: string
  models: string[]
  profileID?: string
}

export function lastSuccessfulReview(runs: Run[], projectID: string) {
  let latest: ScreenReview | undefined
  for (const run of runs) {
    if (run.project_id !== projectID) continue
    const review = run.screen_reviews?.find(item => item.status === 'completed')
    if (review && (!latest || Date.parse(review.created_at) > Date.parse(latest.created_at))) latest = review
  }
  return latest
}

export function reviewConnections(config: AiConfig, automatic = false) {
  const connections: ReviewConnection[] = []
  const chat = config.chatgpt
  const account = chat?.profiles?.find(p => p.connected && p.sharing && p.id === chat.active_profile_id)
  if (chat?.enabled && account) {
    connections.push({ provider: 'openai', mode: 'chatgpt', label: 'ChatGPT · ' + (account.label || account.email || 'Your plan'), models: [], profileID: account.id })
  }
  for (const { provider, models, managed_available, byok_available } of config.providers ?? []) {
    if (!models.length || provider === 'opencode-go') continue
    if (managed_available) connections.push({ provider, mode: 'managed', label: providerName(provider) + ' · Workspace', models })
    if (byok_available && !automatic) connections.push({ provider, mode: 'byok', label: providerName(provider) + ' · Your API key', models })
  }
  return connections
}
