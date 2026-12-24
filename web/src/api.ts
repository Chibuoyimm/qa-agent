export type StepAction = 'navigate' | 'fill' | 'click' | 'assert_text' | 'assert_visible' | 'assert_absent' | 'assert_invalid' | 'assert_control_state' | 'assert_input_limit' | 'assert_text_count' | 'assert_metric' | 'assert_option_unavailable' | 'assert_alert' | 'assert_page_text' | 'assert_page_text_absent' | 'assert_print' | 'assert_http_status' | 'click_with_failure' | 'assert_path' | 'assert_link_path' | 'select_option' | 'phase' | 'use_actor' | 'prepare_fixture' | 'advance_fixture' | 'cleanup_fixture' | 'capture_id' | 'capture_json' | 'assert_json' | 'assert_json_number' | 'assert_fixture_count' | 'assert_json_count' | 'remember_revision' | 'assert_revision_unchanged'

export type ElementLocator = { within_account?: string; within_navigation?: string; within_dialog?: string; role?: string; name?: string; label?: string }

export type Step = {
  action: StepAction
  save_as?: string
  json_pointer?: string
  value_ref?: string
  path?: string
  test_id?: string
  locator?: ElementLocator
  value?: string
  secret_env?: string
}

export type ScenarioInput = {
  name: string
  description: string
  expected_outcome: string
  approved: boolean
  steps: Step[]
}

export type TemporaryAccount = { alias: string; role: string; verification: string; status: string; country?: string }
export type FixtureProfile = { accounts?: TemporaryAccount[]; sample_accounts?: number; record_ids?: string[]; counts?: string[]; transition?: string; id: string; name: string; description: string; origins: string[]; secret_refs: string[] }

export type Project = {
  id: string
  name: string
  base_url: string
  created_at: string
}

export type Scenario = ScenarioInput & {
  journey_version?: number
  journey_id?: string
  task_id?: string
  id: string
  project_id: string
  created_at: string
}

export type ResultStatus = 'passed' | 'failed' | 'blocked' | 'error'
export type RunStatus = 'queued' | 'running' | ResultStatus | 'cancelled'
export type RunMode = 'advisory' | 'blocking'
export type Gate = 'pending' | 'pass' | 'warn' | 'fail'

export type Artifact = { kind: 'screenshot' | 'video'; path: string; actor?: string }
export type ExecutionStepResult = { index: number; action: StepAction; status: ResultStatus | 'not_run'; duration_ms: number; message?: string; observed?: string }
export type UXNote = { step: number } & (
  | { kind: 'technical_max_length' | 'technical_min_length'; limit: number }
  | { kind: 'technical_type' | 'exception' | 'raw_error' }
)
export type ScreenFinding = {
  screen: number
  same_as?: number
  category: 'clarity' | 'navigation' | 'layout' | 'feedback' | 'readability' | 'consistency'
  priority: 'high' | 'medium' | 'low'
  title: string
  observation: string
  impact: string
  suggestion: string
}
export type ScreenSample = {
  run_id: string
  review_id: string
  screen_id: string
  screen: number
  label: string
  batch?: number
  reviewed_at: string
  sources: { scenario_id: string; check: number; step: number; name: string }[]
}
export type ScreenIssue = {
  id: string
  status: 'new' | 'repeated' | 'unverified' | 'fixed' | 'reopened'
  first_seen: string
  last_seen: string
  priority: ScreenFinding['priority']
  evidence: (ScreenSample & { finding: ScreenFinding })[]
  proof?: (ScreenSample & { change: string })[]
}
export type ScreenReview = {
  id: string
  run_id: string
  provider: Exclude<AiProvider, 'opencode-go'>
  model: string
  screen_ids: string[]
  screen_labels: string[]
  status: 'pending' | 'completed' | 'failed' | 'skipped'
  automatic?: boolean
  compare_findings?: boolean
  requested?: boolean
  batch_sizes?: number[]
  finding_groups?: number[][]
  queued?: boolean
  reason?: string
  findings: ScreenFinding[]
  created_at: string
}
export type ScreenReviewSettings = { enabled: false } | {
  enabled: true
  all_screens?: boolean
  compare_findings?: boolean
  provider: ScreenReview['provider']
  model: string
  credential_mode: 'managed' | 'chatgpt'
  chatgpt_profile_id?: string
}
export type ScenarioResult = {
  review_screens?: { step: number; sha256: string }[]
  screen_capture_incomplete?: boolean
  step_results?: ExecutionStepResult[]
  ux_notes?: UXNote[]
  scenario_id: string
  status: ResultStatus | 'running'
  message: string
  duration_ms: number
  artifacts: Artifact[]
}

export type JourneyScanOrigin = { version: string; item?: string }
export type PlanScope = {
  scan_origin?: JourneyScanOrigin
  title: string
  task_id: string
  turn_id: string
  needs_setup: string[]
  awaiting_review?: string[]
  omitted: string[] | null
  unknown_selection?: boolean
  sources?: {repository:string; commit_sha?:string; ref?:string; status?:string}[]
}
export type Run = {
  priority_screen_steps?: Record<string, number[]>
  screen_reviews?: ScreenReview[]
  screen_issues?: ScreenIssue[]
  saved_journey_id?: string
  plan_scopes?: PlanScope[]
  historical_plan_scopes?: boolean
  release?: Pick<Release, "id" | "deployment_key" | "repositories">
  task_id?: string
  source_run_id?: string
  id: string
  project_id: string
  base_url: string
  mode: RunMode
  status: RunStatus
  gate: Gate
  scenarios: Scenario[]
  results: ScenarioResult[]
  created_at: string
  started_at?: string
  finished_at?: string
}

