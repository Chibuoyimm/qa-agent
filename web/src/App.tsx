import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { LoaderCircle, ArrowRight, ClipboardList, ChartNoAxesColumn, ListChecks, Plus, Settings2, LockKeyhole, ChevronsUpDown, Cpu, GitBranch, Globe2, KeyRound, Rocket, History } from 'lucide-react'
import { GlassKnot, SectionArt } from './Scenery'
import AppReadiness, { type VerifiedAccess } from './AppReadiness'
import RunHistory from './RunHistory'
import TaskWorkspace from './TaskWorkspace'
import type { RequestMode } from './RequestStart'
import Coverage from './Coverage'
import ScenarioEditor from './ScenarioEditor'
import AiProposals from './AiProposals'
import AutomaticReviews from './AutomaticReviews'
import { lastSuccessfulReview } from './screenReview'
import RepositorySnapshots from './RepositorySnapshots'
import Discoveries from './Discoveries'
import Releases from './Releases'
import { api, ApiError, isActive, type TestingTask, type Journey, type Project, type Run, type Scenario, type ScenarioInput } from './api'
import { checkCount, errorText, scenarioInput, runTitle } from './workspace'

const ChatWorkspace = lazy(() => import('./ChatWorkspace'))
const RunReport = lazy(() => import('./RunReport'))
type Page = 'connect' | 'test' | 'coverage' | 'results' | 'settings'
const settingsTabs = ['App & access', 'AI connections', 'Repositories', 'App exploration', 'Releases', 'Earlier conversations'] as const
type Setting = typeof settingsTabs[number]
const settingsIcons = {
  'App & access': KeyRound, 'AI connections': Cpu, Repositories: GitBranch,
  'App exploration': Globe2, Releases: Rocket, 'Earlier conversations': History,
}
type Route = { page: Page; start: RequestMode; project: string; task: string; run: string; journey: string; edit: string; context: string; draftRun: string; setting: Setting; snapshot: string; discovered: boolean }

