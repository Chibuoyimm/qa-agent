import type { CoverageData, Scenario, ScenarioInput, Run, Step, TestingTask, Journey, JourneyScanOrigin } from './api'

export function planAnswerPrompt(answers: string[]) {
  const lines = answers.flatMap((answer, i) => answer.trim() ? [`${i + 1}. ${answer.trim()}`] : [])
  return lines.length ? ['Please use these answers to refine the test plan.', ...lines].join('\n') : ''
}

export const errorText = (error: unknown) => error instanceof Error ? error.message : 'Could not complete this request.'
export const scenarioInput = (s: ScenarioInput): ScenarioInput => ({ name: s.name, description: s.description, expected_outcome: s.expected_outcome, approved: s.approved, steps: s.steps.map(step => ({ ...step })) })
export function runCounts(run: Run) {
  const counts = { passed: 0, failed: 0, blocked: 0, error: 0, incomplete: run.scenarios.length - run.results.filter(r=>r.status!=='running').length }
  for (const result of run.results) if(result.status!=='running') counts[result.status]++
  return counts
}
// One check can also be evidence for a separately saved journey.
export function coverageGroups(data: CoverageData) {
  const latest = new Map(data.checks.map(check => [check.scenario.id, check]))
  const scenarios = new Map(data.scenarios.map(s => [s.id, s]))
  for (const check of data.checks) if (!scenarios.has(check.scenario.id)) scenarios.set(check.scenario.id, check.scenario)
  const groups = data.journeys.map(journey => ({ ...journey, scenarios: [] as Scenario[] }))
  const ungrouped = { id: '', name: 'Checks to organize', project_id: '', created_at: '', scenarios: [] as Scenario[] }
  for (const scenario of scenarios.values()) (groups.find(group => group.id === scenario.journey_id) ?? ungrouped).scenarios.push(scenario)
  for (const check of data.checks) {
    for (const id of check.saved_journey_ids ?? []) {
      const group = groups.find(item => item.id === id)
      if (group && !group.scenarios.some(item => item.id === check.scenario.id)) group.scenarios.push(check.scenario)
    }
  }
  if (ungrouped.scenarios.length) groups.push(ungrouped)
  return groups.map(group => {
    const checks = group.scenarios.map(scenario => ({ scenario, latest: latest.get(scenario.id) }))
    const attempted = checks.filter(check => check.latest).length
    const executed = checks.filter(({latest}) => latest?.last_verified || ['passed','failed'].includes(latest?.result.status ?? '')).length
    return { ...group, checks, attempted, executed }
  })
}

export const checkOutcomes = ['Passed', 'Failed', 'Inconclusive', 'Not run'] as const
export function checkOutcome(status?: string) {
  if (!status) return 'Not run'
  if (status === 'passed') return 'Passed'
  if (status === 'failed') return 'Failed'
  return 'Inconclusive'
}

export function coverageSummary(groups: ReturnType<typeof coverageGroups>) {
  const journeys = groups.filter(group => group.id)
  const untested = journeys.filter(group => !group.attempted)
  // A check can support several journeys, or have no journey at all.
  const checks = new Map(groups.flatMap(group => group.checks.map(check => [check.scenario.id, check] as const)))
  const counts = { Passed: 0, Failed: 0, Inconclusive: 0, 'Not run': 0 }
  for (const check of checks.values()) counts[checkOutcome(check.latest?.result.status)]++
  return {
    journeyCount: journeys.length,
    untested,
    checkCount: checks.size,
    attempted: checks.size - counts['Not run'],
    outcomes: checkOutcomes.map(label => ({ label, count: counts[label] })).filter(outcome => outcome.count > 0),
  }
}