export type ReleaseRepository = {
  provider?: RepositoryProvider
  snapshot_id: string
  repository: string
  role: RepositoryRole
  commit_sha: string
  content_sha256: string
  paths: string[]
}

export type Release = {
  id: string
  project_id: string
  deployment_key: string
  base_url: string
  mode: RunMode
  repositories: ReleaseRepository[]
  run: Run
  created_at: string
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
    this.name = 'ApiError'
  }
}

export async function api<T>(token: string, path: string, options: RequestInit = {}): Promise<T> {
  let response: Response
  try {
    response = await fetch(path, {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...options.headers,
      },
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    throw new ApiError('Couldn’t reach the workspace. Check your connection and try again.', 0)
  }

  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: unknown } | null
    const message = typeof body?.error === 'string' ? body.error : `Request failed (${response.status})`
    throw new ApiError(message, response.status)
  }
  if (response.status === 204) return undefined as T
  return response.json() as Promise<T>
}

export const isActive = (status: RunStatus) => status === 'queued' || status === 'running'

export function formatDate(value?: string, withSeconds = false): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return `${new Intl.DateTimeFormat('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
    second: withSeconds ? '2-digit' : undefined, hour12: false, timeZone: 'Africa/Lagos',
  }).format(date)} WAT`
}

export function shortId(id: string): string {
  return id.length > 12 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id
}

export const controlStates = { checked: 'On or checked', unchecked: 'Off or unchecked', enabled: 'Enabled', disabled: 'Disabled' }
export const supportedStatuses = ['200', '401', '403', '404', '410', '422']
export const defaultStep = (action: StepAction): Step => {
  switch (action) {
    case 'navigate': return { action, path: '/' }
    case 'fill': return { action, test_id: '', value: '' }
    case 'click': case 'assert_print': return { action, test_id: '' }
    case 'assert_http_status': return { action, path: '/', value: '200' }
    case 'click_with_failure': return { action, test_id: '', path: '/', value: 'network' }
    case 'assert_control_state': return { action, test_id: '', value: 'checked' }
    case 'assert_text_count': case 'assert_metric': return { action, locator: { label:'' }, value: '' }
    case 'assert_input_limit': case 'assert_option_unavailable': case 'assert_text': return { action, test_id: '', value: '' }
    case 'assert_visible': case 'assert_absent': case 'assert_invalid': return { action, test_id: '' }
    case 'assert_alert': case 'assert_page_text': case 'assert_page_text_absent': return { action, value: '' }
    case 'phase': case 'use_actor': case 'prepare_fixture': case 'advance_fixture': case 'cleanup_fixture': return { action, value: '' }
    case 'assert_path': case 'assert_link_path': return { action, path: '/' }
    case 'capture_id': return { action, path: '/', save_as: '' }
    case 'capture_json': return { action, path: '/', save_as: '', json_pointer: '/id' }
    case 'assert_fixture_count': return { action, path: '/', value: '0' }
    case 'assert_json_count': return { action, path: '/', json_pointer: '/items', value: '0' }
    case 'remember_revision': case 'assert_revision_unchanged': return { action, path: '/', json_pointer: '/updated_at' }
    case 'assert_json': case 'assert_json_number': return { action, path: '/', json_pointer: '/status', value: '' }
    case 'select_option': return { action, test_id: '', value: '' }
  }
}

export const emptyScenario = (): ScenarioInput => ({
  name: '', description: '', expected_outcome: '', approved: false,
  steps: [{ action: 'navigate', path: '/' }, { action: 'assert_visible', test_id: '' }],
})

export type AiProvider = 'openai' | 'anthropic' | 'google' | 'opencode-go'
export const providerName = (provider: AiProvider): string => ({ openai: 'OpenAI', anthropic: 'Anthropic', google: 'Google Gemini', 'opencode-go': 'OpenCode Go' })[provider]

export type AiProviderConfig = {
  provider: AiProvider
  models: string[]
  managed_available: boolean
  byok_available: boolean
}

export type AiConfig = {
  providers?: AiProviderConfig[]
  provider: 'openai'
  models: string[]
  managed_available: boolean
  byok_available: boolean
  chatgpt?: ChatGptStatus
  opencode_enabled?: boolean
}

export type OpenCodeStatus = {
  enabled: boolean
  connected: boolean
  models: { id: string; name: string }[]
}

export type DiscoveryModel = {
  provider: AiProvider
  model: string
  credential_mode: 'managed' | 'chatgpt' | 'opencode'
  chatgpt_profile_id?: string
  prepare_setup?: boolean
}

export type PreparationProgress = {
  status: 'queued' | 'working' | 'paused' | 'failed'
  total: number
  finished: number
  ready: number
  partial: number
  reviewed?: (Pick<PreparationItem, 'item' | 'status'> & { summary?: string })[]
  current?: string
  activity?: string
  activity_seconds?: number
  resume_at?: string
  problem?: string
}
export type SetupSource = { repository: string; role?: string; ref?: string; provider?: string; commit?: string; paths: string[]; note?: string; limited?: boolean }
type AdaptedCheck = { index: number; from_check: string; setup_steps: number; from_earlier_draft?: boolean }
export type PreparationItem = {
  item: string
  answered?: string[]
  retry_problem?: string
  status: 'ready' | 'partial' | 'blocked' | 'failed'
  summary: string
  missing?: string[]
  sources?: SetupSource[]
  check?: ScenarioInput
  adapted?: AdaptedCheck
}