function readRoute(): Route {
  const [path, query] = location.hash.slice(1).split('?')
  const params = new URLSearchParams(query)
  const page = path.replace(/^\//, '')
  const task = params.get('task') || ''
  const journey = params.get('journey') || ''
  const context = params.get('context') || ''
  // Existing links with an attached standalone run already own a separate draft.
  const draftRun = task || journey ? '' : params.get('draftRun') || context
  const start = params.get('start')
  const setting = settingsTabs.find(tab => tab === params.get('tab')) ?? 'App & access'
  return {
    page: ['connect', 'test', 'coverage', 'results', 'settings'].includes(page) ? page as Page : 'test',
    start: !task && !journey && !draftRun && (start === 'whole' || start === 'approved') ? start : 'new',
    project: params.get('project') || '', task, journey, context, draftRun, setting,
    discovered: page === 'coverage' && params.get('view') === 'discovered',
    edit: journey && !task ? params.get('edit') || '' : '',
    run: params.get('run') || '',
    snapshot: page === 'settings' && setting === 'Repositories' ? params.get('snapshot') || '' : '',
  }
}

function routeHash(route: Route) {
  const params = new URLSearchParams()
  for (const key of ['project', 'task', 'run', 'context', 'journey', 'edit'] as const) {
    if (route[key]) params.set(key, route[key])
  }
  if (route.start !== 'new') params.set('start', route.start)
  if (route.draftRun && route.draftRun !== route.context) params.set('draftRun', route.draftRun)
  if (route.setting !== 'App & access') params.set('tab', route.setting)
  if (route.snapshot) params.set('snapshot', route.snapshot)
  if (route.page === 'coverage' && route.discovered) params.set('view', 'discovered')
  return `#/${route.page}?${params}`
}
const nav = [{ page: 'test', label: 'Test', Icon: ListChecks }, { page: 'coverage', label: 'Coverage', Icon: ChartNoAxesColumn }, { page: 'results', label: 'Results', Icon: ClipboardList }, { page: 'settings', label: 'Settings', Icon: Settings2 }] as const

export default function App() {
  const [route, setRoute] = useState<Route>(readRoute)
  const [token, setToken] = useState('')
  const [tokenInput, setTokenInput] = useState('')
  const [projects, setProjects] = useState<Project[]>([])
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState('')
  const [scenarios, setScenarios] = useState<Scenario[]>([])
  const [journeys, setJourneys] = useState<Journey[]>([])
  const [tasks, setTasks] = useState<TestingTask[]>([])
  const [access, setAccess] = useState<VerifiedAccess | null>(null)
  const [aiReady, setAIReady] = useState<'ready' | 'per_request' | 'unavailable'>('unavailable')
  const [runs, setRuns] = useState<Run[]>([])
  const [revision, setRevision] = useState(0)
  const [configRevision, setConfigRevision] = useState(0)
  const newApp = route.page === 'connect'
  const navigation = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    window.scrollTo(0, 0)
  }, [route.project, route.page, route.setting, route.run, route.task, route.discovered, loaded])
  useEffect(() => {
    const bar = navigation.current
    if (!bar) return
    const update = () => bar.toggleAttribute('data-pinned', window.scrollY > 8)
    update()
    window.addEventListener('scroll', update, {passive: true})
    return () => window.removeEventListener('scroll', update)
  }, [loaded])
  const [name, setName] = useState('')
  const [url, setURL] = useState('')
  const [creating, setCreating] = useState(false)
  const setting = route.setting
  const [editor, setEditor] = useState<{ initial: ScenarioInput | null; source: 'new' | 'copy' | 'proposal' } | null>(null)
  const [standaloneAI, setStandaloneAI] = useState(false)
  const [savedScenario, setSavedScenario] = useState<Scenario | null>(null)
  const [returnedSource,setReturnedSource] = useState<{id:string;scope:string} | null>(null)
  const [discussedRun, setDiscussedRun] = useState<Run | null>(null)
  const [returnToSignIn, setReturnToSignIn] = useState('')
  const [sourceRequest, setSourceRequest] = useState<{scope: string; prompt: string; connect?:boolean} | null>(null)
  let draftId: string = route.start
  if (route.task) draftId = route.task
  else if (route.journey) draftId = 'journey:' + route.journey + (route.edit ? ':edit:' + route.edit : '')
  else if (route.draftRun) draftId = 'run:' + route.draftRun
  const draftKey = `qa-task-draft:${route.project}:${draftId}`
  const currentSearch = !route.snapshot && sourceRequest?.scope === draftKey ? sourceRequest : null
  const changed = useCallback(() => setRevision(value => value + 1), [])
  const project = projects.find(item => item.id === route.project)
  useEffect(() => {
    if (route.page !== 'settings' || route.project !== returnToSignIn || setting !== 'Repositories') setReturnToSignIn('')
  }, [route.page, route.project, setting, returnToSignIn])
  function navigate(patch: Partial<Route>) {
    if (route.page === 'settings' && patch.page && patch.page !== 'settings') setConfigRevision(value => value + 1)
    const changingScope = patch.project !== undefined || patch.task !== undefined || patch.journey !== undefined
    const next = { ...readRoute(), ...(changingScope ? { edit: '', context: '', draftRun: '', start: 'new' as const } : {}), ...patch }
    if (next.page !== 'settings' || next.setting !== 'Repositories' || patch.project !== undefined) next.snapshot = ''
    location.hash = routeHash(next)
    setRoute(next)
  }
  function openSettings(setting: Setting) {
    navigate({ page: 'settings', setting, snapshot: '' })
  }
  function snapshotHref(id: string) {
    return routeHash({ ...route, page: 'settings', setting: 'Repositories', snapshot: id })
  }
  useEffect(() => { const update = () => setRoute(readRoute()); window.addEventListener('hashchange', update); return () => window.removeEventListener('hashchange', update) }, [])
  useEffect(() => {
    if (!token) return
    const abort = new AbortController()
    setError('')
    void api<Project[]>(token, '/api/projects', { signal: abort.signal }).then(values => {
      if (abort.signal.aborted) return
      setProjects(values); setLoaded(true)
      setRoute(previous => {
        if (values.some(item => item.id === previous.project) || !values.length) return previous
        const next: Route = { ...previous, project: values[0].id, start:'new', context: '', draftRun: '', task: '', run: '', journey: '', edit: '', setting: 'App & access', snapshot: '' }
        history.replaceState(null, '', routeHash(next))
        return next
      })
    }).catch(err => {
      if (abort.signal.aborted) return
      setToken('')
      setError(err instanceof ApiError && err.status === 401
        ? 'That token didn’t open this workspace. Check it and try again.'
        : errorText(err))
    })
    return () => abort.abort()
  }, [token])
  useEffect(() => { setScenarios([]); setJourneys([]); setRuns([]); setTasks([]); setAccess(null); setAIReady('unavailable'); setDiscussedRun(null);setSourceRequest(null);setReturnedSource(null); setEditor(null); setStandaloneAI(false); setSavedScenario(null) }, [route.project])
  useEffect(() => {
    if (!token || !project) return
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const [checks, tracked, attempts, requests, verified] = await Promise.all([api<Scenario[]>(token, `/api/projects/${project!.id}/scenarios`, { signal: abort.signal }), api<Journey[]>(token, `/api/projects/${project!.id}/journeys`, { signal: abort.signal }), api<Run[]>(token, `/api/projects/${project!.id}/runs`, { signal: abort.signal }), api<TestingTask[]>(token, `/api/projects/${project!.id}/tasks?for=results`, {signal: abort.signal}), api<VerifiedAccess>(token, `/api/projects/${project!.id}/access`, {signal: abort.signal})])
        if (abort.signal.aborted) return
        setScenarios(checks); setJourneys(tracked); setRuns(attempts); setTasks(requests); setAccess(verified); setError('')
        if (['queued','running'].includes(verified.verification_status || '') || attempts.some(run => isActive(run.status) || run.screen_reviews?.[0]?.status === 'pending')) timer = setTimeout(() => void load(), 2200)
      } catch (err) { if (!abort.signal.aborted) setError(errorText(err)) }
    }
    void load()
    return () => { abort.abort(); clearTimeout(timer) }
  }, [token, project, revision])
  async function createApp(event: FormEvent) {
    event.preventDefault(); setCreating(true); setError('')
    try {
      const value = await api<Project>(token, '/api/projects', { method: 'POST', body: JSON.stringify({ name, base_url: url }) })
      setProjects(previous => [...previous, value]); setName(''); setURL(''); navigate({ project: value.id, page: 'settings', setting: 'App & access', task: '', run: '', journey: '' })
    } catch (err) { setError(errorText(err)) } finally { setCreating(false) }
  }
  function openRun(id: string) { navigate({ page: 'results', run: id }) }
  function investigate(run: Run) { setDiscussedRun(run); navigate({ page: 'test', context:run.id, draftRun: run.task_id ? '' : run.id, journey:'',task: run.task_id || '', run: '' }) }

  const brand = (
    <>
      <img src="/qa-agent.svg" className="brand-mark" width="34" height="34" alt="" />
      <strong>QA Agent</strong>
    </>
  )
  if (!token || !loaded)
    return (
      <main className="auth-page">
        <div className="auth-content">
          <div className="workspace-brand brand-auth">{brand}</div>
          <section className="auth-card">
            <h1>Open your workspace</h1>
            <p>Use the access token provided by your workspace operator.</p>
            <form
              onSubmit={(event) => {
                event.preventDefault()
                setError('')
                setToken(tokenInput.trim())
                setTokenInput('')
              }}
            >
              <label className="field-label" htmlFor="api-token">
                Workspace access token
              </label>
              <input
                id="api-token"
                type="password"
                autoComplete="off"
                disabled={Boolean(token)}
                required
                value={tokenInput}
                aria-invalid={Boolean(error)}
                aria-describedby={error ? 'auth-issue' : undefined}
                onChange={(event) => {
                  setTokenInput(event.target.value)
                  setError('')
                }}
              />
              {error && (
                <p role="alert" id="auth-issue">
                  {error}
                </p>
              )}
              <button className="button button-primary auth-submit" disabled={!tokenInput.trim() || Boolean(token)}>
                {token ? (
                  <>
                    <LoaderCircle className="spin" size={17} />
                    Opening workspace…
                  </>
                ) : (
                  <>
                    Open workspace <ArrowRight size={17} />
                  </>
                )}
              </button>
            </form>
            <p className="auth-foot">
              <LockKeyhole aria-hidden="true" size={15} />
              Reloading this page locks your workspace.
            </p>
          </section>
        </div>
        <div className="auth-view">
          <GlassKnot />
        </div>
      </main>
    )
  const target = project?.base_url.replace(/^https?:\/\//, '').replace(/\/$/, '')
  const accessLabel = access?.discovery_id ? 'Browser access verified' : 'Review browser access'
  return (
    <div className="workspace-shell">
      <a
        className="skip-content"
        href="#workspace-main"
        onClick={(event) => {
          event.preventDefault()
          document.getElementById('workspace-main')?.focus()
        }}
      >
        Skip to workspace
      </a>
      <header className="workspace-nav" ref={navigation}>
        <div className="workspace-switch">
          <a className="workspace-brand" href={`#/test?project=${route.project}`}>
            {brand}
          </a>
          {project && (
            <div className="app-picker">
              <span aria-hidden="true">{project.name}</span>
              <ChevronsUpDown size={15} aria-hidden="true" />
              <select
                id="workspace-app"
                value={route.project}
                title={project.name}
                aria-label="Current app"
                onChange={(event) => {
                  if (event.target.value === '__new') {
                    navigate({ page: 'connect' })
                    return
                  }
                  navigate({ project: event.target.value, page: newApp ? 'test' : route.page, task: '', run: '', journey: '' })
                }}
              >
                {projects.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
                <option value="__new">+ Connect another app</option>
              </select>
            </div>
          )}
        </div>
        {project && (
          <nav aria-label="Main navigation">
            {nav.map(({ page, label, Icon }) => (
              <button
                key={page}
                className={route.page === page ? 'active' : ''}
                aria-current={route.page === page ? 'page' : undefined}
                onClick={() => navigate({ page })}
              >
                <Icon aria-hidden="true" size={18} />
                {label}
              </button>
            ))}
          </nav>
        )}
        <div className="workspace-tools">
          {project && !newApp && (
            <button
              className="workspace-target"
              onClick={() => openSettings('App & access')}
              aria-label={`${accessLabel} for ${project.base_url}`}
              title={`${accessLabel} · ${project.base_url}`}
            >
              <span className={access?.discovery_id ? 'target-dot verified' : 'target-dot'} />
              <span>{target}</span>
            </button>
          )}
          <button
            className="lock-workspace"
            aria-label="Lock workspace"
            title="Lock workspace"
            onClick={() => {
              setToken('')
              setError('')
              setLoaded(false)
              setProjects([])
              setEditor(null)
              setStandaloneAI(false)
            }}
          >
            <LockKeyhole size={16} />
          </button>
        </div>
      </header>
      <main className="workspace-content" id="workspace-main" tabIndex={-1}>
        {error && (
          <div className="error-banner" role="alert">
            {error}
            <button
              className="link-button"
              onClick={() => {
                if (newApp || !projects.length) setError('')
                else changed()
              }}
            >
              {newApp || !projects.length ? 'Dismiss' : 'Retry'}
            </button>
          </div>
        )}
        {(newApp || (loaded && projects.length === 0)) && (
          <div className="flow-page setup-page">
            <SectionArt name="connections" />
            <h1>Where should we test?</h1>
            <p>Start with a test or staging app you control. Next, you’ll choose how the browser opens it.</p>
            <form className="flow-card" onSubmit={(event) => void createApp(event)}>
              <label htmlFor="app-name">App name</label>
              <input
                id="app-name"
                required
                maxLength={200}
                value={name}
                placeholder="e.g. Acme staging"
                onChange={(event) => setName(event.target.value)}
              />
              <label htmlFor="app-url">App URL</label>
              <input
                id="app-url"
                type="url"
                required
                placeholder="https://staging.example.com"
                value={url}
                onChange={(event) => setURL(event.target.value)}
              />
              <p className="muted">Enter just the site address, without a page path. The workspace must allow this address.</p>
              <div className="flow-row">
                {projects.length > 0 && (
                  <button className="button button-outline" type="button" onClick={() => navigate({ page: 'test' })}>
                    Cancel
                  </button>
                )}
                <button className="button button-primary" disabled={creating}>
                  {creating ? 'Connecting…' : 'Connect app'}
                </button>
              </div>
            </form>
          </div>
        )}
        {project && !newApp && (
          <>
            <section hidden={route.page !== 'test'}>
              <TaskWorkspace
                runs={runs}
                start={route.start}
                onStart={(start) => navigate({ start })}
                onRepos={() => {
                  setSourceRequest(null)
                  openSettings('Repositories')
                }}
                visible={route.page === 'test'}
                focusPlan={route.page === 'test' ? (new URLSearchParams(location.hash.split('?')[1]).get('plan') ?? '') : ''}
                key={project.id}
                token={token}
                project={project}
                taskId={route.task}
                draftKey={draftKey}
                journeys={journeys}
                scenarios={scenarios}
                onTask={(id, keepAttachment) =>
                  navigate({ task: id, context: keepAttachment ? route.context : '', journey: id ? route.journey : '', run: '' })
                }
                onChanged={changed}
                onOpenRun={openRun}
                initialRunContext={route.context}
                attachedRun={
                  runs.find((r) => r.id === route.context) ?? (discussedRun?.id === route.context ? discussedRun : null)
                }
                onContextUsed={() => {
                  if (readRoute().context === route.context) navigate({ context: '' })
                }}
                configRevision={configRevision}
                initialJourney={route.journey}
                initialEdit={route.edit}
                onCancelEdit={() => navigate({edit:''})}
                accessVerified={Boolean(access?.discovery_id)}
                defaultSetup={access?.setup_scenario_id}
                signIns={access?.sign_ins?.filter((s) => s.id !== access.requested_setup || s.id === access.setup_scenario_id)}
                sourceToReview={returnedSource?.scope === draftKey ? returnedSource.id : ''}
                onAIReady={setAIReady}
                onFindSource={(prompt, connect) => {
                  setSourceRequest({ scope: draftKey, prompt, connect })
                  openSettings('Repositories')
                }}
                onAISettings={() => openSettings('AI connections')}
                onSettings={() => openSettings('App & access')}
              />
            </section>
            {route.page === 'coverage' && (
              <Coverage
                discovered={route.discovered}
                selectedJourney={route.journey}
                key={project.id + ':' + route.discovered}
                token={token}
                project={project}
                revision={revision}
                onChanged={changed}
                onOpenRun={openRun}
                onTest={(journey, edit) => navigate({ page: 'test', task: '', run: '', journey, edit: edit || '' })}
              />
            )}
            {route.page === 'results' &&
              (route.run ? (
                <Suspense fallback={<p role="status">Loading results…</p>}>
                  <RunReport
                    token={token}
                    project={project}
                    id={route.run}
                    snapshotHref={snapshotHref}
                    onBack={() => navigate({ run: '' })}
                    onOpenRun={openRun}
                    onInvestigate={investigate}
                    onChanged={changed}
                    title={
                      runs.find((r) => r.id === route.run)
                        ? runTitle(
                            runs.find((r) => r.id === route.run)!,
                            tasks,
                            journeys,
                          )
                        : undefined
                    }
                  />
                </Suspense>
              ) : (
                <RunHistory
                  runs={runs}
                  tasks={tasks}
                  journeys={journeys}
                  onOpen={openRun}
                  onRefresh={changed}
                  onTest={() => navigate({ page: 'test', run: '' })}
                />
              ))}
            {route.page === 'settings' && (
              <div className="flow-page settings-page">
                <div className="page-heading">
                  <div>
                    <h1>Settings</h1>
                    <p>Manage how QA Agent opens and tests {project.name}.</p>
                  </div>
                  <button className="button button-outline" onClick={() => navigate({ page: 'connect' })}>
                    <Plus size={16} />
                    Add app
                  </button>
                </div>
                <div className="settings-tabs" role="group" aria-label="Settings sections">
                  {settingsTabs
                    .filter((item) => item !== 'Earlier conversations' || item === setting)
                    .map((item) => {
                      const Icon = settingsIcons[item]
                      return (
                        <button
                          key={item}
                          aria-pressed={setting === item}
                          onClick={() => {
                            setSourceRequest(null)
                            if (setting === 'AI connections') setConfigRevision((value) => value + 1)
                            openSettings(item)
                          }}
                        >
                          <Icon aria-hidden="true" size={16} />
                          {item}
                        </button>
                      )
                    })}
                </div>
                <select
                  className="settings-picker"
                  value={setting}
                  aria-label="Settings section"
                  onChange={(e) => {
                    const value = e.target.value as Setting
                    setSourceRequest(null)
                    if (value === 'AI connections') setConfigRevision((current) => current + 1)
                    openSettings(value)
                  }}
                >
                  {settingsTabs.map((item) => (
                    <option key={item}>{item}</option>
                  ))}
                </select>
                {setting === 'App & access' && (
                  <>
                    <AppReadiness
                      key={project.id}
                      token={token}
                      projectId={project.id}
                      scenarios={scenarios}
                      access={access}
                      aiReady={aiReady}
                      onVerificationStarted={changed}
                      handoffURL={location.href}
                      projectName={project.name}
                      target={project.base_url}
                      resumeSignIn={returnToSignIn === project.id}
                      onRepos={() => {
                        setReturnToSignIn(project.id)
                        setSourceRequest(null)
                        openSettings('Repositories')
                      }}
                      onAI={() => openSettings('AI connections')}
                      onTest={() => navigate({ page: 'test' })}
                    />
                    <details className="flow-card">
                      <summary>Advanced check editor ({checkCount(scenarios.length)})</summary>
                      <p>
                        For engineers who want to define exact browser steps or copy an existing check. Copies are separate checks
                        in Coverage.
                      </p>
                      <div className="flow-row">
                        <button className="button button-outline" onClick={() => setEditor({ initial: null, source: 'new' })}>
                          Add a check manually
                        </button>
                        <button className="button button-outline" onClick={() => setStandaloneAI(true)}>
                          Ask AI to propose
                        </button>
                      </div>
                      {scenarios.map((s) => (
                        <div className="advanced-check" key={s.id}>
                          <span>
                            {s.name} · {s.approved ? 'Approved' : 'Draft'}
                          </span>
                          <button
                            className="link-button"
                            onClick={() => setEditor({ initial: scenarioInput(s), source: 'copy' })}
                          >
                            Review a copy
                          </button>
                        </div>
                      ))}
                    </details>
                    <section className="flow-card">
                      <h2>Earlier conversations</h2>
                      <p>Your conversations from the previous workspace are still available.</p>
                      <button className="link-button" onClick={() => openSettings('Earlier conversations')}>
                        Open earlier conversations
                      </button>
                    </section>
                  </>
                )}
                {setting === 'App & access' && standaloneAI && (
                  <AiProposals
                    token={token}
                    projectId={project.id}
                    onClose={() => setStandaloneAI(false)}
                    onReview={(input) => setEditor({ initial: input, source: 'proposal' })}
                  />
                )}
                {setting === 'Earlier conversations' && (
                  <Suspense fallback={<p role="status">Loading earlier conversations…</p>}>
                    <ChatWorkspace
                      token={token}
                      project={project}
                      scenarios={scenarios}
                      savedScenario={savedScenario}
                      onReview={(input) => setEditor({ initial: input, source: 'proposal' })}
                      onOpenRun={openRun}
                      onRunQueued={changed}
                    />
                  </Suspense>
                )}
                {setting === 'AI connections' && (
                  <>
                    <AutomaticReviews key={project.id} token={token} project={project} recent={lastSuccessfulReview(runs, project.id)} />
                    <AiProposals
                      key={`settings-${project.id}`}
                      token={token}
                      projectId={project.id}
                      settingsOnly
                      onReady={setAIReady}
                      onClose={() => {}}
                      onReview={() => {}}
                    />
                  </>
                )}
                {setting === 'Repositories' && returnToSignIn === project.id && !currentSearch && (
                  <div className="flow-row return-to-setup">
                    <p>Connect the repository that contains your sign-in page.</p>
                    <button className="button button-outline" onClick={() => openSettings('App & access')}>
                      Continue sign-in setup <ArrowRight size={15} />
                    </button>
                  </div>
                )}
                {setting === 'Repositories' && (
                  <RepositorySnapshots
                    key={project.id}
                    token={token}
                    projectId={project.id}
                    focusSnapshotId={route.snapshot}
                    requestPrompt={currentSearch?.prompt}
                    connect={currentSearch?.connect}
                    onReturn={
                      !currentSearch
                        ? undefined
                        : (id) => {
                            setReturnedSource({ id, scope: currentSearch.scope })
                            setSourceRequest(null)
                            navigate({ page: 'test' })
                          }
                    }
                  />
                )}
                {setting === 'App exploration' && (
                  <Discoveries
                    token={token}
                    projectId={project.id}
                    approvedScenarios={[
                      ...(access?.sign_ins ?? []).filter(
                        (s) => s.id !== access?.requested_setup || s.id === access.setup_scenario_id,
                      ),
                      ...scenarios.filter((s) => s.approved),
                    ]}
                  />
                )}
                {setting === 'Releases' && <Releases token={token} projectId={project.id} snapshotHref={snapshotHref} />}
              </div>
            )}
          </>
        )}
      </main>
      {editor && project && (
        <ScenarioEditor
          token={token}
          projectId={project.id}
          initial={editor.initial}
          source={editor.source}
          onClose={() => setEditor(null)}
          onSaved={(scenario) => {
            setSavedScenario(scenario)
            changed()
          }}
        />
      )}
    </div>
  )
}
