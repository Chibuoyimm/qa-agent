import type { CoverageData, Journey, JourneyDiscovery, PreparationItem, PreparationProgress, SourceSurvey, Step } from './api'

const titles: Record<PreparationProgress['status'], string> = {
  queued: 'Setup queued', working: 'Preparing journeys', paused: 'Setup paused', failed: 'Setup interrupted',
}

export function preparationTitle(job: PreparationProgress) {
  return job.status === 'queued' && job.resume_at ? 'Waiting for repository access' : titles[job.status]
}

export function preparationActivity(job: PreparationProgress) {
  if (job.status !== 'working' || !job.activity) return ''
  const minutes = Math.floor((job.activity_seconds ?? 0) / 60)
  return minutes > 0 ? job.activity + ' · ' + minutes + ' min elapsed' : job.activity
}

export type DiscoveredJourney = {
  item: string
  name: string
  outcome: string
  steps: Step[]
  missing: string[]
  evidence: { source: SourceSurvey; paths: string[]; aliases: string[] }[]
  reused: boolean
  adapted?: string
  change?: 'new' | 'changed'
  tracked?: Journey
  savedDiffers: boolean
  preparation?: PreparationItem
}

function evidenceFor(sources: SourceSurvey[], refs: string[], preparation?: PreparationItem) {
  return sources.flatMap((source, i) => {
    const records = source.journeys.filter((_, j) => refs.includes('R' + (i + 1) + '.J' + (j + 1)))
    const extra = preparation?.sources?.find(s => s.repository === source.repository && s.commit === source.commit_sha && s.role === source.role)
    const paths = [...records.flatMap(record => record.paths), ...extra?.paths ?? []]
    return paths.length ? [{ source, paths: [...new Set(paths)], aliases: records.map(record => record.name) }] : []
  })
}

function sameSteps(left: Step[] = [], right: Step[] = []) {
  return left.length === right.length && left.every((a, i) => {
    const b = right[i]
    return a.action === b.action && a.path === b.path && a.value === b.value && a.secret_env === b.secret_env &&
      a.test_id === b.test_id && a.save_as === b.save_as && a.json_pointer === b.json_pointer && a.value_ref === b.value_ref &&
      a.locator?.role === b.locator?.role && a.locator?.name === b.locator?.name && a.locator?.label === b.locator?.label &&
      a.locator?.within_dialog === b.locator?.within_dialog && a.locator?.within_account === b.locator?.within_account
  })
}

// Match approved checks even when their parent journey has a different name.
// A name match alone is never enough to reuse a saved plan for a new check.
export function discoveryItems(scan: JourneyDiscovery, coverage: CoverageData): DiscoveredJourney[] {
  const proposal = scan.proposal
  const plan = proposal?.whole_app
  if (!proposal || !plan) return []
  const sources = plan.sources
  const prepared = new Map(plan.preparation?.items.map(item => [item.item, item]))
  const journeys = new Map(coverage.journeys.map(j => [j.name.trim().toLowerCase(), j]))
  function item(key: string, name: string, outcome: string, steps: Step[], missing: string[], refs: string[], reused: boolean, adapted?: string) {
    const approved = steps.length > 0 && coverage.scenarios.find(s =>
      s.approved && s.expected_outcome === outcome && sameSteps(s.steps, steps))
    const tracked = journeys.get(name.trim().toLowerCase()) ??
      (approved ? coverage.journeys.find(j => j.id === approved.journey_id) : undefined)
    const saved = tracked?.saved_plan
    const savedDiffers = !!saved && (saved.expected_outcome !== outcome || !sameSteps(saved.steps, steps) ||
      JSON.stringify(saved.missing_setup ?? []) !== JSON.stringify(missing))
    const preparation = prepared.get(key)
    return {
      item: key, name, outcome, steps, missing, preparation, evidence: evidenceFor(sources, refs, preparation),
      reused: reused || !!approved, adapted, tracked, savedDiffers, change: scan.changes?.[key],
    }
  }
  const ready = proposal.scenarios.map((check, i) =>
    item('ready:' + i, check.name, check.expected_outcome, check.steps, [], plan.coverage[i],
      i < (plan.reused_checks ?? 0), plan.adapted?.find(a => a.index === i)?.from_check))
  const setup = (plan.needs_setup ?? []).map((gap, i) =>
    item('setup:' + i, gap.name, gap.expected_outcome, [], gap.missing_setup, gap.source_refs, false))
  return [...ready, ...setup].sort((a,b) => Number(isTracked(a)) - Number(isTracked(b)))
}

export function isTracked(item: DiscoveredJourney) {
  return !!item.tracked || item.reused
}

export function discoveryURL(project: string) {
  return '#/coverage?project=' + encodeURIComponent(project) + '&view=discovered'
}