export type JourneyDiscovery = {
  settings?: DiscoveryModel
  setup?: PreparationProgress
  status: 'off' | 'waiting' | 'queued' | 'scanning' | 'ready' | 'failed'
  version?: string
  progress?: string
  completed_at?: string
  task_id?: string
  turn_id?: string
  proposal?: AiProposalResponse
  changes?: Record<string, 'new' | 'changed'>
  ready_count?: number
  setup_count?: number
  sources?: { repository: string; role: string; status: SourceSurvey['status']; files: number; batches: number; batches_read: number }[]
}

export type ChatGptProfile = {
  id: string
  email: string
  label: string
  connected: boolean
  sharing: boolean
}

export type ChatGptStatus = {
  enabled: boolean
  active_profile_id: string
  profiles: ChatGptProfile[]
  login?: { id: string; status: string; message: string }
  message?: string
}

export type ChatGptModel = { slug: string; display_name: string }
export type ChatGptLogin = { id: string; auth_url: string; expires_at: string }

export type ProjectSource = {checked_at?:string; checked_commit?:string; surveyed_at?:string; survey_status?:string; survey_commit?:string; id: string; repository: string; provider: RepositoryProvider; role: RepositoryRole; ref: string; has_saved_access: boolean}
export type SourceSurvey = {
  source_id: string; repository: string; provider: string; role: string; ref: string; commit_sha: string
  batches?: number; batches_read?: number; inventory_excluded?: number; excluded_content?: number; eligible_files?: number; status: 'scanning' | 'live' | 'saved' | 'no_files' | 'unavailable'; note?: string; paths: string[]
  journeys: {name: string; evidence: string; paths: string[]; from_earlier_draft?: boolean}[]; gaps: string[]
}
export type SetupJourney = {
  name: string
  expected_outcome: string
  missing_setup: string[]
  source_refs: string[]
}
export type AiProposalResponse = {
  edit?: EditReceipt
  evidence?: {
    sources: SetupSource[] | null
    checks: {name: string; status?: string}[] | null
    profiles?: string[]
    proposed_data?: string[]
    verified_sign_in: boolean
    test_account?: boolean
    browser_pages?: number
    browser_unavailable?: boolean
  }
  setup_actions?: ('sign_in' | 'source' | 'test_data')[]
  resolution?: {review_only?:boolean; target: string; sources: {repository: string; commit?: string; paths: string[]; note?: string}[]}
  saved_flow_id?: string
  whole_app?: {
    scan_origin?: JourneyScanOrigin
    individual?: boolean
    shared_questions?: string[]
    sources: SourceSurvey[]
    coverage: string[][]
    reused_checks?: number
    kept_checks?: number
    adjusted_alerts?: number[]
    adapted?: AdaptedCheck[]
    preparation?: {completed_at: string; target: string; items: PreparationItem[]}
    needs_setup?: SetupJourney[] | null
  }
  provider: AiProvider
  model: string
  credential_mode?: string
  chatgpt_profile_id?: string
  context_sha256: string
  scenarios: ScenarioInput[]
  questions: string[]
  assumptions: string[]
  repository_snapshots?: RepositorySnapshotSummary[]
  discovery_id?: string
}

export type DiscoveryStatus = 'queued' | 'running' | 'completed' | 'error' | 'cancelled'
export type DiscoveryElement = {
  locator?: ElementLocator
  test_id: string
  tag: string
  role: string
  label: string
  text: string
  input_type: string
}
export type DiscoveryPage = {
  path: string
  title: string
  headings: string[]
  elements: DiscoveryElement[]
  links: { path: string; text: string }[]
  truncated: boolean
}
export type Discovery = {
  id: string
  project_id: string
  base_url: string
  start_path: string
  max_pages: number
  setup_scenario?: Scenario
  status: DiscoveryStatus
  result?: { pages: DiscoveryPage[]; limited: boolean; warnings: string[] }
  error: string
  created_at: string
  started_at?: string
  finished_at?: string
}

export type RepositoryProvider = 'github' | 'azure'
export type RepositoryRole = 'frontend' | 'backend'
export type RepositorySnapshotSummary = {
  provider?: RepositoryProvider
  id: string
  project_id: string
  repository: string
  ref: string
  role: RepositoryRole
  commit_sha: string
  content_sha256: string
  file_count: number
  total_bytes: number
  created_at: string
}
export type RepositorySnapshot = RepositorySnapshotSummary & {
  files: { path: string; content: string }[]
}

export const locatorRoles = ['button', 'link', 'textbox', 'heading', 'checkbox', 'radio', 'combobox', 'option', 'tab', 'menuitem', 'alert', 'status', 'dialog', 'region', 'switch', 'spinbutton', 'searchbox']
const validControlText = (name: unknown): name is string => typeof name === 'string' && Boolean(name.trim()) && new TextEncoder().encode(name).length <= 300 && !/[\x00-\x08\x0a-\x1f]/.test(name)

