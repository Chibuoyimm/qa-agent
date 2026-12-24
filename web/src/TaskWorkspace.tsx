import { savedPlanItem, scopeLabel } from './workspace'
import RunScope from './PlanScope'
import { JourneyEditReply, VersionHistory } from './JourneyEdits'
import type { JourneyEdit, EditFollowUp } from './api'
import { useEffect, useRef, useState } from 'react'
import { GlassKnot } from './Scenery'
import RequestHistory from './RequestHistory'
import { ApprovedChecks, ProjectReadiness, RequestModes, type RequestMode } from './RequestStart'
import { Route, SlidersHorizontal, ArrowRight, LoaderCircle, Plus, ClipboardList, History } from 'lucide-react'
import WholeAppReview, { SetupJourneys } from './WholeAppReview'
import JourneyProgress from './JourneyProgress'
import PlanningRecovery from './PlanningRecovery'
import PlanEvidence from './PlanEvidence'
import AiProposals from './AiProposals'
import ReviewPlan, { type PlanRunSettings } from './ReviewPlan'
import { api, type EditRequest, type AiProposalResponse, type Step, type SaveJourneyResult, type JourneyChoice, type SourceSurvey, type ProjectSource, formatDate, isActive, newRequestID, type ChatPage, type ChatTurn, type Discovery, type Journey, type Project, type Run, type Scenario, type TestingTask } from './api'
import { noProjectRepositories, errorText, runCounts, checkCount, shortTitle, stepLabel } from './workspace'
import { uxSummary } from './uxNotes'
import { reviewCaptures, reviewSummary } from './screenReview'

function SetupSources({resolution}: {resolution: NonNullable<AiProposalResponse['resolution']>}) {
  const {sources} = resolution
  return <details className="chat-assumptions">
    <summary>Setup sources · {sources.length} {sources.length === 1 ? 'repository' : 'repositories'}</summary>
    <ul>{sources.map(source => <li key={source.repository}>
      {source.repository} · {source.paths.length} files {source.commit && <code>{source.commit.slice(0,7)}</code>}
      {source.note && <p>{source.note}</p>}
      {source.paths.length > 0 && <details>
        <summary>Files inspected</summary>
        <ul>{source.paths.map(path => <li key={path}>{path}</li>)}</ul>
      </details>}
    </li>)}</ul>
  </details>
}

function ExecutedSteps({steps}: {steps: Step[]}) {
  return <details className="chat-assumptions">
    <summary>View executed steps ({steps.length})</summary>
    <ol>{steps.map((step, index) => <li key={index}>{stepLabel(step)}</li>)}</ol>
  </details>
}

export function RunCard({ token, id, onOpen }: { token: string; id: string; onOpen: (id: string) => void }) {
  const [run, setRun] = useState<Run | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const value = await api<Run>(token, `/api/runs/${id}`, { signal: abort.signal })
        if (abort.signal.aborted) return
        setRun(value); setError('')
        if (isActive(value.status) || value.screen_reviews?.[0]?.status === 'pending') timer = setTimeout(() => void load(), 1800)
      } catch (err) { if (!abort.signal.aborted) { setError(errorText(err)); timer = setTimeout(() => void load(), 5000) } }
    }
    void load()
    return () => { abort.abort(); clearTimeout(timer) }
  }, [id, token])
  const counts = run ? runCounts(run) : null
  const available = run && !isActive(run.status) && run.status !== 'cancelled' ? reviewCaptures(run).length : 0
  const visual = run && (reviewSummary(run) || (available ? `${available} ${available === 1 ? 'screen' : 'screens'} ready for UX review in Results` : ''))
  const notes = run && [uxSummary(run), visual].filter(Boolean).join(' · ')
  return <section className="flow-card run-summary"><div className="flow-row"><strong>{run ? `${checkCount(run.scenarios.length)} selected` : 'Loading run…'}</strong><span className={`pill pill-${run?.status ?? 'queued'}`}>{run?.status ?? 'loading'}</span></div>{counts && <p>{counts.passed} passed · {counts.failed} failed · {counts.blocked + counts.error} unverified · {counts.incomplete} unfinished</p>}{run && <><RunScope run={run} compact/>{notes && <p className="ux-caption">{notes}</p>}<p className="muted">{run.base_url}</p><JourneyProgress run={run}/></>}{error && <p role="alert">{error}</p>}<button className="link-button" onClick={() => onOpen(id)}>Open results and evidence <ArrowRight size={15} /></button></section>
}