export const checkCount = (count: number) => `${count} ${count === 1 ? 'check' : 'checks'}`
export function assertionKey(steps: Step[]) {
 let actor='';const keys:unknown[]=[]
 for(const step of steps){if(step.action==='use_actor')actor=step.value??'';if(step.action.startsWith('assert_'))keys.push([actor,step.action,step.test_id,step.locator?.role,step.locator?.name,step.locator?.label,step.locator?.within_dialog,step.locator?.within_account,step.locator?.within_navigation,step.path,step.json_pointer,step.value_ref,step.value??''])}
 return JSON.stringify(keys)
}
export function requiresPlanRevision(original: ScenarioInput, draft: ScenarioInput) {
  return original.expected_outcome !== draft.expected_outcome && assertionKey(original.steps) === assertionKey(draft.steps)
}
export function targetLabel(step: Step) {
  const target = step.locator?.label || (step.locator?.role ? `${step.locator.role} “${step.locator.name}”` : (step.test_id ?? 'control').replaceAll('-', ' ').replaceAll('_', ' '))
  if (step.locator?.within_navigation) return `${target} in the “${step.locator.within_navigation}” menu`
  if (step.locator?.within_account) return `${target} in the row for ${step.locator.within_account.replaceAll("_"," ")}`
  return step.locator?.within_dialog ? `${target} in “${step.locator.within_dialog}”` : target
}
export function stepLabel(step: Step): string {
  const target = targetLabel(step)
  switch (step.action) {
    case 'phase': return `Stage: ${step.value}`
    case 'use_actor': return `Continue as ${step.value}`
    case 'prepare_fixture': return `Prepare fresh test data with ${step.value?.replace(/_[a-f0-9]{16}$/, "").replaceAll("_", " ")}`
    case 'advance_fixture': return `Simulate the local event “${step.value?.replaceAll('_',' ')}” for these test accounts`
    case 'cleanup_fixture': return `Remove this run’s test data with ${step.value?.replace(/_[a-f0-9]{16}$/, "").replaceAll("_", " ")}`
    case 'capture_id': return `Save the new record identifier as ${step.save_as}`
    case 'capture_json': return `Save ${step.json_pointer} as ${step.save_as}`
    case 'assert_fixture_count': return `Check the temporary account’s ${step.path?.slice(1).replaceAll('_',' ')} total equals ${step.value}`
    case 'assert_json_count': return `Check that ${step.json_pointer} contains ${step.value} ${step.value === '1' ? 'item' : 'items'}`
    case 'remember_revision': return `Remember the record version at ${step.json_pointer}`
    case 'assert_revision_unchanged': return `Verify that the record version at ${step.json_pointer} stayed the same`
    case 'assert_json': case 'assert_json_number': return `Check saved ${step.json_pointer} equals ${step.value_ref ? `the saved ${step.value_ref}` : step.value}`
    case 'assert_link_path': return `Check for a visible link to ${step.path}`
    case 'assert_path': return `Check that the page is ${step.path}`
    case 'assert_input_limit': return `Check that ${target} allows up to ${step.value} characters`
    case 'assert_option_unavailable': return `Check that “${step.value}” cannot be selected in ${target}`
    case 'assert_control_state': {
      const state = step.locator?.role === 'switch' && step.value === 'checked' ? 'on'
        : step.locator?.role === 'switch' && step.value === 'unchecked' ? 'off' : step.value
      return `Check that ${target} is ${state}`
    }
    case 'assert_invalid': return `Check that the form flags ${target} as invalid`
    case 'assert_alert': return `Check for the alert “${step.value}”`
    case 'assert_page_text_absent': return `Check that “${step.value}” is absent from the page`
    case 'assert_text_count': return `Check that “${target}” appears ${step.value} ${step.value === '1' ? 'time' : 'times'}`
    case 'assert_metric': return `Check that “${target}” shows ${step.value}`
    case 'assert_page_text': return `Check that the page shows “${step.value}”`
    case 'assert_print': return `Select ${target} and verify the print request without printing`
    case 'assert_http_status': return `Check that a GET request to ${step.path} returns HTTP ${step.value}`
    case 'click_with_failure': return `Select ${target} and simulate ${step.value === 'network' ? 'a network failure' : 'HTTP 503'} for ${step.path}`
    case 'assert_absent': return `Check that ${target} is absent`
    case 'select_option': return `Choose ${step.value} in ${target}`
    case 'navigate': return `Open ${step.path}`
    case 'fill': return `Enter ${step.secret_env ? 'the saved test credential' : 'the configured value'} in ${target}`
    case 'click': return `Select ${target}`
    case 'assert_visible': return `Check that ${target} is visible`
    case 'assert_text': return `Check that ${target} reads “${step.value}”`
  }
}
export const assertionSummary = (steps: Step[]) => steps.filter(s => s.action.startsWith('assert_')).map(stepLabel).join('. ') + '.'
export function shortTitle(prompt: string) {
  const [sentence] = prompt.trim().split(/[.!?](?=\s|$)|\n/, 1)
  const subject = sentence.replace(/^(?:please\s+)?(?:test|check|verify)\s+(?:that\s+)?/i, '').replace(/\s+/g, ' ').trim()
  if (!subject) return 'App checks'

  // Task and journey names share a 200-byte limit. Keep the first sentence
  // intact when possible, including punctuation inside URLs and version numbers.
  const title = subject.charAt(0).toUpperCase() + subject.slice(1)
  const encoder = new TextEncoder()
  const chars = Array.from(title)
  if (chars.length <= 96 && encoder.encode(title).length <= 200) return title
  let prefix = ''
  for (const char of chars.slice(0, 95)) {
    if (encoder.encode(prefix + char + '…').length > 200) break
    prefix += char
  }
  const end = prefix.lastIndexOf(' ')
  return (end > prefix.length / 2 ? prefix.slice(0, end) : prefix).trimEnd() + '…'
}
export function runTitle(run: Run, tasks: TestingTask[], journeys: Journey[]) {
  if (run.historical_plan_scopes && run.scenarios.length > 1) {
    const ids = new Set(run.scenarios.map(s => s.journey_id))
    if (!ids.has(undefined) && ids.size > 1) return 'Approved checks across ' + ids.size + ' journeys'
  }
  const task = tasks.find(t => t.id === run.task_id)
  return journeys.find(j => j.id === task?.journey_id)?.name || task?.title || run.scenarios[0]?.name || 'App checks'
}
export function completionLabel(run: Run, id: string) {
  const status = run.results.find(result => result.scenario_id === id)?.status
  if (run.status === 'cancelled' && status !== 'passed' && status !== 'failed') return 'Cancelled before completion'
  return status
}
export function compareRuns(original: Run, next: Run) {
  const ids = [...new Set([...original.scenarios, ...next.scenarios].map(s => s.id))]
  return ids.map(id => {
    const before = completionLabel(original, id)
    const after = completionLabel(next, id)
    const changed = before === 'failed' && after === 'passed' ? 'Now passing' : before === 'failed' && after === 'failed' ? 'Still failing' : before === 'passed' && after === 'failed' ? 'New failure' : after === 'passed' ? 'Passing' : after === 'failed' ? 'Failing' : 'Unverified'
    return { id, name: next.scenarios.find(s => s.id === id)?.name || original.scenarios.find(s => s.id === id)!.name, before: before ?? 'Not completed', after: after ?? 'Not completed', changed }
  })
}
// A task can contain several journeys, and a saved journey can reuse another
// journey's check. Only fall back to the snapshot when every check agrees.
export function runJourneyID(run: Run) {
  if (run.saved_journey_id) return run.saved_journey_id
  const id = run.scenarios[0]?.journey_id
  return id && run.scenarios.every(check => check.journey_id === id) ? id : undefined
}