export function validateLocator(value: unknown): ElementLocator {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Choose a field label or role and exact name.')
  const locator = value as Record<string, unknown>
  if (Object.keys(locator).some(key => !['role', 'name', 'label', 'within_dialog', 'within_account', 'within_navigation'].includes(key))) throw new Error('Unsupported accessible target field.')
  if (locator.within_dialog != null && !validControlText(locator.within_dialog)) throw new Error('Use the exact dialog name.')
  if (locator.within_account != null && (locator.within_dialog != null || typeof locator.within_account !== 'string' || !bindingName.test(locator.within_account))) throw new Error('Choose either a temporary account row or a dialog.')
  if (locator.within_navigation != null && (locator.role !== 'link' || locator.within_dialog != null ||
      locator.within_account != null || !validControlText(locator.within_navigation))) throw new Error('Only links can be scoped to a navigation menu.')
  const scope = typeof locator.within_navigation === 'string' ? {within_navigation:locator.within_navigation} : typeof locator.within_account === 'string' ? {within_account:locator.within_account} : typeof locator.within_dialog === 'string' ? {within_dialog:locator.within_dialog} : {}
  if (locator.label !== undefined) {
    if (!validControlText(locator.label) || locator.role !== undefined || locator.name !== undefined) throw new Error('A field label must be used on its own.')
    return { ...scope, label: locator.label }
  }
  if (typeof locator.role !== 'string' || !locatorRoles.includes(locator.role) || !validControlText(locator.name)) throw new Error('Choose a supported role and exact accessible name.')
  return { ...scope, role: locator.role, name: locator.name }
}