export default function TaskWorkspace({ runs, start, onStart, onRepos, visible, focusPlan, token, project, taskId, draftKey, journeys, scenarios, onTask, onChanged, onOpenRun, initialRunContext, attachedRun, onContextUsed, configRevision, initialJourney = '', initialEdit = '', onCancelEdit, defaultSetup = '', signIns = [], accessVerified, sourceToReview, onFindSource, onAIReady, onSettings, onAISettings }: { runs: Run[]; start: RequestMode; onStart: (mode: RequestMode) => void; onRepos: () => void; visible:boolean; focusPlan:string; token: string; project: Project; taskId: string; draftKey: string; journeys: Journey[]; scenarios: Scenario[]; onTask: (id: string, keepAttachment?: boolean) => void; onChanged: () => void; onOpenRun: (id: string) => void; initialRunContext: string; attachedRun: Run | null; accessVerified: boolean; sourceToReview: string; onFindSource: (prompt:string, connect?:boolean) => void; onContextUsed: () => void; configRevision: number; initialJourney?: string; initialEdit?: string; onCancelEdit: () => void; defaultSetup?: string; signIns?: Scenario[]; onAIReady: (ready: 'ready' | 'per_request' | 'unavailable') => void; onSettings: () => void; onAISettings: () => void }) {
  const [tasks, setTasks] = useState<TestingTask[]>([])
  const [task, setTask] = useState<TestingTask | null>(null)
  const [turns, setTurns] = useState<ChatTurn[]>([])
  const [preparing, setPreparing] = useState<{task:string; id:string; name:string; reviewOnly?:boolean} | null>(null)
  const activeFlow = preparing?.task === taskId ? preparing : null
  const journeyRetry = useRef<{key:string; id:string} | null>(null)
  const [journeyChoices, setJourneyChoices] = useState<{task: string; prompt: string; reference: string; requestID: string; action:'save'|'run'; turn?: string; items: JourneyChoice[]} | null>(null)
  const [journeyReply, setJourneyReply] = useState('')
  useEffect(() => {
    if (!journeyReply) return
    if (activeFlow) { setJourneyReply(''); return }
    const reply=document.getElementById(`journey-reply-${journeyReply}`)
    if (reply) {reply.focus();setJourneyReply('')}
  }, [journeyReply,turns.length])
  const [hasOlder, setHasOlder] = useState(false)
  const [showHistory, setShowHistory] = useState(false)
  const historyToggle = useRef<HTMLButtonElement>(null)
  const workspaceHeading = useRef<HTMLHeadingElement>(null)
  const [journey, setJourney] = useState(initialJourney)
  const [prefill, setPrefill] = useState<{text: string; id: number} | undefined>()
  const [answerTarget, setAnswerTarget] = useState<HTMLDivElement | null>(null)
  const [chatForTurn, setChatForTurn] = useState('')
  const [focusReply, setFocusReply] = useState<'chat' | 'answers' | null>(null)
  const composer = useRef<HTMLDivElement>(null)
  const answeredTurn = useRef('')
  const selectedJourney = journeys.find(j => j.id === initialJourney)
  const selectedJourneyName = selectedJourney?.name
  const [editContext, setEditContext] = useState<{scope: string; request: EditRequest; name: string} | null>(null)
  const editing = editContext?.scope === draftKey ? editContext :
    !taskId && initialEdit && initialJourney ? {
      name: selectedJourneyName ?? 'Saved journey',
      request: {journey_id: initialJourney, parent: initialEdit === 'new' ? undefined : initialEdit}
    } : null
  function editJourney(request: EditRequest, name: string, prompt = '') {
    setPreparing(null)
    setEditContext({scope:draftKey, request, name})
    setPrefill({text:prompt, id:Date.now()})
    showReply('chat')
  }
  useEffect(() => {
    if (initialEdit && !taskId && visible) setFocusReply('chat')
  }, [initialEdit, taskId, visible, initialJourney])
  useEffect(() => { setJourney(initialJourney);setJourneyName('');setPrefill(undefined);setChatForTurn('');setFocusReply(null) }, [initialJourney, taskId])
  const [journeyName, setJourneyName] = useState('')
  const [explore, setExplore] = useState(true)
  const [setup, setSetup] = useState(defaultSetup)
  useEffect(() => setSetup(defaultSetup), [defaultSetup])
  const [mode, setMode] = useState<'advisory' | 'blocking'>('advisory')
  const [progress, setProgress] = useState('')
  const [scan, setScan] = useState<{sources:ProjectSource[]; current:number}>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [revision, setRevision] = useState(0)
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const currentTask = useRef(taskId)
  currentTask.current = taskId
  const taskRequest = useRef(newRequestID())
  const busy = Boolean(progress || turns.some(turn => turn.status === 'pending'))
  const root = `/api/projects/${project.id}`
  useEffect(() => {
    const abort = new AbortController()
    void api<TestingTask[]>(token, `${root}/tasks`, { signal: abort.signal }).then(setTasks).catch(err => { if (!abort.signal.aborted) setError(errorText(err)) })
    return () => abort.abort()
  }, [root, token, revision])
  useEffect(() => {
    setJourneyChoices(previous => previous?.task === taskId ? previous : null); setError(''); setTurns([]); setTask(null); setHasOlder(false)
    if (!taskId) { setLoading(false); return }
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    setLoading(true)
    let initial = true
    async function load() {
      try {
        const [value, chat] = await Promise.all([api<TestingTask>(token, `${root}/tasks/${taskId}`, { signal: abort.signal }), api<ChatPage>(token, `${root}/tasks/${taskId}/chat`, { signal: abort.signal })])
        if (abort.signal.aborted) return
        setTask(value); setTurns(previous => { const merged = new Map(previous.map(turn => [turn.id, turn])); for (const turn of chat.turns) merged.set(turn.id, turn); return [...merged.values()].sort((a, b) => a.sequence - b.sequence) })
        if (initial) {setHasOlder(chat.has_older);initial=false}
        setError('')
        // Also resumes discovery progress and newly completed runs after a reload.
        timer = setTimeout(() => void load(), 5000)
      } catch (err) { if (!abort.signal.aborted) { setError(errorText(err)); timer = setTimeout(() => void load(), 8000) } } finally { if (!abort.signal.aborted) setLoading(false) }
    }
    void load()
    return () => { abort.abort(); clearTimeout(timer) }
  }, [taskId, root, token])

  async function refresh(id: string) {
    const [value, chat] = await Promise.all([api<TestingTask>(token, `${root}/tasks/${id}`), api<ChatPage>(token, `${root}/tasks/${id}/chat`)])
    if (chat.turns.some(turn => turn.id === journeyRetry.current?.id && turn.status === 'error')) journeyRetry.current = null
    if (currentTask.current === id) {
      setTask(value)
      const first = chat.turns[0]?.sequence
      setTurns(previous => [...previous.filter(t=>t.task_id===id && first && t.sequence<first),...chat.turns])
    }
    setRevision(value => value + 1); onChanged()
  }
  async function ensureTask(prompt: string, signal?: AbortSignal, projectWide=false) {
    if (currentTask.current) return currentTask.current
    const attachJourney = start === 'new'
    const title = (attachJourney && (journeys.find(item => item.id === journey)?.name || journeyName.trim())) || shortTitle(prompt)
    const scope = attachJourney && journey ? {journey_id: journey}
      : projectWide && (!attachJourney || !journeyName.trim()) ? {project_wide: true} : {journey_name: title}
    const value = await api<TestingTask>(token, `${root}/tasks`, {
      method:'POST', signal, body:JSON.stringify({request_id:taskRequest.current,prompt,title,...scope})
    })
    if (!alive.current || signal?.aborted) throw new DOMException('Request interrupted', 'AbortError')
    try { const draft = sessionStorage.getItem(draftKey); if (draft) sessionStorage.setItem(`qa-task-draft:${project.id}:${value.id}`, draft); sessionStorage.removeItem(draftKey) } catch { /* The task is still saved on the server. */ }
    currentTask.current = value.id; setTask(value); onTask(value.id,true); setRevision(value => value + 1); onChanged()
    taskRequest.current = newRequestID()
    return value.id
  }
  async function send(prompt: string, options: RequestInit) {
    setProgress('Saving your request…'); setError('')
    let id = ''
    try {
      const input = JSON.parse(String(options.body)) as Record<string, unknown>
      id = await ensureTask(prompt, options.signal ?? undefined, Boolean(input.edit_journey || input.whole_app || input.explain_run))
      if (input.edit_journey && !taskId) setEditContext({scope:'qa-task-draft:' + project.id + ':' + id,
        request:input.edit_journey as EditRequest, name:editing?.name ?? 'Saved journey'})
      if (activeFlow && !input.edit_journey && !input.explain_run && !(input.resolve_and_run as {reference?:string} | undefined)?.reference) input.saved_flow_id = activeFlow.id
      if (explore && !input.edit_journey && !input.explain_run && !input.resolve_and_run && !input.whole_app && !input.fixture_id && !input.discovery_id) {
        setProgress('Exploring up to 3 pages to find paths and controls…')
        let discovery = await api<Discovery>(token, `${root}/tasks/${id}/discovery`, { method: 'POST', signal: options.signal, body: JSON.stringify({ start_path: '/', max_pages: 3, ...(setup ? { setup_scenario_id: setup } : {}) }) })
        if (discovery.status === 'error' || discovery.status === 'cancelled') discovery = await api<Discovery>(token, `${root}/tasks/${id}/discovery`, { method: 'POST', signal: options.signal, body: JSON.stringify({ start_path: '/', max_pages: 3, refresh: true, ...(setup ? { setup_scenario_id: setup } : {}) }) })
        const deadline = Date.now() + 150000
        while (discovery.status === 'queued' || discovery.status === 'running') {
          options.signal?.throwIfAborted()
          if (Date.now() > deadline) throw new Error('App exploration is still waiting for a worker. Your task is saved; check Settings → App exploration, then send your message again.')
          await new Promise<void>((resolve, reject) => {
            const signal = options.signal
            const abort = () => { clearTimeout(timer); reject(new DOMException('Cancelled', 'AbortError')) }
            const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve() }, 1500)
            signal?.addEventListener('abort', abort, { once: true })
          })
          discovery = await api<Discovery>(token, `/api/discoveries/${discovery.id}`, { signal: options.signal })
        }
        if (discovery.status === 'cancelled') throw new Error('App exploration was cancelled. No plan was sent.')
        if (discovery.status === 'completed') input.discovery_id = discovery.id
      }
      let batchKey = ''
      if (!input.resolve_and_run && input.whole_app) {
        setProgress('Finding project repositories…')
        const sources = await api<ProjectSource[]>(token, `${root}/repository-sources`, { signal: options.signal })
        if (!sources.length) throw new Error(noProjectRepositories)
        batchKey = `qa-app-survey:${project.id}:${id}`
        const identity = JSON.stringify([prompt, input.provider, input.model, input.credential_mode,
          input.chatgpt_profile_id, sources.map(source => [source.id, source.ref, source.role])])
        let batch = newRequestID()
        try {
          const saved = JSON.parse(sessionStorage.getItem(batchKey) || 'null')
          if (saved?.identity === identity && /^[a-f0-9]{32}$/.test(saved.batch)) batch = saved.batch
          sessionStorage.setItem(batchKey, JSON.stringify({ identity, batch }))
        } catch { /* A new request still works if tab storage is unavailable. */ }
        for (const [index, source] of sources.entries()) {
          setScan({sources,current:index})
          setProgress(`Inspecting repository ${index + 1} of ${sources.length} · ${source.repository}`)
          const endpoint = `${root}/tasks/${id}/source-surveys/${batch}/${source.id}`
          let survey = await api<SourceSurvey>(token, endpoint, options)
          while (survey.status === 'scanning') {
            setProgress(`${source.repository} · reading batch ${(survey.batches_read ?? 0) + 1} of ${survey.batches}`)
            survey = await api<SourceSurvey>(token, endpoint, options)
          }
        }
        setScan({sources,current:sources.length})
        input.survey_batch = batch
      }
      setProgress(input.edit_journey ? 'Reading the journey, setup and previous tests to draft changes…' : input.explain_run ? 'Reading the recorded result…' : input.resolve_and_run ? 'Reading connected repositories and matching setup to this journey…' : input.whole_app ? 'Combining repository journeys into one plan…' : 'Checking repositories, app access and previous tests…')
      const retryKey = JSON.stringify([id, input, initialRunContext])
      const requestID = input.resolve_and_run && journeyRetry.current?.key === retryKey ? journeyRetry.current.id : newRequestID()
      if (input.resolve_and_run) journeyRetry.current = {key:retryKey, id:requestID}
      const response = await api<ChatTurn>(token, `${root}/tasks/${id}/chat`, { ...options, body: JSON.stringify({ ...input, request_id: requestID, ...(initialRunContext && !input.resolve_and_run ? { run_context_id: initialRunContext } : {}) }) })
      if (response.proposal?.edit) {
        setEditContext(null)
        setJourneyReply(response.id)
      } else if (input.explain_run) setJourneyReply(response.id)
      else if (canAnswer && currentTask.current === id) answeredTurn.current = response.id
      if (input.resolve_and_run) { journeyRetry.current = null; onChanged() }
      if (activeFlow && (response.proposal?.scenarios.length || response.proposal?.resolution)) setPreparing(null)
      if (batchKey) { try { sessionStorage.removeItem(batchKey) } catch { /* Optional resume cache. */ } }
      if (initialRunContext && !input.explain_run) onContextUsed()
    } finally { setScan(undefined);setProgress(''); if (id && alive.current) await refresh(id).catch(err => setError(errorText(err))) }
  }
  async function launch(prompt: string, action: string, signal?: AbortSignal, ids?: string[], requestID = newRequestID(), settings?: PlanRunSettings) {
    setProgress('Queuing approved checks…'); setError('')
    let id = ''
    try {
      id = await ensureTask(prompt, signal, true)
      const source = initialRunContext || [...turns].reverse().find(turn => turn.run_id)?.run_id
      if (action === 'rerun_failed' && !source) throw new Error('Open an earlier run in Results to recheck its approved checks.')
      const turn = await api<ChatTurn>(token, `${root}/tasks/${id}/runs`, { method: 'POST', signal, body: JSON.stringify({ request_id: requestID, prompt, action, mode: settings?.mode ?? mode, ...(settings && settings.target !== project.base_url ? { base_url: settings.target } : {}), ...(ids ? { scenario_ids: ids } : {}), ...(action === 'rerun_failed' ? { source_run_id: source } : {}) }) })
      if (currentTask.current === id) setTurns(previous => [...previous.filter(item => item.id !== turn.id), turn])
      if (action === 'rerun_failed' && initialRunContext) onContextUsed()
      onChanged()
    } finally { setProgress(''); if (id && alive.current) await refresh(id).catch(err => setError(errorText(err))) }
  }
  async function journeyCommand(action:'save'|'run', prompt:string, reference:string, signal?:AbortSignal, choice?:{turn?:string; item:string; requestID:string}) {
    setProgress(action === 'run' ? 'Checking saved journey…' : 'Saving journey…')
    setError('')
    try {
      const id = currentTask.current || await ensureTask(prompt, signal, true)
      const key = JSON.stringify([id, action, prompt, mode, choice?.item])
      const requestID = choice?.requestID ?? (journeyRetry.current?.key === key ? journeyRetry.current.id : newRequestID())
      journeyRetry.current = {key, id:requestID}
      const selection = action === 'save' ? {turn_id:choice?.turn, item:choice?.item} : {journey_id:choice?.item, mode}
      const result = await api<SaveJourneyResult>(token, `${root}/tasks/${id}/${action}-journey`, {method:'POST', signal,
        body:JSON.stringify({request_id:requestID, prompt, reference, ...selection})})
      if (currentTask.current !== id) return
      if ('choices' in result) {
        setJourneyChoices({task:id, action, prompt, reference, requestID, turn:result.plan_turn_id, items:result.choices})
      } else {
        setJourneyChoices(null)
        setPreparing(null)
        setTurns(previous => [...previous.filter(turn => turn.id !== result.turn.id), result.turn])
        setJourneyReply(result.turn.id)
        onChanged()
        journeyRetry.current = null
        return result.turn
      }
      journeyRetry.current = null
    } finally { setProgress('') }
  }
  function prepareFlow(id:string, text?:string) {
    const name = journeys.find(item => item.id === id)?.name ?? 'saved journey'
    setPreparing({task:taskId, id, name})
    setPrefill({text:text ?? `Prepare the ${name} journey. Here are the setup details: `, id:Date.now()})
  }
  async function selectPlanItem(turn:string, item:string, name:string, prepare=false, run=false) {
    const origin = turns.find(t => t.id === turn)?.proposal?.whole_app?.scan_origin
    const existing = savedPlanItem(journeys, turn, item, origin)
    if (existing && (!prepare || existing.saved_state!=='setup')) {
      location.hash = `/coverage?project=${project.id}&journey=${existing.id}`
      return
    }
    try {
      const id = existing?.id ?? (await journeyCommand('save', 'Save '+name,'',undefined,{item,turn,requestID:newRequestID()}))?.saved_journey_id
      if (prepare && id && taskId===currentTask.current) {
        if(run) {
          setPreparing({task:taskId,id,name})
          setPrefill({text:'Resolve the missing setup from the repos and run this journey.',id:Date.now()})
          return
        }
        setPreparing({task:taskId,id,name,reviewOnly:true})
        setPrefill({text:'Find the missing setup for '+name+' from the connected repositories. Prepare a plan for review.',id:Date.now()})
      }
    } catch (err) {setError(errorText(err))}
  }
  async function older() {
    if (!taskId || !turns.length) return
    try {
      const page = await api<ChatPage>(token, `${root}/tasks/${taskId}/chat?before=${turns[0].sequence}`)
      if(currentTask.current!==taskId)return
      setTurns(previous => [...page.turns.filter(turn => !previous.some(item => item.id === turn.id)), ...previous]); setHasOlder(page.has_older)
    } catch (err) { setError(errorText(err)) }
  }
  const latest = turns[turns.length-1]
  const [lastEdit, setLastEdit] = useState<JourneyEdit>()
  const openDraft = lastEdit?.state === 'draft' && !lastEdit.stale && latest?.proposal?.edit?.draft_id === lastEdit.id ? lastEdit : undefined
  const editReply = latest?.proposal?.edit
  let followUpEdit: EditFollowUp | undefined
  if (openDraft) {
    followUpEdit = {request:{journey_id:openDraft.journey_id, parent:openDraft.id}, name:openDraft.document.name, turn:openDraft.id}
  } else if (editReply?.journey_id && !editReply.draft_id && editReply.tools?.includes('ask_user')) {
    followUpEdit = {request:{journey_id:editReply.journey_id, parent:editReply.parent, reply_to:latest.id},
      name:editReply.name ?? 'this journey', turn:latest.id, question:true}
  }
  const questionCount = latest?.proposal?.questions.length ?? 0
  const canAnswer = Boolean(questionCount && latest?.status === 'completed' && !latest.run_id &&
    !latest.proposal?.resolution && !latest.proposal?.saved_flow_id && !activeFlow && !initialRunContext)
  const inlineAnswers = !editing && canAnswer && chatForTurn !== latest.id
  function showReply(mode: 'chat' | 'answers') {
    setChatForTurn(mode === 'chat' ? latest?.id ?? '' : '')
    setFocusReply(mode)
    setNotice(false)
  }
  useEffect(() => {
    if (!focusReply || !visible || loading || busy) return
    const fields = Array.from(answerTarget?.querySelectorAll<HTMLTextAreaElement>('.plan-answer textarea') ?? [])
    const field = focusReply === 'answers'
      ? fields.find(item => !item.value.trim()) ?? fields[0]
      : composer.current?.querySelector<HTMLTextAreaElement>('.chat-message-field textarea')
    if (!field) return
    field.focus({preventScroll:true})
    field.scrollIntoView({block:'center'})
    setFocusReply(null)
  }, [answerTarget, focusReply, visible, loading, busy])
  const setupQuestion = latest?.proposal?.resolution && latest.proposal.questions.length ? {turn:latest.id, reviewOnly:latest.proposal.resolution.review_only, journey:latest.proposal.saved_flow_id, name:journeys.find(j => j.id===latest.proposal?.saved_flow_id)?.name} : undefined
  const latestRunID = [...turns].reverse().find(t=>t.run_id)?.run_id
  const recentRun = runs.find(r=>r.id===latestRunID)
  const [olderRun,setOlderRun] = useState<Run>()
  useEffect(()=>{
    if (!latestRunID || recentRun) return
    const abort=new AbortController()
    void api<Run>(token,'/api/runs/'+latestRunID,{signal:abort.signal}).then(r=>{
      if(!abort.signal.aborted)setOlderRun(r)
    }).catch(err=>{if(!abort.signal.aborted)setError(errorText(err))})
    return ()=>abort.abort()
  },[token,latestRunID,Boolean(recentRun)])
  const latestRun = recentRun ?? (olderRun?.id===latestRunID ? olderRun : undefined)
  const latestPlan = [...turns].reverse().find(t=>t.proposal?.scenarios.length || t.proposal?.whole_app?.needs_setup?.length)
  const latestDraft = [...turns].reverse().find(turn => turn.status === 'completed' && turn.proposal)
  const activePlan = [...turns].reverse().find(t=>t.proposal?.whole_app)
  const setupItems = activePlan?.proposal?.whole_app?.needs_setup?.map((item, i) => ({
    item, saved: savedPlanItem(journeys, activePlan.id, 'setup:' + i, activePlan.proposal?.whole_app?.scan_origin),
  })) ?? []
  const pendingSetup = setupItems.filter(({saved}) => !saved || saved.saved_state === 'setup').map(({item}) => item)
  const readyForReview = setupItems.flatMap(({saved}) => saved?.saved_state === 'review' ? [saved] : [])
  const currentDecision = latest?.proposal?.questions.length || latest?.proposal?.setup_actions?.length || latest?.status==='error' || latest?.status==='pending' ? latest :
    [...turns].reverse().find(t=>t.run_id || t.proposal?.edit || t.proposal?.scenarios.length || t.proposal?.whole_app || t.journey_setup)
  const selection = currentDecision?.proposal?.scenarios.length ?? 0
  const reviewChecks = selection > 0 && !currentDecision?.proposal?.questions.length
  const decisionLabel = currentDecision?.status==='pending' ? 'Preparing your plan' : currentDecision?.status==='error' ? 'Planning needs attention'
    : currentDecision?.proposal?.edit ? currentDecision.proposal.edit.choices?.length ? 'Choose a journey' :
      currentDecision.proposal.edit.draft_id ? 'Journey changes' : 'More details needed'
    : currentDecision?.proposal?.questions.length ? questionCount === 1 ? 'Waiting for your answer' : 'Waiting for your answers'
    : currentDecision?.proposal?.setup_actions?.length ? selection ? checkCount(selection) + ' ready · Some setup needed' : 'Setup required'
    : currentDecision?.journey_setup ? 'Setup required' : currentDecision?.run_id ? latestRun ?
      checkCount(latestRun.scenarios.length)+' · '+latestRun.status : 'Latest result'
    : selection ? checkCount(selection)+' proposed' : 'Setup required'
  const summary = useRef<HTMLElement>(null)
  const [notice,setNotice] = useState(false)
  useEffect(()=>{
    setNotice(false)
  },[taskId,visible,prefill?.id,initialRunContext])
  function jump(id?:string){
    const node=id? document.getElementById(id) : summary.current
    const previous = node?.querySelector<HTMLDetailsElement>('details.earlier-draft')
    if (previous) previous.open = true
    node?.focus({preventScroll:true})
    node?.scrollIntoView({block:'start'})
    setNotice(false)
  }
  const focused = useRef('')
  const linkedPlan = useRef('')
  const linkedItem = focusPlan ? new URLSearchParams(location.hash.split('?')[1]).get('item') ?? undefined : undefined
  useEffect(()=>{
    if(!visible || !taskId) {focused.current='';linkedPlan.current='';return}
    if (!task || loading || task.id!==taskId || !turns.length) return
    if (!focusPlan) linkedPlan.current=''
    if (focusPlan && linkedPlan.current!==focusPlan) {
      if (!turns.some(t=>t.id===focusPlan) && hasOlder) { void older();return }
      linkedPlan.current=focusPlan
      focused.current=currentDecision ? currentDecision.id+currentDecision.status : ''
      if (turns.some(t=>t.id===focusPlan)) jump('journey-reply-'+focusPlan)
      else setError('This version could not be found in this request.')
      return
    }
    if (!currentDecision || busy || activeFlow || initialRunContext || journeyChoices) return
    const marker=currentDecision.id+currentDecision.status
    if (answeredTurn.current === currentDecision.id) {
      answeredTurn.current = ''
      focused.current = marker
      jump('journey-reply-' + currentDecision.id)
      return
    }
    if (focused.current===marker) return
    const returning = !focused.current
    focused.current=marker
    // Opening a request should leave its title and navigation in view. Only
    // jump down for an explicit plan link or when a new reply arrives.
    if (returning) return
    const box=document.querySelector('.testing-main .chat-message-field')
    const reading = box && box.getBoundingClientRect().top>innerHeight && window.scrollY>50
    if (reading || document.activeElement?.tagName==='TEXTAREA') {setNotice(true);return}
    jump(currentDecision.run_id?undefined:'journey-reply-'+currentDecision.id)
  },[taskId,visible,currentDecision?.id,currentDecision?.status,focusPlan,loading,turns.length,hasOlder,busy,initialRunContext])
  const reviewingPlan = turns.some((turn) =>
    Boolean(turn.proposal?.scenarios.length || turn.proposal?.whole_app?.needs_setup?.length),
  )
  useEffect(() => setShowHistory(false), [taskId, reviewingPlan])
  const options = (
    <div className="request-tools">
      {!taskId && start === 'new' && (
        <details className="flow-card journey-options">
          <summary>
            <Route size={16} aria-hidden="true" />
            Journey · {journeys.find((item) => item.id === journey)?.name || journeyName || 'New journey'}
          </summary>
          <div className="task-options">
            <label>
              Journey
              <select value={journey} onChange={(event) => setJourney(event.target.value)}>
                <option value="">New journey</option>
                {journeys.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
            {!journey && (
              <label>
                Journey name <span className="muted">(optional)</span>
                <input
                  maxLength={200}
                  placeholder="e.g. Checkout"
                  value={journeyName}
                  onChange={(event) => setJourneyName(event.target.value)}
                />
              </label>
            )}
          </div>
        </details>
      )}
      <details className="flow-card exploration-options">
        <summary>
          <SlidersHorizontal size={16} aria-hidden="true" />
          App access & exploration
        </summary>
        <label className="inline-check">
          <input type="checkbox" checked={explore} disabled={busy} onChange={(event) => setExplore(event.target.checked)} />
          Explore up to 3 app pages before planning
        </label>
        <p>Explore links on this site to identify pages and controls.</p>
        <label>
          Sign-in or access setup
          <select
            value={setup}
            disabled={busy}
            onChange={(event) => {
              setSetup(event.target.value)
            }}
          >
            <option value="">No setup (public app)</option>
            {[
              ...signIns,
              ...scenarios.filter(
                (s) =>
                  s.approved &&
                  s.steps.every((step) => ['navigate', 'fill', 'click', 'assert_text', 'assert_visible'].includes(step.action)),
              ),
            ].map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <p>
          Changes here apply to this request.{' '}
          <button type="button" className="link-button" onClick={onSettings}>
            Check access or change setup
          </button>
        </p>
        <label>
          Run mode
          <select value={mode} disabled={busy} onChange={(event) => setMode(event.target.value as typeof mode)}>
            <option value="advisory">Advisory</option>
            <option value="blocking">Blocking gate</option>
          </select>
        </label>
        <p>Advisory reports outcomes. A blocking run returns a failed gate when a required check fails or cannot complete.</p>
      </details>
    </div>
  )
  const home = !taskId && !initialJourney && !initialRunContext && draftKey.endsWith(':' + start)
  const approvedChecks = scenarios.filter((check) => check.approved)
  const recent = (
    <RequestHistory
      tasks={tasks}
      runs={runs}
      taskId={taskId}
      home={home}
      busy={busy}
      expanded={showHistory}
      toggle={historyToggle}
      onToggle={setShowHistory}
      onSelect={(id) => {
        onTask(id)
        setShowHistory(false)
        workspaceHeading.current?.focus()
      }}
    />
  )
  return (
    <div
      className={`flow-page testing-layout${reviewingPlan ? ' reviewing-plan' : ''}${home ? ' request-home' : ' request-active'}`}
    >
      <header className="page-heading testing-heading">
        <div>
          <h1 ref={workspaceHeading} tabIndex={-1}>
            {home
              ? 'Plan a test'
              : latest?.proposal?.edit?.name ||
                journeys.find((item) => item.id === task?.journey_id)?.name ||
                task?.title ||
                selectedJourneyName ||
                (initialRunContext ? 'Discuss this result' : 'Test request')}
          </h1>
          {home && (
            <ProjectReadiness
              token={token}
              projectId={project.id}
              revision={configRevision}
              accessVerified={accessVerified}
              hasSignIn={Boolean(defaultSetup)}
              onAccess={onSettings}
              onRepos={onRepos}
            />
          )}
        </div>
        {home ? (
          <GlassKnot />
        ) : (
          <div className="heading-actions">
            <button
              ref={historyToggle}
              className="button button-outline history-toggle"
              aria-expanded={showHistory}
              aria-controls={showHistory ? 'recent-requests' : undefined}
              onClick={() => setShowHistory(!showHistory)}
            >
              <History size={16} />
              Recent requests
            </button>
            <button
              className="button button-outline"
              disabled={busy}
              onClick={() => {
                onTask('')
                setShowHistory(false)
                taskRequest.current = newRequestID()
              }}
            >
              <Plus size={16} />
              New test request
            </button>
          </div>
        )}
      </header>
      {!home && recent}
      <div className="testing-main">
        {error && (
          <div className="error-banner" role="alert">
            {error}
          </div>
        )}
        {loading && <p role="status">Loading saved conversation…</p>}
        {currentDecision && !currentDecision.proposal?.edit && (
          <section ref={summary} tabIndex={-1} className="request-summary" aria-label="Current request">
            <div className="flow-row">
              <div>
                <span className="eyebrow">CURRENT REQUEST</span>
                <h2 aria-live="polite">{decisionLabel}</h2>
              </div>
              <div className="journey-actions">
                {latestPlan && currentDecision !== latestPlan && (
                  <button className="link-button" onClick={() => jump('journey-reply-' + latestPlan.id)}>
                    See plan
                  </button>
                )}
                {!questionCount && (
                  <button className="link-button" onClick={() => showReply('chat')}>Continue in chat</button>
                )}
                {questionCount ? (
                  <button
                    className="button button-primary"
                    disabled={busy}
                    onClick={() => showReply(canAnswer ? 'answers' : 'chat')}
                  >
                    {questionCount === 1 ? 'Answer question' : 'Answer questions'} <ArrowRight size={15} />
                  </button>
                ) : currentDecision.run_id ? (
                  <button className="button button-primary" onClick={() => onOpenRun(currentDecision.run_id!)}>
                    View latest result <ArrowRight size={15} />
                  </button>
                ) : (
                  <button
                    className="button button-primary"
                    onClick={() => jump((reviewChecks ? 'review-' : 'journey-reply-') + currentDecision.id)}
                  >
                    {reviewChecks ? 'Review plan' : 'View details'} <ArrowRight size={15} />
                  </button>
                )}
              </div>
            </div>
            {currentDecision.run_id && latestRun && (
              <p>
                {latestRun.scenarios
                  .slice(0, 2)
                  .map((s) => s.name)
                  .join(' · ')}
                {latestRun.scenarios.length > 2 && ' …'}
              </p>
            )}
            {pendingSetup.length > 0 && (
              <button className="link-button scope-caption" onClick={() => jump('setup-' + activePlan!.id)}>
                {pendingSetup.length} {pendingSetup.length === 1 ? 'journey needs' : 'journeys need'} setup ·{' '}
                {pendingSetup[0].name} <ArrowRight size={14} />
              </button>
            )}
            {readyForReview.length > 0 && (
              <p>
                <a className="link-button" href={`#/coverage?project=${project.id}&journey=${readyForReview[0].id}`}>
                  {readyForReview.length} ready for review · {readyForReview[0].name}
                </a>
              </p>
            )}
            {currentDecision.run_id &&
              latestRun &&
              scopeLabel(latestRun) &&
              (!pendingSetup.length || latestRun.plan_scopes?.some((p) => p.omitted?.length || p.turn_id !== activePlan?.id)) && (
                <RunScope run={latestRun} compact />
              )}
          </section>
        )}
        {!taskId && selectedJourney && !editing && (selectedJourney.saved_plan || approvedChecks.some(c => c.journey_id === selectedJourney.id)) && (
          <section className="request-summary">
            <div className="eyebrow">SAVED JOURNEY</div>
            <h2>{selectedJourney.name}</h2>
            {selectedJourney.version ? <p>Version {selectedJourney.version} · {checkCount(approvedChecks.filter(c => c.journey_id === selectedJourney.id).length)}</p>
              : selectedJourney.saved_plan && <p>{selectedJourney.saved_plan.expected_outcome}</p>}
            <div className="journey-actions">
              {selectedJourney.saved_state === 'setup' ? (
                <button
                  disabled={busy}
                  className="button button-primary"
                  onClick={() => {
                    setPreparing({ task: '', id: selectedJourney.id, name: selectedJourney.name, reviewOnly: true })
                    setPrefill({
                      text: 'Prepare this journey using the connected repositories. Ask for any missing setup.',
                      id: Date.now(),
                    })
                  }}
                >
                  Prepare journey
                </button>
              ) : (
                <button
                  disabled={busy}
                  className="button button-primary"
                  onClick={() =>
                    void journeyCommand('run', 'Run ' + selectedJourney.name, '', undefined, {
                      item: selectedJourney.id,
                      requestID: newRequestID(),
                    }).catch((err) => setError(errorText(err)))
                  }
                >
                  {selectedJourney.saved_state === 'approved' || !selectedJourney.saved_plan ? 'Run saved checks' : 'Review checks'}
                </button>
              )}
              {selectedJourney.saved_plan && <a
                className="link-button"
                href={`#/test?project=${project.id}&task=${selectedJourney.saved_plan.task_id}&plan=${selectedJourney.saved_plan.turn_id}`}
              >
                Original plan
              </a>}
              {selectedJourney.saved_state === 'setup' ? <button
                className="link-button"
                disabled={busy}
                onClick={() => prepareFlow(selectedJourney.id, 'Revise the ' + selectedJourney.name + ' journey. ')}
              >
                Revise plan
              </button> : <button className="link-button" disabled={busy} onClick={() => editJourney({journey_id:selectedJourney.id}, selectedJourney.name)}>Edit journey</button>}
              <VersionHistory token={token} projectId={project.id} journeyId={selectedJourney.id} pending={selectedJourney.pending_edits}
                onEdit={editJourney} onChanged={onChanged} onOpenRun={onOpenRun}/>
            </div>
          </section>
        )}
        <div className="chat-thread request-record">
          {hasOlder && (
            <button className="link-button" onClick={() => void older()}>
              Load earlier messages
            </button>
          )}
          {turns.map((turn) => {
            const previous = Boolean(
              latestDraft && turn.sequence < latestDraft.sequence &&
              (turn.proposal?.questions.length || turn.proposal?.setup_actions?.length || turn.prompt === latestDraft.prompt) &&
              !turn.proposal?.edit && !turn.proposal?.whole_app && !turn.proposal?.resolution && !turn.proposal?.saved_flow_id &&
              !turn.run_id && !task?.approvals.some(approval => approval.turn_id === turn.id)
            )
            const Reply = previous ? 'details' : 'div'
            const firstPlan =
              turn.prompt === task?.request &&
              turn.status === 'completed' &&
              !turn.run_id &&
              Boolean(
                turn.proposal?.scenarios.length &&
                !turn.proposal.questions.length &&
                !turn.proposal.saved_flow_id &&
                !turn.proposal.resolution,
              )
            return (
              <article className="chat-exchange" key={turn.id} id={`journey-reply-${turn.id}`} tabIndex={-1}>
                {firstPlan ? (
                  <details className="chat-user-message original-request">
                    <summary>Original request · {formatDate(turn.created_at)}</summary>
                    <p>{turn.prompt}</p>
                    {turn.reply && <p>{turn.reply}</p>}
                  </details>
                ) : (
                  <div className="chat-user-message">
                    <small>Your request · {formatDate(turn.created_at)}</small>
                    {turn.proposal?.scenarios.length && turn.prompt.length > 450 ? (
                      <details className="request-preview">
                        <summary>
                          {turn.prompt.slice(0, 150).replace(/\s+\S*$/, '')}… <span>Read full request</span>
                        </summary>
                        <p>{turn.prompt}</p>
                      </details>
                    ) : (
                      <p>{turn.prompt}</p>
                    )}
                  </div>
                )}
                <Reply className={previous ? 'chat-agent-message earlier-draft' : 'chat-agent-message'}>
                  {previous && <summary>{
                    turn.status === 'error' ? 'View earlier attempt' :
                    !turn.proposal?.questions.length ? 'View earlier plan' :
                    turn.proposal.scenarios.length ? 'View earlier plan and questions' : 'View earlier questions'
                  }</summary>}
                  <div className="chat-agent-label">
                    {turn.proposal?.edit ? <><History size={17}/><strong>Journey edit</strong></> : turn.proposal?.scenarios.length && !turn.run_id ? (
                      <>
                        <ClipboardList aria-hidden="true" size={17} />
                        <strong>Test plan</strong>
                      </>
                    ) : (
                      <>
                        <img src="/qa-agent.svg" alt="" width="18" height="18" />
                        <strong>QA Agent</strong>
                      </>
                    )}
                    {turn.proposal && <small>{turn.proposal.model}</small>}
                  </div>
                  {turn.status === 'error' ? (
                    <PlanningRecovery
                      turn={turn}
                      disabled={busy}
                      onRetry={(text) => {
                        setChatForTurn(latest.id)
                        setPrefill({ text, id: Date.now() })
                      }}
                      onSettings={onAISettings}
                    />
                  ) : (
                    !turn.proposal?.edit?.draft_id && !firstPlan && !(inlineAnswers && turn === latest) && <p>{turn.reply || (turn.status === 'pending' ? 'Working on your request…' : '')}</p>
                  )}
                  {turn.journey_setup && (
                    <section aria-label="Required setup">
                      <ul>
                        {turn.journey_setup.map((item) => (
                          <li key={item}>{item}</li>
                        ))}
                      </ul>
                      <button
                        type="button"
                        className="link-button"
                        disabled={busy}
                        onClick={() => prepareFlow(turn.saved_journey_id!)}
                      >
                        Add setup details
                      </button>{' '}
                      <button
                        type="button"
                        className="link-button"
                        disabled={busy}
                        onClick={() =>
                          prepareFlow(turn.saved_journey_id!, 'Resolve the missing setup from the repos and run this journey.')
                        }
                      >
                        Resolve setup &amp; run
                      </button>
                    </section>
                  )}
                  {turn.saved_journey_id && !turn.proposal?.edit && (
                    <a className="link-button" href={`#/coverage?project=${project.id}&journey=${turn.saved_journey_id}`}>
                      View saved journey in Coverage
                    </a>
                  )}
                  {turn.proposal?.edit && <JourneyEditReply token={token} projectId={project.id} turnId={turn.id} revision={revision}
                    proposal={turn.proposal} receipt={turn.proposal.edit} prompt={turn.prompt} onChanged={() => { if (taskId) void refresh(taskId).catch(err => setError(errorText(err))) }}
                    onDraftState={turn === latest ? setLastEdit : undefined} onOpenRun={onOpenRun} onEdit={editJourney}/>}
                  {turn.proposal && !turn.proposal.edit && (
                    <>
                      {turn.proposal.resolution && <SetupSources resolution={turn.proposal.resolution} />}
                      <WholeAppReview proposal={turn.proposal} turnId={turn.id} />
                      {turn.proposal.evidence && <PlanEvidence proposal={turn.proposal} onAccess={onSettings} onRepos={onRepos} />}
                      {inlineAnswers && turn === latest ? (
                        <div ref={setAnswerTarget} id={`plan-answers-${turn.id}`} className="plan-reply" />
                      ) : turn.proposal.questions.length > 0 && (
                        <div className="chat-questions">
                          <strong>{turn === latest ? 'Questions for you' : 'Earlier questions'}</strong>
                          <ol>
                            {turn.proposal.questions.map((question, i) => (
                              <li key={i}>{question}</li>
                            ))}
                          </ol>
                          {turn === latest && canAnswer ? (
                            <button type="button" className="link-button" disabled={busy} onClick={() => showReply('answers')}>
                              Answer {questionCount === 1 ? 'this question' : 'individually'}
                            </button>
                          ) : turn.proposal.saved_flow_id && !turn.proposal.resolution?.review_only ? (
                            <button
                              className="link-button"
                              disabled={busy}
                              onClick={() =>
                                prepareFlow(
                                  turn.proposal!.saved_flow_id!,
                                  turn.proposal?.resolution
                                    ? 'Resolve setup and run this journey. Additional detail: '
                                    : undefined,
                                )
                              }
                            >
                              Answer for this journey
                            </button>
                          ) : turn === latest && (
                            <button type="button" className="link-button" disabled={busy} onClick={() => showReply('chat')}>
                              Answer in chat
                            </button>
                          )}
                        </div>
                      )}
                      {turn.proposal.assumptions.length > 0 && (
                        <details className="chat-assumptions">
                          <summary>Assumptions to review ({turn.proposal.assumptions.length})</summary>
                          <ul>
                            {turn.proposal.assumptions.map((item, i) => (
                              <li key={i}>{item}</li>
                            ))}
                          </ul>
                          {turn === latest && !turn.proposal.resolution && (
                            <button className="link-button" type="button" disabled={busy} onClick={() => showReply('chat')}>
                              Correct an assumption in chat
                            </button>
                          )}
                        </details>
                      )}
                      {task &&
                        (turn.run_id && turn.proposal.resolution ? (
                          <ExecutedSteps steps={turn.proposal.scenarios[0]?.steps ?? []} />
                        ) : (
                          <ReviewPlan
                            journeys={journeys}
                            onSave={
                              turn.proposal.saved_flow_id
                                ? undefined
                                : (index, name) => void selectPlanItem(turn.id, 'ready:' + index, name)
                            }
                            defaultMode={mode}
                            token={token}
                            project={project}
                            task={task}
                            turn={turn}
                            scenarios={scenarios}
                            busy={busy}
                            onApproved={() => refresh(task.id)}
                            onRevise={(text) => {
                              setChatForTurn(latest.id)
                              if (turn.proposal?.saved_flow_id) prepareFlow(turn.proposal.saved_flow_id, text)
                              else setPrefill({ text, id: Date.now() })
                            }}
                            onRun={(ids, requestID, settings) =>
                              launch('Run the reviewed plan', 'selected', undefined, ids, requestID, settings)
                            }
                          />
                        ))}
                      <SetupJourneys
                        proposal={turn.proposal}
                        turnId={turn.id}
                        saved={journeys}
                        busy={busy}
                        linkedItem={visible && focusPlan === turn.id ? linkedItem : undefined}
                        onSelect={(item, name, prepare, run) => void selectPlanItem(turn.id, item, name, prepare, run)}
                      />
                      {!turn.proposal.evidence && (turn.proposal.discovery_id || turn.proposal.repository_snapshots?.length) ? (
                        <details className="chat-assumptions">
                          <summary>Context used for this plan</summary>
                          {turn.proposal.discovery_id && (
                            <p>Observed app pages from discovery {turn.proposal.discovery_id.slice(0, 8)}</p>
                          )}
                          {turn.proposal.repository_snapshots?.map((source) => (
                            <p key={source.id}>
                              {source.repository} · {source.role} · {source.commit_sha.slice(0, 12)}
                            </p>
                          ))}
                        </details>
                      ) : null}
                    </>
                  )}
                  {turn.run_id && <RunCard key={runs.find(run => run.id === turn.run_id)?.screen_reviews?.[0]?.id ?? turn.run_id}
                    token={token} id={turn.run_id} onOpen={onOpenRun} />}
                </Reply>
              </article>
            )
          })}
        </div>
        {scan && (
          <section className="scan-progress flow-card" aria-label="Repository progress">
            <h3>
              {scan.current} of {scan.sources.length} repositories processed
            </h3>
            <ol>
              {scan.sources.map((source, i) => (
                <li key={source.id}>
                  <span>{source.repository}</span>
                  <strong>{i < scan.current ? 'Processed' : i === scan.current ? 'Reading' : 'Queued'}</strong>
                </li>
              ))}
            </ol>
            <p>
              Keep this tab open while scanning. If interrupted, reopen this request and send it again to resume saved batches.
            </p>
          </section>
        )}
        {progress && (
          <div className="flow-progress" role="status">
            <LoaderCircle className="spin" size={18} />
            {progress}
          </div>
        )}

        {notice && !activeFlow && (
          <button className="button button-outline latest-notice" onClick={() => jump()}>
            View latest update ↑
          </button>
        )}
        {initialRunContext && !activeFlow && (
          <div className="flow-card attached-run">
            <span>
              Attached run ·{' '}
              {attachedRun
                ? `${attachedRun.scenarios[0]?.name || 'App checks'} · ${attachedRun.status} · ${attachedRun.base_url} · ${formatDate(attachedRun.created_at)}`
                : initialRunContext}
            </span>
            <button className="link-button" onClick={onContextUsed}>
              Remove run context
            </button>
          </div>
        )}
        {journeyChoices && journeyChoices.task === taskId && (
          <form
            className="flow-card"
            key={journeyChoices.requestID}
            onSubmit={(event) => {
              event.preventDefault()
              const item = String(new FormData(event.currentTarget).get('journey'))
              void journeyCommand(journeyChoices.action, journeyChoices.prompt, journeyChoices.reference, undefined, {
                turn: journeyChoices.turn,
                item,
                requestID: journeyChoices.requestID,
              }).catch((err) => setError(errorText(err)))
            }}
          >
            <label>
              Which journey did you mean by “{journeyChoices.reference || 'this journey'}”?
              <select name="journey" defaultValue="" required>
                <option value="" disabled>
                  {journeyChoices.action === 'run' ? 'Choose a saved journey' : 'Choose from the plan'}
                </option>
                {journeyChoices.items.map((item) => (
                  <option key={item.item} value={item.item}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
            <button type="submit" className="button button-primary" disabled={busy}>
              {journeyChoices.action === 'run' ? 'Run selected journey' : 'Save selected journey'}
            </button>
            <button type="button" className="link-button" onClick={() => setJourneyChoices(null)}>
              Cancel
            </button>
          </form>
        )}
        {activeFlow && (
          <div className="flow-row attached-run">
            <strong>Preparing {activeFlow.name}</strong>
            <button className="link-button" onClick={() => setPreparing(null)}>
              Remove journey
            </button>
          </div>
        )}
        {editing && !busy && <div className="je-attached">
          <div><small>{editing.request.parent ? 'Requesting changes to a draft' : 'Editing a saved journey'}</small>
            <strong>{editing.name}</strong></div>
          <button className="link-button" onClick={() => {
            setEditContext(null)
            setPrefill(undefined)
            if (initialEdit) onCancelEdit()
          }}>Cancel edit</button>
        </div>}
        <div ref={composer} className={home ? 'test-builder' : 'continue-request'}>
          {home && (
            <RequestModes
              count={approvedChecks.length}
              value={start}
              busy={busy}
              onChange={(next) => {
                if (next === start) return
                setError('')
                onStart(next)
              }}
            />
          )}
          {home && start === 'approved' ? (
            <ApprovedChecks
              target={project.base_url}
              checks={approvedChecks}
              busy={busy}
              onRequest={() => onStart('new')}
              onRun={(ids) =>
                void launch(
                  'Run ' + checkCount(ids.length) + ' from approved checks',
                  'selected',
                  undefined,
                  ids,
                  newRequestID(),
                  { target: project.base_url, mode: 'advisory' },
                ).catch((err) => setError(errorText(err)))
              }
            />
          ) : (
            <AiProposals
              targetOrigin={project.base_url}
              token={token}
              projectId={project.id}
              configRevision={configRevision}
              onReady={onAIReady}
              onClose={() => {}}
              onReview={() => {}}
              conversation={{
                home,
                answeringInChat: Boolean(questionCount && !inlineAnswers && !activeFlow && !initialRunContext),
                planReply: inlineAnswers && latest.proposal && answerTarget?.id === `plan-answers-${latest.id}` ? {
                  turnId: latest.id,
                  questions: latest.proposal.questions,
                  hasChecks: latest.proposal.scenarios.length > 0,
                  target: answerTarget,
                  onChat: () => showReply('chat'),
                } : undefined,
                wholeMode: home && start === 'whole',
                options,
                customOptions: Boolean(journey || journeyName || setup !== defaultSetup || !explore || mode !== 'advisory'),
                prefill,
                editJourney: editing?.request,
                followUpEdit,
                setupQuestion,
                reviewOnly: activeFlow?.reviewOnly,
                currentRun: initialRunContext ? attachedRun : latestRun,
                resultID: initialRunContext || latestRunID,
                approvedCount: approvedChecks.length,
                disabled: busy || loading,
                draftKey,
                runContextId: initialRunContext,
                sourceToReview,
                initialPrompt: editing ? undefined :
                  home && start === 'whole'
                    ? 'Test the whole app end to end'
                    : !taskId && selectedJourneyName
                      ? `Test the ${selectedJourneyName}${/journey$/i.test(selectedJourneyName) ? '' : ' journey'}.`
                      : !loading && task && turns.length === 0
                        ? task.request
                        : undefined,
                onFindSource: (prompt, connect) => onFindSource(prompt || task?.request || '', connect),
                onSettings: onAISettings,
                onAccessSetup: accessVerified
                  ? undefined
                  : async (text) => {
                      if (text.trim() && !taskId) {
                        setProgress('Saving your request…')
                        try {
                          await ensureTask(text.trim())
                        } finally {
                          setProgress('')
                        }
                      }
                      onSettings()
                    },
                taskContext: true,
                send,
                preparingJourney: activeFlow?.name,
                saveJourney: taskId
                  ? async (p, r, s) => {
                      await journeyCommand('save', p, r, s)
                    }
                  : undefined,
                runJourney: async (p, r, s) => {
                  await journeyCommand('run', p, r, s)
                },
                command: (prompt, action, signal) => launch(prompt, action, signal),
              }}
            />
          )}
        </div>
      </div>
      {home && recent}
    </div>
  )
}