export function groupRuns(runs: Run[]) {
  const byID = new Map(runs.map(run => [run.id, run]))
  const groups = new Map<string, Run[]>()
  for (const run of runs) {
    let root = run
    const seen = new Set<string>()
    while (root.source_run_id && !seen.has(root.id)) {
      const parent = byID.get(root.source_run_id)
      if (!parent || parent.project_id !== run.project_id) break
      seen.add(root.id)
      root = parent
    }
    // A failed-only rerun may contain just one check from a multi-journey run.
    // If its parent is outside the history window, don't infer a journey from it.
    const journey = !root.source_run_id && runJourneyID(root)
    const key = run.project_id + (journey ? '/journey/' + journey : '/run/' + (root.source_run_id || root.id))
    const group = groups.get(key)
    if (group) group.push(run)
    else groups.set(key, [run])
  }
  const newest = (a: Run, b: Run) => b.created_at.localeCompare(a.created_at)
  return [...groups.values()].map(group => group.sort(newest)).sort((a,b) => newest(a[0], b[0]))
}

export function journeySummary(steps: Step[]) {return {actors:[...new Set(steps.filter(s=>s.action==='use_actor').map(s=>s.value!))],phases:steps.filter(s=>s.action==='phase').map(s=>s.value!),fixture:steps.find(s=>s.action==='prepare_fixture')?.value,assertions:steps.filter(s=>s.action.startsWith('assert_')).length}}

export function journeyStages(steps: Step[], result: Run['results'][number] | undefined, running: boolean) {
 const groups: {name:string; indexes:number[]; actors:string[]}[]=[]
 let group:typeof groups[number]|undefined,actor=''
 for(const [index,step] of steps.entries()) {
  if(step.action==='use_actor')actor=step.value??''
  if(step.action==='prepare_fixture'||step.action==='cleanup_fixture'||step.action==='phase') {group={name:step.action==='prepare_fixture'?'Prepare fresh test data':step.action==='cleanup_fixture'?'Clean up test data':step.value??'Journey stage',indexes:[],actors:[]};groups.push(group)}
  if(group){group.indexes.push(index);if(actor&&!['phase','prepare_fixture','cleanup_fixture','use_actor'].includes(step.action)&&!group.actors.includes(actor))group.actors.push(actor)}
 }
 return groups.map(group=>{
  const records=group.indexes.map(index=>result?.step_results?.find(r=>r.index===index))
  const failed=records.find(r=>r&&['failed','error','blocked'].includes(r.status))
  const passed=records.filter(r=>r?.status==='passed').length
  const status=failed?.status??(records.every(r=>r?.status==='not_run')?'not_run':passed===records.length?'passed':running?(passed?'running':'pending'):'unfinished')
  return {...group,status,passed,total:records.length}
 })
}