const bindingName = /^[a-z][a-z0-9_]{0,39}$/
const bindingToken = /\{\{([a-z][a-z0-9_]{0,39})\}\}/g
const safePath = (value: unknown): value is string => typeof value === 'string' && value.length <= 2048 && value.startsWith('/') && !value.startsWith('//') && !/[?#\\\s]/.test(value) && !value.includes('..')
function validateJourneyStep(step: Record<string, unknown>): Step {
 const action=step.action as StepAction
 const fields=['action','path','value','save_as','json_pointer','value_ref']
 if(Object.keys(step).some(k=>!fields.includes(k))) throw new Error('Remove unsupported journey fields.')
 if(['phase','use_actor','prepare_fixture','advance_fixture','cleanup_fixture'].includes(action)) {
  if(Object.keys(step).some(k=>!['action','value'].includes(k)) || typeof step.value!=='string' || !step.value.trim() || step.value.length>200 || (action!=='phase'&&!bindingName.test(step.value))) throw new Error('Journey controls require a name in value.')
  return {action,value:step.value}
 }
 if (action==='assert_fixture_count') {
  if (Object.keys(step).some(key=>!['action','path','value'].includes(key)) || typeof step.path!=='string' || !step.path.startsWith('/') ||
      !bindingName.test(step.path.slice(1)) || typeof step.value!=='string' || !/^(0|[1-9][0-9]{0,4})$/.test(step.value))
   throw new Error('Use a named temporary account count and a number from 0 to 99999.')
  return {action,path:step.path,value:step.value}
 }
 if(!safePath(step.path)) throw new Error('Use an approved same-origin path.')
 if(action==='assert_path'||action==='assert_link_path') {if(Object.keys(step).some(k=>!['action','path'].includes(k))) throw new Error('Path assertions only accept path.');return {action,path:step.path}}
 if(action==='capture_id') {if(Object.keys(step).some(k=>!['action','path','save_as'].includes(k)) || !step.path.endsWith('/') || typeof step.save_as!=='string' || !bindingName.test(step.save_as))throw new Error('Record capture needs a path prefix and a saved name.');return {action,path:step.path,save_as:step.save_as}}
 if(typeof step.json_pointer!=='string'||!step.json_pointer.startsWith('/')||step.json_pointer.length>300||/~(?![01])/.test(step.json_pointer))throw new Error('A valid JSON pointer is required.')
 if (action === 'assert_json_count') {
  if (step.save_as !== undefined || step.value_ref !== undefined || typeof step.value !== 'string' || !/^(0|[1-9][0-9]{0,4})$/.test(step.value)) {
   throw new Error('Use a fixed list count between 0 and 99999.')
  }
  return {action, path: step.path, json_pointer: step.json_pointer, value: step.value}
 }
 if (action === 'remember_revision' || action === 'assert_revision_unchanged') {
  if (step.save_as !== undefined || step.value_ref !== undefined || step.value !== undefined || !/\/(updated_at|updatedAt|modified_at|modifiedAt|revision|version)$/.test(step.json_pointer)) {
   throw new Error('Use only a record path and version or last update field.')
  }
  return {action, path: step.path, json_pointer: step.json_pointer}
 }
 const identifier=/(?:^|\/)(?:id|[^/]+_id)$/.test(step.json_pointer)
 if(action==='capture_json') {if(step.value!==undefined||step.value_ref!==undefined||typeof step.save_as!=='string'||!bindingName.test(step.save_as)||!identifier)throw new Error('Capture an identifier field using save_as.');return {action,path:step.path,json_pointer:step.json_pointer,save_as:step.save_as}}
 const literal=typeof step.value==='string',reference=typeof step.value_ref==='string'
 if(step.save_as!==undefined||literal===reference||(reference&&(!identifier||!bindingName.test(step.value_ref as string)))||(literal&&(step.value as string).length>4000)||(action==='assert_json_number'&&(!literal||!/^[-+]?[0-9]{1,100}(\.[0-9]{1,100})?$/.test(step.value as string))))throw new Error('Use a fixed expected value, or a saved identifier for an ID field.')
 return {action,path:step.path,json_pointer:step.json_pointer,...(literal?{value:step.value as string}:{value_ref:step.value_ref as string})}
}
export function validateJourneyBindings(steps: Step[]) {
 const known=new Set(['run_id']),actors=new Set<string>();let fixture='', advanced=false
 const revisions = new Map<string,number>()
 let actor = 'default', lastInteraction = -1
 for(const [index,step] of steps.entries()) {
  if (step.action === 'use_actor') actor = step.value!
  if (['click','click_with_failure','assert_print','select_option','fill','advance_fixture'].includes(step.action)) lastInteraction = index
  if (step.action === 'remember_revision' || step.action === 'assert_revision_unchanged') {
   const key = JSON.stringify([actor,step.path,step.json_pointer])
   const prior = revisions.get(key)
   if (step.action === 'remember_revision') {
    if (prior !== undefined) throw new Error('Compare the saved version before replacing it.')
    revisions.set(key,index)
   } else {
    if (prior === undefined || prior >= lastInteraction) throw new Error('Compare the same participant’s record version after an interaction.')
    revisions.delete(key)
   }
  }
  if (step.action==='advance_fixture') {
    if (!fixture || advanced) throw new Error('A temporary account can advance once after preparation.')
    if (!steps.slice(index + 1).some(s=>s.action.startsWith('assert_'))) throw new Error('Verify a result after advancing the accounts.')
    advanced=true
  }
  if (step.action==='assert_fixture_count' && !fixture) throw new Error('Record counts require a temporary account profile.')
  if (step.locator?.within_account && !fixture) throw new Error('Prepare temporary accounts before choosing an account row.')
  if (fixture && step.save_as?.startsWith('fixture_')) throw new Error('Temporary record identifiers cannot be overwritten.')
  const defined = (key: string) => known.has(key) || (fixture && /^fixture_[a-z0-9_]+$/.test(key))
  for(const value of [step.path??'',step.action==='fill'?step.value??'':'']) {for(const match of value.matchAll(bindingToken)) if(!defined(match[1])) throw new Error(`Step ${index+1} refers to an identifier before it is saved.`);if(/[{}]{2}/.test(value.replace(bindingToken,'')))throw new Error('Malformed journey reference.')}
  if(step.value_ref&&!defined(step.value_ref))throw new Error('Expected identifier has not been saved.')
  if(step.save_as){if(known.has(step.save_as))throw new Error('Saved identifiers cannot be overwritten.');known.add(step.save_as)}
  if(step.action==='use_actor'){actors.add(step.value!);if(actors.size>5)throw new Error('Use up to five participants.')}
  if(step.action==='prepare_fixture'){if(index!==0)throw new Error('Prepare test data first.');fixture=step.value!}
  if(step.action==='cleanup_fixture'&&(index!==steps.length-1||!fixture||fixture!==step.value))throw new Error('Cleanup must close the matching test data profile last.')
 }
 if (revisions.size) throw new Error('Add a comparison for the remembered record version.')
 if(fixture&&steps.at(-1)?.action!=='cleanup_fixture')throw new Error('Prepared test data needs an approved cleanup step.')
 if(steps.length>50&&!steps.some(s=>['phase','use_actor','prepare_fixture'].includes(s.action)))throw new Error('Ordinary checks support up to fifty steps.')
}

export function validAlertMessage(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && new TextEncoder().encode(value).length <= 4000 &&
    !/[\x00-\x08\x0a-\x1f]/.test(value)
}

export function validateScenario(input: unknown): ScenarioInput {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Each scenario must be a JSON object.')
  const data = input as Record<string, unknown>
  const allowed = ['name', 'description', 'expected_outcome', 'approved', 'steps']
  const extra = Object.keys(data).find(key => !allowed.includes(key))
  if (extra) throw new Error(`Remove unsupported scenario field “${extra}”.`)
  if (typeof data.name !== 'string' || !data.name.trim() || data.name.length > 200) throw new Error('Name is required and must be at most 200 characters.')
  if (typeof data.description !== 'string' || data.description.length > 4000) throw new Error('Description must be at most 4000 characters.')
  if (typeof data.expected_outcome !== 'string' || !data.expected_outcome.trim() || data.expected_outcome.length > 4000) throw new Error('Expected outcome is required and must be at most 4000 characters.')
  if (typeof data.approved !== 'boolean') throw new Error('Approved must be true or false.')
  if (!Array.isArray(data.steps) || data.steps.length < 1 || data.steps.length > 200) throw new Error('Add up to 50 check steps, or 200 journey steps.')
  const steps = data.steps.map((raw, index): Step => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`Step ${index + 1} must be an object.`)
    const step = raw as Record<string, unknown>
    const action = step.action as StepAction
    if (!['navigate','fill','click','assert_text','assert_visible','assert_absent','assert_invalid','assert_control_state','assert_input_limit','assert_text_count','assert_metric','assert_option_unavailable','assert_alert','assert_page_text','assert_page_text_absent','assert_print','assert_http_status','click_with_failure','assert_path','assert_link_path','select_option','phase','use_actor','prepare_fixture','advance_fixture','cleanup_fixture','capture_id','capture_json','assert_json','assert_json_number','assert_fixture_count','assert_json_count','remember_revision','assert_revision_unchanged'].includes(String(action))) throw new Error(`Step ${index + 1} has an unsupported action.`)
    if (['phase','use_actor','prepare_fixture','advance_fixture','cleanup_fixture','capture_id','capture_json','assert_json','assert_json_number','assert_fixture_count','assert_json_count','remember_revision','assert_revision_unchanged','assert_path','assert_link_path'].includes(String(action))) return validateJourneyStep(step)
    if (action === 'assert_http_status') {
      if (Object.keys(step).some(key => !['action', 'path', 'value'].includes(key)) || !safePath(step.path) ||
          typeof step.value !== 'string' || !supportedStatuses.includes(step.value)) {
        throw new Error(`Step ${index + 1} needs an app path and a supported HTTP status.`)
      }
      return { action, path: step.path, value: step.value }
    }
    if (action === 'assert_alert' || action === 'assert_page_text' || action === 'assert_page_text_absent') {
      if (Object.keys(step).some(key => key !== 'action' && key !== 'value') || !validAlertMessage(step.value)) {
        throw new Error(`Step ${index + 1} needs only the exact ${action === 'assert_alert' ? 'alert message' : 'page text'} on one line (up to 4,000 bytes).`)
      }
      return { action, value: step.value }
    }
    const fields = action === 'click_with_failure' ? ['action', 'test_id', 'locator', 'path', 'value'] : action === 'navigate' ? ['action', 'path'] : action === 'fill' ? ['action', 'test_id', 'locator', 'value', 'secret_env'] : (action === 'assert_text' || action === 'assert_text_count' || action === 'assert_control_state' || action === 'assert_metric' || action === 'assert_input_limit' || action === 'assert_option_unavailable' || action === 'select_option') ? ['action', 'test_id', 'locator', 'value'] : ['action', 'test_id', 'locator']
    const extraField = Object.keys(step).find(key => !fields.includes(key))
    if (extraField) throw new Error(`Step ${index + 1}: remove “${extraField}” for ${action}.`)
    if (action === 'navigate') {
      if (typeof step.path !== 'string' || !step.path.startsWith('/') || step.path.startsWith('//')) throw new Error(`Step ${index + 1}: path must start with one “/”.`)
      return { action, path: step.path }
    }
    let target: Pick<Step, 'test_id' | 'locator'>
    if (step.locator !== undefined) {
      if (step.test_id !== undefined) throw new Error(`Step ${index + 1}: choose one target.`)
      target = { locator: validateLocator(step.locator) }
    } else {
      if (typeof step.test_id !== 'string' || !/^[\x21-\x7e]{1,200}$/.test(step.test_id) || /['"\\]/.test(step.test_id)) throw new Error(`Step ${index + 1}: a valid test ID or accessible target is required.`)
      target = { test_id: step.test_id }
    }
    if (action === 'click_with_failure') {
      if (!safePath(step.path) || (step.value !== 'network' && step.value !== '503')) {
        throw new Error(`Step ${index + 1} needs an app path and a simulated failure.`)
      }
      return { action, ...target, path: step.path, value: step.value }
    }
    if (action === 'fill') {
      const hasValue = typeof step.value === 'string'
      const hasSecret = typeof step.secret_env === 'string'
      if (hasValue === hasSecret) throw new Error(`Step ${index + 1}: fill needs exactly one of value or secret_env.`)
      if (hasSecret && !(step.secret_env as string).startsWith('QA_TEST_')) throw new Error(`Step ${index + 1}: secret_env must start with QA_TEST_.`)
      return hasSecret ? { action, ...target, secret_env: step.secret_env as string } : { action, ...target, value: step.value as string }
    }
    if (action === 'assert_metric' || action === 'assert_text_count') {
      if (action === 'assert_text_count' && (typeof step.value !== 'string' || !/^(0|[1-9][0-9]{0,4})$/.test(step.value)))
        throw new Error('Enter a count between 0 and 99999.')
      if (step.test_id != null || !target.locator?.label || target.locator.within_account || target.locator.within_dialog ||
          !validControlText(step.value))
        throw new Error('Use one visible label and its exact summary value.')
      return { action, ...target, value:step.value }
    }
    if (action === 'assert_input_limit') {
      if (typeof step.value !== 'string' || !/^[1-9][0-9]{0,4}$/.test(step.value))
        throw new Error('Use a character limit between 1 and 99999.')
      return {action,...target,value:step.value}
    }
    if (action === 'assert_option_unavailable') {
      if (!validControlText(step.value))
        throw new Error(`Step ${index + 1} needs the exact option value that must be unavailable.`)
      return { action, ...target, value: step.value }
    }
    if (action === 'assert_control_state') {
      if (typeof step.value !== 'string' || !Object.hasOwn(controlStates, step.value))
        throw new Error(`Step ${index + 1} needs a control state of checked, unchecked, disabled or enabled.`)
      return { action, ...target, value: step.value }
    }
    if (action === 'assert_text' || action === 'select_option') {
      if (typeof step.value !== 'string') throw new Error(`Step ${index + 1}: exact expected text is required.`)
      return { action, ...target, value: step.value }
    }
    return { action, ...target }
  })
  validateJourneyBindings(steps)
  if (data.approved && !steps.some(step => step.action.startsWith('assert_'))) throw new Error('Approved scenarios need at least one assertion.')
  return {
    name: data.name.trim(), description: data.description.trim(),
    expected_outcome: data.expected_outcome.trim(), approved: data.approved, steps,
  }
}

export type ChatTurn = {
  journey_setup?: string[]
  saved_journey_id?: string
  task_id?: string
  id: string
  sequence: number
  project_id: string
  prompt: string
  status: 'pending' | 'completed' | 'error'
  reply: string
  proposal?: AiProposalResponse
  failure?: { code: string; retryable: boolean; detail?: string }
  run_id?: string
  created_at: string
}
export type ChatPage = { turns: ChatTurn[]; has_older: boolean }
export type ChatRunAction = 'all_approved' | 'rerun_failed'

export function ambiguousScope(prompt:string) {
  return /^(?:(?:can|could|would) you )?(?:please )?(?:run |do )?(?:a )?(?:full (?:regression )?(?:test|check|suite)s?(?: of the app)?|all (?:checks|tests)|check everything(?: before release)?)[.!?]*$/i.test(prompt.trim().replace(/\s+/g,' '))
}

export function resultQuestion(prompt: string) {
  const question = prompt.trim().toLowerCase().replace(/[.!?]+$/, '').replace(/\s+/g, ' ')
    .replace(/^(?:can|could|would) you (?:please )?|^please /, '')
  const subject = question.replace(/ (?:in |on |during )?(?:the |this |my )?(?:last |latest )(?:run|test|check|time)$/, '')
  return [
    /^why (?:did|has|was) (?:this|it|(?:this|the|my) (?:check|test|journey|run)) (?:fail(?:ed)?|pass(?:ed)?|block(?:ed)?|skip(?:ped)?)$/,
    /^what (?:failed|passed|happened|remains untested)$/,
    /^what (?:did|haven['’]?t) (?:we|you) (?:run|test|check|cover)(?:ed)?$/,
    /^what (?:was|wasn['’]?t) (?:tested|checked|covered)$/,
    /^which (?:journeys|checks|tests) (?:ran|passed|failed|were skipped|are untested)$/,
    /^(?:explain|summari[sz]e) (?:(?:this|the|these|my|last) )?(?:results?|run|failure|outcome|error)$/,
    /^did (?:we|it|you) (?:run|test|check) (?:everything|all (?:checks|journeys|tests))$/,
  ].some(pattern => pattern.test(question) || pattern.test(subject))
}

function explicitRequest(prompt:string) {
  return prompt.trim().replace(/^(?:can|could|would) you (?:please )?(?=(?:run|rerun|save|track)\b)/i,'')
}

// Only explicit execution requests bypass drafting.
export function chatRunCommand(prompt: string): ChatRunAction | null {
  const text = explicitRequest(prompt).toLowerCase().replace(/[.!?]+$/, '').replace(/\s+/g, ' ')
  if (['run all approved checks', 'run all approved tests', 'run all checks', 'run a full check', 'run a full check of the app', 'full check'].includes(text)) return 'all_approved'
  if (['rerun failed checks', 'rerun the failed checks', 'rerun failures', 'rerun failed tests'].includes(text)) return 'rerun_failed'
  return null
}

export type JourneyPlan = {task_id: string; turn_id: string; item: string; expected_outcome: string; missing_setup?: string[]; steps?: Step[]; source_refs?: string[]; scan_origin?: JourneyScanOrigin}
export type JourneyChoice = {item: string; name: string}
export type SaveJourneyResult = {turn: ChatTurn} | {plan_turn_id?: string; choices: JourneyChoice[]}

// An explicit run request changes the action shown before the user sends it.
export function setupRunReference(prompt: string): string | null {
  const text = prompt.trim().replace(/^(?:can|could|would) you (?:please )?(?=(?:figure out|find|resolve|use|set up|run)\b)(.+?)\??$/i, '$1').replace(/[.!]+$/, '')
  if (/^(?:can|could|would|should|how|what|why|is|does|did)\b/i.test(text) || /\?|\b(?:if|unless|never|without running|do not|don['’]t|before running|dry run)\b/i.test(text)) return null
  if (!/^(?:please\s+)?(?:figure out|work out|find|check|resolve|use|read|inspect|look|prepare|fill|set up|run|rerun|execute|handle|get)\b/i.test(text)) return null
  if (!/\b(?:setup|set up|prerequisites?|fixtures?|what['’]s available)\b/i.test(text)) return null
  const run = text.match(/\b(?:run|rerun|execute)\s+(?:(?:the|my|saved)\s+)*([^.,;:\n]+)/i)
  if (!run) return null
  const subject = run[1].split(/\s+(?:after|using|with|once|and|from)\s+/i)[0].trim()
  if (/^(?:it|this|that|(?:this |that )?(?:journey|flow|workflow))$/i.test(subject)) return ''
  const name = subject.match(/^(.+?)\s+(?:journey|flow|workflow)$/i)
  return name ? name[1].trim() : null
}

export function runJourneyReference(prompt: string): string | null {
  const command = explicitRequest(prompt).replace(/[.!?]+$/, '').match(/^(?:please\s+)?(?:run|rerun)\s+(?:(?:the|my)\s+)?(?:saved\s+)?(.+)$/i)
  if (!command || /\b(?:unless|without|if|except|do not|don['’]t|never|before|dry run)\b/i.test(command[1])) return null
  const match = command[1].match(/^(.+?)\s+(?:journey|flow|workflow)$/i) ?? command[1].match(/^(?:journey|flow|workflow)[ :]+(.+)$/i)
  return match ? match[1].replace(/^[“"']|[”"']$/g, '').trim() || null : null
}

export function saveJourneyReference(prompt: string): string | null {
  const command = explicitRequest(prompt).replace(/[.!?]+$/, '').match(/^(?:please\s+)?(?:save|track)\s+(.+)$/i)
  if (!command || !/\b(?:journey|flow|workflow|check)\b/i.test(command[1])) return null
  return command[1].replace(/\s+as (?:a |an )?(?:separate |new )?(?:journey|flow|workflow|check)$/i, '')
    .replace(/^(?:(?:the|this|that|a|my|separate|new)\s+)*(?:journey|flow|workflow|check)\b[ :“"']*/i, '')
    .replace(/\s+(?:journey|flow|workflow|check)(?:\s+separately)?$/i, '')
    .replace(/^(?:the|this|that|my)\b\s*/i, '').replace(/^["“']|["”']$/g, '').trim()
}
export type Journey = { version?: number; pending_edits?: number; saved_state?: "setup" | "approved" | "review"; saved_plan?: JourneyPlan; id: string; project_id: string; name: string; created_at: string }
export type EditRequest = {journey_id?: string; parent?: string; reference?: string; reply_to?: string}
export type EditReceipt = {
  journey_id?: string
  name?: string
  draft_id?: string
  parent?: string
  choices?: {item: string; name: string}[]
  tools: string[]
}
export type JourneyCheck = ScenarioInput & {key: string; id?: string}
type VersionSummary = {number: number; summary: string; created_at: string; restored_from?: number}
export type JourneyVersion = VersionSummary & {checks: JourneyCheck[]}
export type JourneyHistory = {
  journey_id: string
  name: string
  target: string
  base: string
  current: JourneyVersion
  versions: VersionSummary[]
  drafts: {id: string; summary: string; created_at: string}[]
}
export type JourneyChanges = {
  checks: {
    key: string
    change: 'added' | 'removed' | 'modified'
    steps: {from?: number; to?: number; before?: Step; after?: Step; from_actor?: string; to_actor?: string}[]
  }[]
  unchanged: number
  changed_assertions: number
  removed_assertions: number
}
export type JourneyEdit = {
  id: string
  journey_id: string
  task_id?: string
  target: string
  state: 'draft' | 'revised' | 'discarded' | 'approved'
  revised_by?: string
  stale?: boolean
  version?: number
  run_id?: string
  created_at: string
  document: {
    name: string
    summary: string
    base: string
    before: JourneyVersion
    checks: JourneyCheck[]
    restored_from?: number
    parent?: string
  }
  changes: JourneyChanges
}

// A named edit is a draft request, even when it mentions running the result.
// With no clear name, let the assistant find candidates in this project.
export function editJourneyRequest(prompt: string): EditRequest | undefined {
  const text = prompt.trim().replace(/\s+/g, ' ').replace(/^(?:(?:could|can|would) (?:you|we)|i(?: want|['’]d like) to) /i, '')
  if (/\bas (?:a |an )?(?:new )?(?:journey|flow)\b/i.test(text) || /^(?:please )?add (?:a |another |new )+(?:journey|flow)\b/i.test(text)) return
  const scoped = text.match(/^(?:for|in|on|within) (?:(?:the|my|our|saved) )*(.{1,180}?) (?:journey|flow)[,.:]? (?:please )?(?:also )?(?:edit|update|modify|revise|change|replace|remove|insert|add|drop|adjust|extend|check|verify)\b/i)
  if (scoped) return {reference:scoped[1].replace(/^["“']|["”']$/g, '')}
  const name = text.match(/^(?:please )?(?:edit|update|modify|revise|change) (?:(?:the|my|our|saved) )*(.{1,180}?) (?:journey|flow)\b/i)?.[1]
  if (name && !/\b(?:for|in|of|to|on|from|step|expectation|message|check)\b/i.test(name)) {
    return {reference: name.replace(/^["“']|["”']$/g, '')}
  }
  if (/^(?:please )?(?:edit|update|modify|revise|change|replace|remove|insert|add|drop|adjust|extend)\b/i.test(text)
      && (/\b(?:journey|flow)\b/i.test(text) || /^(?:please )?\w+ (?:the )?(?:expected (?:error )?(?:message|text|outcome|value|result)|assertion)\b/i.test(text))) return {}
}
export type EditFollowUp = {request: EditRequest; name: string; turn: string; question?: boolean}

// A plain reply can complete a clarification. Independent commands should
// still work even while the last draft is open.
export function continuesJourneyEdit(prompt: string, question = false) {
  const text = prompt.trim().replace(/^(?:(?:can|could|would) (?:we|you)|i(?: want|['’]d like) to)\s+/i, '')
  // A replacement value belongs to the open draft. A named journey or
  // "for invalid password" needs a separate lookup and selection.
  if (/^(?:please )?(?:change|update|replace) (?:the )?expected (?:error )?(?:message|text|value|result|outcome) (?:to|with)\b/i.test(text)
      && !/\b(?:journey|flow)\b/i.test(text)) return true
  if (editJourneyRequest(text) || chatRunCommand(text) || runJourneyReference(text) !== null ||
    saveJourneyReference(text) !== null || setupRunReference(text) !== null || resultQuestion(text)) return false
  if (/^(?:please )?(?:also|instead|keep|leave|remove|replace|add|drop|change|adjust|use|update|make|only|don['’]t|include|exclude|insert)\b/i.test(text)) return true
  return question && !/^(?:(?:can|could|would) (?:you|we) )?(?:please )?(?:test|run|rerun|start|cancel|stop|check|create|save|plan|draft)\b/i.test(text)
}

export type TaskApproval = { turn_id: string; scenario_ids: string[] }
export type TestingTask = { updated_at?:string; latest_action?:'draft'|'planning'|'retry'|'result'|'setup'|'answer'|'review'|'edit'|'saved'|'revised'|'discarded'; id: string; project_id: string; journey_id: string; title: string; request: string; discovery_id?: string; created_at: string; approvals: TaskApproval[] }
export type CoverageCheck = { saved_journey_ids?: string[]; run_status?: RunStatus; last_verified?: {run_id: string; base_url: string; finished_at: string; status: "passed" | "failed"}; scenario: Scenario; result: ScenarioResult; run_id: string; base_url: string; finished_at: string }
export type CoverageData = { plans?: PlanScope[]; targets?: string[]; journeys: Journey[]; checks: CoverageCheck[]; scenarios: Scenario[] }
export type FindingReview = { scenario_id: string; status: string; owner: string; reason: string; updated_at?: string }
export const newRequestID = () => crypto.randomUUID().replaceAll('-', '')