export const noProjectRepositories = 'Connect a repository to let QA Agent discover this app’s journeys.'

export function requestsWholeApp(prompt: string) {
  const text = prompt.toLowerCase().replace(/[’']/g, '').replace(/[-–]/g, ' ')
  return !/\b(?:dont|do not|avoid|skip)\s+(?:test(?:ing)?\s+)?(?:the\s+)?(?:whole|entire|full)\b/.test(text) &&
    /\b(?:(?:whole|entire|full)\s+(?:app(?:lication)?|platform|product|system|site|website)|(?:all|every)\s+(?:(?:the|user|customer|project|main|critical)\s+)*(?:journeys?|flows?|workflows?|repos(?:itories)?)|app wide|end to end across the app)\b/.test(text)
}

export function scopeLabel(run: Run) {
  if (run.historical_plan_scopes) return ''
  const gaps = run.plan_scopes?.flatMap(scope => scope.needs_setup ?? []) ?? []
  const omitted = run.plan_scopes?.flatMap(scope => scope.omitted ?? []) ?? []
  const label = [
    gaps.length && `${gaps.length} ${gaps.length === 1 ? 'journey needed' : 'journeys needed'} setup`,
    omitted.length && `${checkCount(omitted.length)} left out`,
    run.plan_scopes?.some(p => p.unknown_selection) && 'Original selection unavailable',
  ].filter(Boolean).join(' · ')
  return label ? `${label} · ${gaps[0] ?? omitted[0] ?? ''}`.replace(/ · $/, '') : ''
}

// The individual review and its parent plan share one suggestion. New scans
// and unrelated chat drafts, even ones with identical titles, remain distinct.
function planItemKey(turn: string, item: string, origin?: JourneyScanOrigin) {
  if (origin?.item?.startsWith('partial:') && item === 'setup:0') {
    return 'scan/' + origin.version + '/setup:' + origin.item.slice('partial:'.length)
  }
  return origin ? 'scan/' + origin.version + '/' + (origin.item || item) : turn + '/' + item
}

export function savedPlanItem(journeys: Journey[], turn: string, item: string, origin?: JourneyScanOrigin) {
  const key = planItemKey(turn, item, origin)
  return journeys.find(({saved_plan: plan}) => plan && planItemKey(plan.turn_id, plan.item, plan.scan_origin) === key)
}

// Show a pending item once, on its latest review. Never change the historical
// record of what an individual run omitted or couldn't execute.
export function untrackedGaps(data: CoverageData) {
  const seen = new Set(data.journeys.flatMap(({saved_plan: plan}) => plan
    ? [planItemKey(plan.turn_id, plan.item, plan.scan_origin)] : []))
  return (data.plans ?? []).map(scope => {
    function pending(item: string) {
      const key = planItemKey(scope.turn_id, item, scope.scan_origin)
      if (seen.has(key)) return false
      seen.add(key)
      return true
    }
    return {
      ...scope,
      awaiting_review: scope.awaiting_review?.filter((_,i) => pending('ready:' + i)),
      needs_setup: scope.needs_setup.filter((_,i) => pending('setup:' + i)),
    }
  }).filter(scope => scope.needs_setup.length || scope.awaiting_review?.length || scope.omitted?.length || scope.unknown_selection)
}

export function matchesJourney(query: string, terms: string[]) {
  const text = terms.join(' ').toLowerCase()
  const phrase = query.toLowerCase().trim()
  if (text.includes(phrase)) return true
  const words = (value: string) => value.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
    .map(w => w.replace(/^(.{3,}?)(?:ance|ing|ed|s)$/, '$1'))
  const available = new Set(words(text))
  const wanted = words(phrase)
  return wanted.length > 0 && wanted.every(term => available.has(term))
}

export function setupAreas(lines: string[]) {
  const text = lines.join(' ')
  const areas = []
  if (/callback|webhook|inbox|mailbox|provider sandbox/i.test(text)) areas.push('External services')
  if (/account|credential|signed.in|user role|sign.in|login/i.test(text)) areas.push('Accounts & access')
  if (/fixture|seed|reset|test data|record|pending (?:guest )?order/i.test(text)) areas.push('Test data')
  if (/deployment|test id|locator|origin|endpoint|route/i.test(text)) areas.push('App configuration')
  if (areas.length) return areas
  return ['Other requirements']
}
