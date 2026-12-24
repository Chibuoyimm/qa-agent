import { useEffect, useLayoutEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  AlertCircle, ArrowRight, Check, CircleHelp, ScanLine, MousePointer2, Play, MessageCircleQuestion, Paperclip, Box, ListChecks, ExternalLink, Info, KeyRound, LoaderCircle,
  LockKeyhole, RefreshCw, ShieldCheck, SlidersHorizontal, ChevronDown, Sparkles, Square, X,
} from 'lucide-react'
import { useTestProfiles, TemporaryAccounts } from './TemporaryAccounts'
import { api, ApiError, type EditRequest, type EditFollowUp, editJourneyRequest, continuesJourneyEdit, ambiguousScope, resultQuestion, type Run, type ProjectSource, setupRunReference, chatRunCommand, runJourneyReference, saveJourneyReference, providerName, type ChatRunAction, type AiProvider, type AiConfig, type AiProposalResponse, type ChatGptLogin, type ChatGptModel, type ChatGptProfile, type ChatGptStatus, type OpenCodeStatus, type ScenarioInput } from './api'
import { noProjectRepositories, requestsWholeApp } from './workspace'
import { OpenCodeConnection } from './OpenCodeConnection'
import { SnapshotBrowser } from './SnapshotBrowser'
import { DiscoveryBrowser } from './Discoveries'
import { PlanAnswerFields, usePlanAnswers, type PlanReply } from './PlanAnswers'
import PlanEvidence from './PlanEvidence'

type CredentialMode = 'managed' | 'byok' | 'chatgpt' | 'opencode'

function accountName(profile: ChatGptProfile): string {
  const name = profile.label || profile.email || 'ChatGPT account'
  return `${name}${profile.email && profile.email !== name ? ` · ${profile.email}` : ''} · ${profile.id.slice(0, 8)}`
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

type ConversationComposer = {
  followUpEdit?: EditFollowUp
  editJourney?: EditRequest
  planReply?: PlanReply
  answeringInChat?: boolean
  home?: boolean
  wholeMode?: boolean
  options?: ReactNode
  customOptions?: boolean
  disabled: boolean
  runContextId?: string
  draftKey?: string
  initialPrompt?: string
  onFindSource?: (prompt: string, connect?:boolean) => void
  sourceToReview?: string
  onAccessSetup?: (prompt:string) => Promise<void>
  onSettings?: () => void
  runJourney?: (prompt: string, reference: string, signal: AbortSignal) => Promise<void>
  reviewOnly?: boolean
  approvedCount?: number
  currentRun?: Run | null
  resultID?: string
  setupQuestion?: {turn:string; reviewOnly?:boolean; journey?:string; name?:string}
  preparingJourney?: string
  saveJourney?: (prompt: string, reference: string, signal: AbortSignal) => Promise<void>
  taskContext?: boolean
  prefill?: {text: string; id: number}
  send: (prompt: string, options: RequestInit) => Promise<void>
  command: (prompt: string, action: ChatRunAction, signal: AbortSignal) => Promise<void>
}

export default function AiProposals({ token, projectId, onClose, onReview, conversation, repositorySearch, signInSearch, settingsOnly = false, configRevision = 0, onReady, targetOrigin }: {
  targetOrigin?: string
  onReady?: (ready: 'ready' | 'per_request' | 'unavailable') => void
  settingsOnly?: boolean
  configRevision?: number
  token: string
  projectId: string
  onClose: () => void
  onReview: (scenario: ScenarioInput) => void
  conversation?: ConversationComposer
  signInSearch?: { sources: ProjectSource[]; send: (options: RequestInit) => Promise<void>; onBusy: (busy: boolean) => void }
  repositorySearch?: { prompt?: string; identity: string; ready: boolean; send: (options: RequestInit) => Promise<void>; onBusy: (busy: boolean) => void }
}) {
  const idPrefix = useId()
  const fieldID = (name: string) => `${idPrefix}-${name}`
  const [modelsRevision, setModelsRevision] = useState(0)
  const [loadedDraft, setLoadedDraft] = useState('')
  const [config, setConfig] = useState<AiConfig | null>(null)
  const [configLoading, setConfigLoading] = useState(true)
  const [configError, setConfigError] = useState('')
  const [provider, setProvider] = useState<AiProvider>('openai')
  const [workspaceId, setWorkspaceId] = useState('')
  const [model, setModel] = useState('')
  const [credentialMode, setCredentialMode] = useState<CredentialMode>('managed')
  const [chatgpt, setChatgpt] = useState<ChatGptStatus | null>(null)
  const [selectedProfileId, setSelectedProfileId] = useState('')
  const [chatgptModels, setChatgptModels] = useState<ChatGptModel[]>([])
  const [chatgptBusy, setChatgptBusy] = useState(false)
  const [chatgptModelsLoading, setChatgptModelsLoading] = useState(false)
  const [chatgptError, setChatgptError] = useState('')
  const [chatgptNotice, setChatgptNotice] = useState('')
  const [openCode, setOpenCode] = useState<OpenCodeStatus | null>(null)
  const [openCodeBusy, setOpenCodeBusy] = useState(false)
  const [providerKey, setProviderKey] = useState('')
  const [message, setMessage] = useState(repositorySearch?.prompt ?? '')
  const planReply = conversation?.planReply
  const answerDraft = usePlanAnswers(projectId, planReply)
  const prompt = planReply ? answerDraft.text : message
  const [context, setContext] = useState('')
  const [dismissedQuestion,setDismissedQuestion] = useState('')
  const [scopeOverride,setScopeOverride]=useState<boolean|null>(null)
  const [interpretation,setInterpretation]=useState<'new'|'approved'|'draft'|null>(null)
  const [dismissedEdit, setDismissedEdit] = useState('')
  const follow = conversation?.followUpEdit
  const replyToEdit = follow && dismissedEdit !== follow.turn && !conversation?.editJourney &&
    !requestsWholeApp(prompt) && !ambiguousScope(prompt) && continuesJourneyEdit(prompt, follow.question)
  const editing = !planReply && conversation && !conversation.wholeMode && !conversation.preparingJourney
    ? conversation.editJourney ?? (replyToEdit ? follow.request : editJourneyRequest(prompt)) : undefined
  const clarify=Boolean(!editing && !planReply && conversation?.taskContext && !conversation.wholeMode && !conversation.preparingJourney && ambiguousScope(prompt))
  const undecided=clarify && !interpretation
  const wholeApp = Boolean(!editing && !planReply && conversation?.taskContext && !conversation.preparingJourney &&
    (conversation.wholeMode || (clarify ? interpretation==='new' : scopeOverride ?? requestsWholeApp(prompt))))
  const [journey,setJourney]=useState(false)
  const [fixtureId,setFixtureId]=useState('')
  const { profiles: fixtures = [], error: fixtureError } = useTestProfiles(token,projectId,true,configRevision) ?? {}
  const [snapshotIds, setSnapshotIds] = useState<string[]>([])
  const [discoveryId, setDiscoveryId] = useState('')
  const modelOptions = useRef<HTMLDetailsElement>(null)
  const [needsPrompt, setNeedsPrompt] = useState(false)
  const [consent, setConsent] = useState(false)
  const [response, setResponse] = useState<AiProposalResponse | null>(null)
  const [requestError, setRequestError] = useState('')
  const [generating, setGenerating] = useState(false)
  const controller = useRef<AbortController | null>(null)
  const requestNumber = useRef(0)
  const loginId = useRef('')
  const authWindowRef = useRef<Window | null>(null)
  const identity = useRef(0)
  const chatgptRef = useRef<ChatGptStatus | null>(null)
  const selectedProfileIdRef = useRef('')
  const apiProviders = config?.providers ?? (config ? [{ provider: config.provider, models: config.models, managed_available: config.managed_available, byok_available: config.byok_available }] : [])
  const providers = [...apiProviders, ...(config?.opencode_enabled ? [{ provider: 'opencode-go' as const, models: [], managed_available: false, byok_available: false }] : [])]
  const selectedProvider = providers.find(item => item.provider === provider)
  const recipient = providerName(provider)
  const selectedProfile = chatgpt?.profiles.find(profile => profile.id === selectedProfileId)
  const loginPending = chatgpt?.login?.status === 'pending'


  // A repository or setup confirmation only covers the current draft and destination.
  useLayoutEffect(() => { setConsent(false) }, [conversation?.draftKey, conversation?.runContextId, model, provider, selectedProfileId, credentialMode])

  useLayoutEffect(() => {
    setInterpretation(null)
    const key = conversation?.draftKey
    if (!key) return
    setNeedsPrompt(false)
    if (modelOptions.current) modelOptions.current.open = false
    try {
      const saved = JSON.parse(sessionStorage.getItem(key) || 'null') as { prompt?: string; context?: string; snapshots?: string[]; discovery?: string; journey?: boolean; fixtureId?: string; wholeApp?: boolean | null } | null
      setMessage(saved?.prompt ?? conversation?.initialPrompt ?? '')
      setContext(saved?.context ?? '')
      setSnapshotIds(saved?.snapshots ?? [])
      setDiscoveryId(saved?.discovery ?? '')
      setScopeOverride(saved?.wholeApp??null);setJourney(saved?.journey??false);setFixtureId(saved?.fixtureId??'')
    } catch { setMessage(conversation?.initialPrompt ?? '') }
    setProviderKey('')
    setWorkspaceId('')
    setRequestError('')
    setLoadedDraft(key)
  }, [conversation?.draftKey])
  useEffect(() => {
    // The layout effect has already restored the newly selected draft. Only fill in
    // context that arrived late for the same draft (for example, a saved journey).
    if (conversation?.initialPrompt && loadedDraft === conversation.draftKey && !message && !generating) setMessage(conversation.initialPrompt)
  }, [conversation?.initialPrompt])
  useEffect(() => {
    if (!conversation?.draftKey || loadedDraft !== conversation.draftKey) return
    try { sessionStorage.setItem(loadedDraft, JSON.stringify({ prompt: message, context, snapshots: snapshotIds, discovery: discoveryId, journey, fixtureId, wholeApp:scopeOverride })) } catch { /* Draft storage may be unavailable in private browsing. */ }
  }, [message, context, snapshotIds, discoveryId, journey, fixtureId, scopeOverride, loadedDraft, conversation?.draftKey])
  useEffect(() => {
    if (!config || configLoading || !model) return
    try { localStorage.setItem(`qa-ai-choice:${projectId}`, JSON.stringify({ provider, credentialMode, model, selectedProfileId })) } catch { /* Connection keys are never persisted. */ }
  }, [config, configLoading, projectId, provider, credentialMode, model, selectedProfileId])

  useEffect(() => { selectedProfileIdRef.current = selectedProfileId }, [selectedProfileId])

  function acceptStatus(value: ChatGptStatus) {
    const previousStatus = chatgptRef.current
    const previousId = selectedProfileIdRef.current
    const nextId = value.active_profile_id || (value.profiles.some(profile => profile.id === previousId) ? previousId : value.profiles.find(profile => profile.connected)?.id || '')
    const previousProfile = previousStatus?.profiles.find(profile => profile.id === previousId)
    const nextProfile = value.profiles.find(profile => profile.id === nextId)
    if (previousStatus && (previousId !== nextId || previousProfile?.connected !== nextProfile?.connected || previousProfile?.sharing !== nextProfile?.sharing)) invalidateContext()
    chatgptRef.current = value
    selectedProfileIdRef.current = nextId
    setChatgpt(value)
    setSelectedProfileId(nextId)
    if (value.login?.id && value.login.status === 'pending') loginId.current = value.login.id
    else if (loginId.current && value.login?.id === loginId.current && value.login.status !== 'pending') loginId.current = ''
  }

  useEffect(() => {
    const abort = new AbortController()
    identity.current += 1
    loginId.current = ''
    chatgptRef.current = null
    selectedProfileIdRef.current = ''
    setChatgpt(null)
    setChatgptModels([])
    setSelectedProfileId('')
    setChatgptBusy(false)
    setConfigLoading(true)
    setConfigError('')
    void api<AiConfig>(token, '/api/ai/config', { signal: abort.signal }).then(value => {
      if (abort.signal.aborted) return
      setConfig(value)
      setOpenCode(null)
      chatgptRef.current = value.chatgpt ?? null
      setChatgpt(value.chatgpt ?? null)
      const initialProfileId = value.chatgpt?.active_profile_id || value.chatgpt?.profiles.find(profile => profile.connected)?.id || ''
      selectedProfileIdRef.current = initialProfileId
      setSelectedProfileId(initialProfileId)
      const choices = value.providers ?? [value]
      const first = choices.find(item => item.models.length && (item.managed_available || item.byok_available))
      const initial = first ?? choices.find(item => item.provider === 'openai')
      const useChatGpt = Boolean((conversation || repositorySearch || signInSearch) && value.chatgpt?.profiles.some(profile => profile.id === value.chatgpt?.active_profile_id && profile.connected && profile.sharing))
      const useOpenCode = !first && !value.chatgpt?.enabled && value.opencode_enabled
      setProvider(useChatGpt ? 'openai' : useOpenCode ? 'opencode-go' : initial?.provider ?? 'openai')
      const mode = useChatGpt ? 'chatgpt' : useOpenCode ? 'opencode' : initial?.managed_available ? 'managed' : initial?.byok_available ? 'byok' : value.chatgpt?.enabled ? 'chatgpt' : 'managed'
      setCredentialMode(mode)
      setProviderKey('')
      setWorkspaceId('')
      setModel(mode === 'chatgpt' ? '' : initial?.models[0] ?? '')
      try {
        const preferred = JSON.parse(localStorage.getItem(`qa-ai-choice:${projectId}`) || '{}') as { provider?: AiProvider; credentialMode?: CredentialMode; model?: string }
        const savedProvider = choices.find(item => item.provider === preferred.provider)
        const activeProfile = value.chatgpt?.profiles.find(profile => profile.id === value.chatgpt?.active_profile_id && profile.connected && profile.sharing)
        const eligible = preferred.provider === 'opencode-go' ? value.opencode_enabled && preferred.credentialMode === 'opencode'
          : preferred.credentialMode === 'chatgpt' ? preferred.provider === 'openai' && Boolean(activeProfile)
          : savedProvider?.models.length && (preferred.credentialMode === 'managed' ? savedProvider.managed_available : preferred.credentialMode === 'byok' && savedProvider.byok_available)
        if (eligible && preferred.provider && preferred.credentialMode) {
          setProvider(preferred.provider); setCredentialMode(preferred.credentialMode)
          setModel(preferred.credentialMode === 'chatgpt' || preferred.credentialMode === 'opencode' ? '' : savedProvider?.models.find(item => item === preferred.model) ?? savedProvider?.models[0] ?? '')
        }
      } catch { /* A saved choice is optional; current provider availability wins. */ }

    }).catch(error => {
      if (!abort.signal.aborted) setConfigError(error instanceof Error ? error.message : 'Could not load AI configuration.')
    }).finally(() => { if (!abort.signal.aborted) setConfigLoading(false) })
    return () => {
      abort.abort()
      identity.current += 1
      controller.current?.abort()
      requestNumber.current += 1
      const pendingLoginId = loginId.current
      loginId.current = ''
      authWindowRef.current?.close()
      authWindowRef.current = null
      if (pendingLoginId) void api(token, '/api/ai/chatgpt/login/cancel', { method: 'POST', body: JSON.stringify({ login_id: pendingLoginId }) }).catch(() => {})
    }
  }, [token, projectId, configRevision])

  useEffect(() => {
    if (credentialMode !== 'chatgpt' || !chatgpt?.enabled || !selectedProfile?.connected || !selectedProfile.sharing || chatgpt.active_profile_id !== selectedProfile.id) {
      setChatgptModels([])
      setChatgptModelsLoading(false)
      if (credentialMode === 'chatgpt') setModel('')
      return
    }
    const abort = new AbortController()
    setChatgptModelsLoading(true)
    setChatgptModels([])
    setModel('')
    void api<ChatGptModel[]>(token, `/api/ai/chatgpt/models?profile_id=${encodeURIComponent(selectedProfile.id)}`, { signal: abort.signal }).then(models => {
      if (abort.signal.aborted) return
      setChatgptModels(models)
      let preferred = ''
      try { preferred = JSON.parse(localStorage.getItem(`qa-ai-choice:${projectId}`) || '{}').model || '' } catch { /* Use the available default. */ }
      setModel(models.some(item => item.slug === preferred) ? preferred : models[0]?.slug ?? '')
    }).catch(error => { if (!abort.signal.aborted) setChatgptError(errorMessage(error, 'Could not load ChatGPT models.')) })
      .finally(() => { if (!abort.signal.aborted) setChatgptModelsLoading(false) })
    return () => abort.abort()
  }, [token, projectId, credentialMode, chatgpt?.active_profile_id, selectedProfile?.id, selectedProfile?.connected, selectedProfile?.sharing, modelsRevision])

  useEffect(() => {
    if (!chatgpt?.login?.id || chatgpt.login.status !== 'pending') return
    const abort = new AbortController()
    const currentIdentity = identity.current
    let polling = false
    const timer = window.setInterval(() => {
      if (polling) return
      polling = true
      void api<ChatGptStatus>(token, '/api/ai/chatgpt', { signal: abort.signal }).then(value => {
        if (currentIdentity !== identity.current) return
        acceptStatus(value)
        if (value.login?.status && value.login.status !== 'pending' && value.login.message) setChatgptNotice(value.login.message)
      }).catch(error => { if (!abort.signal.aborted) setChatgptError(errorMessage(error, 'Could not check ChatGPT connection.')) })
        .finally(() => { polling = false })
    }, 2000)
    return () => { window.clearInterval(timer); abort.abort() }
  }, [token, projectId, chatgpt?.login?.id, chatgpt?.login?.status])

  const configured = Boolean(config && ((providers.some(item => item.models.length > 0 && (item.managed_available || item.byok_available))) || config.chatgpt?.enabled || config.opencode_enabled))
  const chosenModelAvailable = credentialMode === 'opencode' ? Boolean(openCode?.models.some(item => item.id === model)) : credentialMode === 'chatgpt' ? chatgptModels.some(item => item.slug === model) : Boolean(selectedProvider?.models.includes(model))
  const credentialReady = credentialMode === 'opencode' ? Boolean(openCode?.connected && !openCodeBusy) : credentialMode === 'chatgpt' ? Boolean(selectedProfile?.connected && selectedProfile.sharing && selectedProfileId && chatgpt?.active_profile_id === selectedProfileId && !chatgptModelsLoading) : credentialMode === 'managed' ? Boolean(selectedProvider?.managed_available) : Boolean(selectedProvider?.byok_available && providerKey.trim())
  const modelReady = configured && !chatgptBusy && !openCodeBusy && (credentialMode !== 'chatgpt' || !loginPending) && chosenModelAvailable && credentialReady
  useEffect(() => { onReady?.(configured && chosenModelAvailable && credentialMode === 'byok' ? 'per_request' : configured && credentialReady && chosenModelAvailable ? 'ready' : 'unavailable') }, [onReady, configured, credentialMode, credentialReady, chosenModelAvailable])
  useEffect(() => { if (!conversation?.prefill) return; setInterpretation(null); setScopeOverride(null); setMessage(conversation.prefill.text); if (conversation.preparingJourney) setJourney(!conversation.reviewOnly); setConsent(false); setRequestError(''); document.getElementById(fieldID('ai-chat-message'))?.focus(); document.getElementById(fieldID('ai-chat-message'))?.scrollIntoView({behavior: 'smooth', block: 'center'}) }, [conversation?.prefill?.id])
  const reference = !planReply && conversation?.saveJourney ? saveJourneyReference(prompt) : null
  const setupReference = !editing && !planReply && conversation?.taskContext && !conversation.wholeMode ? setupRunReference(prompt) : null
  const question = conversation?.setupQuestion
  const replyingToSetup = Boolean(!editing && question && dismissedQuestion !== question.turn && !conversation?.preparingJourney && setupReference === null && reference===null && !clarify && !resultQuestion(prompt) && !runJourneyReference(prompt) && !chatRunCommand(prompt) && !requestsWholeApp(prompt) && !/\?|\b(?:do not|don['’]t|stop|cancel|never|instead)\b/i.test(prompt))
  const reviewOnly=Boolean(conversation?.reviewOnly || (replyingToSetup && question?.reviewOnly))
  const resolving = reviewOnly || setupReference !== null || replyingToSetup
  // For ordinary messages, the user sends the selected context by submitting the draft.
  const needsConfirmation = !signInSearch && (!conversation || wholeApp || resolving)
  const projectDraft = !repositorySearch && !signInSearch && !settingsOnly
  const canDraft = modelReady && (!needsConfirmation || consent) && Boolean(
    signInSearch?.sources.length || (prompt.trim() && (repositorySearch?.ready || projectDraft))
  )
  const [sources,setSources]=useState<ProjectSource[]|null>(null)
  const [sourceError,setSourceError]=useState('')
  const [sourceRetry, setSourceRetry] = useState(0)
  const inspecting=Boolean(conversation?.taskContext && (wholeApp || resolving || clarify))
  useEffect(()=>{
    if (!projectDraft) {setSources(null);return}
    setConsent(false)
    const abort=new AbortController()
    setSourceError('');setSources(null)
    void api<ProjectSource[]>(token,`/api/projects/${projectId}/repository-sources`,{signal:abort.signal})
      .then(value=>{if(!abort.signal.aborted)setSources(value)})
      .catch(()=>{if(!abort.signal.aborted)setSourceError('Could not check source access. Review your connections.')})
    return ()=>abort.abort()
  },[token,projectId,projectDraft,configRevision,sourceRetry])
  const runReference = !planReply && conversation?.runJourney && !resolving ? runJourneyReference(prompt) : null
  // Answers are planning input even when they quote a command such as "run all approved checks".
  const command = editing || planReply || conversation?.wholeMode || resolving || interpretation==='draft' ? null :
    conversation?.resultID && resultQuestion(prompt) ? 'explain' :
    clarify ? interpretation==='approved' ? 'all_approved' : null : runReference !== null ? 'run_journey' : reference !== null ? 'save_journey' : conversation ? chatRunCommand(prompt) : null
  const noSources=Boolean(inspecting && !command && (wholeApp || resolving) && (sources?.length===0 || sourceError))
  const waitingForSources = Boolean(projectDraft && !command && !sources)
  const emptyRequest = Boolean(!planReply && conversation?.taskContext && !prompt.trim() && !conversation?.preparingJourney && !replyingToSetup)
  const noApproved = command==='all_approved' && conversation?.taskContext && !conversation.approvedCount
  const scope = wholeApp ? 'Whole app' : journey ? 'Complete journey' : 'Focused checks'
  const availableFixtures = fixtures.filter(f => !targetOrigin || f.origins.includes(targetOrigin))
  const fixture = availableFixtures.find(f => f.id === fixtureId)
  const usesData = !editing && !command && !resolving && (wholeApp || journey)
  const missingFixture = !emptyRequest && usesData && Boolean(fixtureId) && !fixture
  const canGenerate = !answerDraft.tooLong && !missingFixture && !noApproved && !undecided && !waitingForSources && !noSources && !conversation?.disabled && !generating && Boolean(command || canDraft)
  function actionCopy() {
    if (editing) return ['Draft changes', 'Review the changes before saving or running this journey.']
    if (planReply) return [planReply.hasChecks ? 'Update plan' : 'Draft plan', '']
    if (command==='explain') return ['Explain result', 'Uses the recorded evidence only. No model call or test run.']
    if (reviewOnly) return ['Prepare for review', 'Review before running. No test data will be created.']
    if (resolving) return [replyingToSetup ? 'Use answer & run' : 'Resolve setup & run', 'Only this journey will run. I’ll ask about anything still missing.']
    if (repositorySearch) return ['Find relevant files', 'Review imported files before sharing their contents with AI.']
    if (command==='save_journey') return ['Save journey', 'Saves a journey from this plan to Coverage.']
    if (command==='run_journey') return ['Run saved journey', 'Uses this journey’s saved checks and approval for the project target.']
    if (command) return ['Send and run checks', noApproved ? 'Approve a plan before running checks.' : 'Runs the existing approved checks.']
    if (conversation) return [conversation.taskContext ? 'Draft plan' : 'Send message', wholeApp ? 'You’ll review the plan before any checks run.' : '']
    return ['Generate proposals', 'Drafts remain unapproved and unsaved until you review them.']
  }
  const [submitLabel,confirmation] = actionCopy()
  const selectedSources = [snapshotIds.length ? `${snapshotIds.length} selected repository ${snapshotIds.length === 1 ? 'snapshot' : 'snapshots'}` : '', discoveryId ? 'one selected discovery' : ''].filter(Boolean).join(' and ')

  useEffect(() => { if (repositorySearch) invalidateContext() }, [repositorySearch?.identity])
  const onBusy = repositorySearch?.onBusy ?? signInSearch?.onBusy
  useEffect(() => { onBusy?.(generating); return () => onBusy?.(false) }, [generating, onBusy])

  function invalidateContext() {
    requestNumber.current += 1
    controller.current?.abort()
    controller.current = null
    setGenerating(false)
    setResponse(null)
    setConsent(false)
  }

  function changeMode(mode: CredentialMode) {
    if (mode === credentialMode) return
    invalidateContext()
    setRequestError('')
    setCredentialMode(mode)
    setProviderKey('')
    setWorkspaceId('')
    setModel(mode === 'chatgpt' ? '' : selectedProvider?.models[0] ?? '')
  }

  function changeProvider(next: AiProvider) {
    if (next === provider) return
    const chosen = providers.find(item => item.provider === next)
    invalidateContext()
    setRequestError('')
    setProvider(next)
    setProviderKey('')
    setWorkspaceId('')
    setOpenCode(null)
    const mode = next === 'opencode-go' ? 'opencode' : chosen?.managed_available ? 'managed' : chosen?.byok_available ? 'byok' : next === 'openai' && chatgpt?.enabled ? 'chatgpt' : 'byok'
    setCredentialMode(mode)
    setModel(mode === 'chatgpt' ? '' : chosen?.models[0] ?? '')
  }

  async function connectChatgpt(profileId?: string) {
    // Open from the click itself so browsers do not block the authorization tab.
    const authWindow = window.open('', '_blank')
    if (!authWindow) { setChatgptError('Allow pop-ups for this site, then try connecting again.'); return }
    authWindow.opener = null
    authWindowRef.current = authWindow
    invalidateContext()
    setChatgptBusy(true)
    setChatgptError('')
    setChatgptNotice('')
    const currentIdentity = identity.current
    let newLoginId = ''
    try {
      const result = await api<ChatGptLogin>(token, '/api/ai/chatgpt/login', {
        method: 'POST', body: JSON.stringify(profileId ? { profile_id: profileId } : {}),
      })
      newLoginId = result.id
      if (currentIdentity !== identity.current) {
        authWindow.close()
        void api(token, '/api/ai/chatgpt/login/cancel', { method: 'POST', body: JSON.stringify({ login_id: result.id }) }).catch(() => {})
        return
      }
      const authUrl = new URL(result.auth_url)
      if (authUrl.origin !== 'https://auth.openai.com' || authUrl.pathname !== '/api/accounts/authorize') throw new Error('The authorization link was invalid. Try connecting again.')
      loginId.current = result.id
      authWindow.location.href = authUrl.href
      setChatgpt(value => value ? { ...value, login: { id: result.id, status: 'pending', message: '' } } : value)
    } catch (error) {
      authWindow.close()
      if (authWindowRef.current === authWindow) authWindowRef.current = null
      if (newLoginId) {
        loginId.current = ''
        void api(token, '/api/ai/chatgpt/login/cancel', { method: 'POST', body: JSON.stringify({ login_id: newLoginId }) }).catch(() => {})
      }
      if (currentIdentity === identity.current) setChatgptError(errorMessage(error, 'Could not start ChatGPT connection.'))
    } finally {
      if (currentIdentity === identity.current) setChatgptBusy(false)
    }
  }

  async function cancelChatgptLogin() {
    const pendingId = loginId.current || chatgpt?.login?.id
    if (!pendingId) return
    loginId.current = ''
    authWindowRef.current?.close()
    authWindowRef.current = null
    setChatgpt(value => value ? { ...value, login: undefined } : value)
    setChatgptBusy(true)
    const currentIdentity = identity.current
    try {
      await api(token, '/api/ai/chatgpt/login/cancel', { method: 'POST', body: JSON.stringify({ login_id: pendingId }) })
      if (currentIdentity === identity.current) setChatgptNotice('ChatGPT connection cancelled.')
    } catch (error) { if (currentIdentity === identity.current) setChatgptError(errorMessage(error, 'Could not cancel ChatGPT connection.')) }
    finally { if (currentIdentity === identity.current) setChatgptBusy(false) }
  }

  async function refreshChatgpt() {
    setChatgptBusy(true)
    setChatgptError('')
    const currentIdentity = identity.current
    try {
      const status = await api<ChatGptStatus>(token, '/api/ai/chatgpt')
      if (currentIdentity === identity.current) { acceptStatus(status); setModelsRevision(value => value + 1) }
    } catch (error) { if (currentIdentity === identity.current) setChatgptError(errorMessage(error, 'Could not refresh ChatGPT status.')) }
    finally { if (currentIdentity === identity.current) setChatgptBusy(false) }
  }

  async function updateChatgpt(path: 'select' | 'disconnect', profileId: string) {
    invalidateContext()
    setChatgptBusy(true)
    setChatgptError('')
    setChatgptNotice('')
    const currentIdentity = identity.current
    try {
      const status = await api<ChatGptStatus>(token, `/api/ai/chatgpt/${path}`, {
        method: 'POST', body: JSON.stringify({ profile_id: profileId }),
      })
      if (currentIdentity === identity.current) {
        acceptStatus(status)
        if (status.message) setChatgptNotice(status.message)
        else if (path === 'disconnect') setChatgptNotice('ChatGPT account disconnected.')
      }
    } catch (error) { if (currentIdentity === identity.current) setChatgptError(errorMessage(error, `Could not ${path} this ChatGPT account.`)) }
    finally { if (currentIdentity === identity.current) setChatgptBusy(false) }
  }

  async function generate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setRequestError('')
    if (!canGenerate) return
    if (conversation && command) {
      const abort = new AbortController()
      controller.current = abort
      const currentRequest = ++requestNumber.current
      setGenerating(true)
      try {
        if (command==='explain' && conversation.resultID) {
          await conversation.send(prompt.trim(),{method:'POST',signal:abort.signal,body:JSON.stringify({prompt:prompt.trim(),explain_run:conversation.resultID})})
        } else if (command === 'run_journey' && runReference !== null) {
          await conversation.runJourney!(prompt.trim(), runReference, abort.signal)
        } else if (command === 'save_journey' && reference !== null) {
          await conversation.saveJourney!(prompt.trim(), reference, abort.signal)
        } else if (command === 'all_approved' || command === 'rerun_failed') {
          await conversation.command(prompt.trim(), command, abort.signal)
        }
        if (currentRequest === requestNumber.current && !abort.signal.aborted) {
          setMessage('');setScopeOverride(null);setInterpretation(null);setConsent(false)
          if (resolving) setJourney(false)
        }
      } catch (error) {
        if (currentRequest === requestNumber.current && !abort.signal.aborted) setRequestError(errorMessage(error, command === 'explain' ? 'Could not read this result.' : command === 'save_journey' ? 'Could not save the journey.' : 'Could not start checks.'))
      } finally {
        if (currentRequest === requestNumber.current) { setGenerating(false); controller.current = null }
      }
      return
    }
    if (!config || !configured) { setRequestError('AI proposal generation is not configured on this server.'); return }
    if (credentialMode === 'chatgpt' && loginPending) { setRequestError('Finish or cancel ChatGPT connection before generating.'); return }
    if (!chosenModelAvailable) { setRequestError('Choose an available model.'); return }
    if (!signInSearch && (!prompt.trim() || prompt.length > 4000)) { setRequestError('Testing request must be 1–4000 characters.'); return }
    if (context.length > 60000) { setRequestError('Shorten the application context to 60,000 characters.'); return }
    if (credentialMode === 'managed' && !selectedProvider?.managed_available) { setRequestError('Managed access is unavailable on this server.'); return }
    if (credentialMode === 'byok' && (!selectedProvider?.byok_available || !providerKey.trim())) { setRequestError('Enter a provider key to use BYOK.'); return }
    if (credentialMode === 'chatgpt' && (!chatgpt?.enabled || !selectedProfile?.connected || !selectedProfile.sharing || chatgpt.active_profile_id !== selectedProfileId)) { setRequestError('Connect and select a ChatGPT account that can share requests.'); return }
    if (credentialMode === 'opencode' && (!openCode?.connected || openCodeBusy)) { setRequestError('Connect your OpenCode Go subscription and choose a model.'); return }

    const abort = new AbortController()
    controller.current = abort
    const currentRequest = ++requestNumber.current
    const transientKey = providerKey.trim()
    const transientWorkspace = workspaceId.trim()
    setProviderKey('')
    setWorkspaceId('')
    setGenerating(true)
    setResponse(null)
    try {
      const connection = {
        provider, model, credential_mode: credentialMode,
        ...(credentialMode === 'chatgpt' ? { chatgpt_profile_id: selectedProfileId } : {}),
        ...(projectDraft && sources ? {project_refs: Object.fromEntries(sources.map(source => [source.id, source.ref]))} : {}),
        consent: true,
      }
      const options: RequestInit = {
        method: 'POST',
        signal: abort.signal,
        headers: credentialMode === 'byok' ? { 'X-QA-Provider-Key': transientKey, ...(provider === 'anthropic' && transientWorkspace ? { 'X-QA-Anthropic-Workspace': transientWorkspace } : {}) } : undefined,
        body: JSON.stringify(signInSearch ? { ...connection, refs: Object.fromEntries(signInSearch.sources.map(s => [s.id, s.ref])) } : { ...connection, ...(resolving ? {resolve_and_run:{review_only:reviewOnly,reference:conversation?.reviewOnly ? '' : setupReference ?? (question?.journey ? '' : prompt.trim()),target:targetOrigin}, ...(replyingToSetup && question?.journey ? {saved_flow_id:question.journey} : {})} : {}), ...(wholeApp && !resolving ? {whole_app:true} : {}), edit_journey: editing, journey: !editing && journey && !wholeApp, fixture_id: !editing && !resolving && (journey || wholeApp) ? fixtureId : '', prompt: prompt.trim(), context: context.trim(), repository_snapshot_ids: snapshotIds, ...(discoveryId ? { discovery_id: discoveryId } : {}) }),
      }
      if (signInSearch) {
        await signInSearch.send(options)
      } else if (repositorySearch) {
        await repositorySearch.send(options)
        if (currentRequest === requestNumber.current && !abort.signal.aborted) setConsent(false)
      } else if (conversation) {
        await conversation.send(prompt.trim(), options)
        if (currentRequest === requestNumber.current && !abort.signal.aborted) {
          if (planReply) answerDraft.clear()
          else { setMessage('');setScopeOverride(null);setInterpretation(null) }
          setConsent(false)
          if (resolving) setJourney(false)
        }
      } else {
        const result = await api<AiProposalResponse>(token, `/api/projects/${encodeURIComponent(projectId)}/proposals`, options)
        if (currentRequest === requestNumber.current && !abort.signal.aborted) setResponse(result)
      }
    } catch (error) {
      if (currentRequest === requestNumber.current && !abort.signal.aborted) {
        if (projectDraft && error instanceof ApiError && error.status === 409) setSourceRetry(v => v + 1)
        setRequestError(error instanceof Error ? error.message : 'Proposal generation failed.')
      }
    } finally {
      setProviderKey('')
      if (currentRequest === requestNumber.current) { setGenerating(false); controller.current = null }
    }
  }

  function cancel() {
    requestNumber.current += 1
    controller.current?.abort()
    controller.current = null
    setGenerating(false)
    setProviderKey('')
    setRequestError(signInSearch ? 'Search stopped. No sign-in was saved.' : conversation ? command === 'save_journey' ? 'Stopped waiting. Check this conversation for the save confirmation.' : command ? 'Stopped waiting. Refresh chat to check whether the run was queued.' : 'Draft request cancelled. No checks were run.' : repositorySearch ? 'Search cancelled. Refresh saved snapshots to check whether an import completed.' : 'Request cancelled. No proposals were saved.')
  }

  const contextField = (
    <>
      <label className="field-label" htmlFor={fieldID('ai-context')}>
        Application context{' '}
        <span className="optional">optional</span>
      </label>
      <textarea
        id={fieldID('ai-context')}
        maxLength={60000}
        rows={conversation?.taskContext ? 3 : 9}
        placeholder="Add requirements, test data rules, or a specific outcome the browser should verify."
        value={context}
        onChange={(event) => {
          setContext(event.target.value)
          invalidateContext()
        }}
      />
      <div className="input-count">{context.length.toLocaleString()} / 60,000</div>
    </>
  )
  const modelField = (
    <>
      <label className="field-label" htmlFor={fieldID('ai-model')}>
        Model
      </label>
      <select
        id={fieldID('ai-model')}
        value={model}
        disabled={
          credentialMode === 'opencode'
            ? !openCode?.connected || openCodeBusy
            : credentialMode === 'chatgpt' &&
              (!selectedProfile?.connected ||
                !selectedProfile.sharing ||
                chatgpt?.active_profile_id !== selectedProfileId ||
                chatgptModelsLoading)
        }
        onChange={(event) => {
          invalidateContext()
          setModel(event.target.value)
        }}
      >
        {credentialMode === 'opencode' ? (
          <>
            <option value="">{openCodeBusy ? 'Loading models…' : 'Choose a Go model'}</option>
            {openCode?.models.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </>
        ) : credentialMode === 'chatgpt' ? (
          <>
            <option value="">{chatgptModelsLoading ? 'Loading models…' : 'Choose a model'}</option>
            {chatgptModels.map((item) => (
              <option key={item.slug} value={item.slug}>
                {item.display_name || item.slug}
              </option>
            ))}
          </>
        ) : (
          selectedProvider?.models.map((item) => (
            <option key={item} value={item}>
              {item}
            </option>
          ))
        )}
      </select>
      {credentialMode === 'chatgpt' && selectedProfile?.connected && !selectedProfile.sharing && (
        <p className="ai-key-note">Reconnect this account to authorize sharing requests.</p>
      )}
      {credentialMode === 'chatgpt' &&
        selectedProfile?.connected &&
        selectedProfile.sharing &&
        chatgpt?.active_profile_id !== selectedProfileId && (
          <p className="ai-key-note">Choose “Use this account” to load its models.</p>
        )}
      {credentialMode === 'chatgpt' &&
        selectedProfile?.connected &&
        selectedProfile.sharing &&
        chatgpt?.active_profile_id === selectedProfileId &&
        !chatgptModelsLoading &&
        chatgptModels.length === 0 && <p className="ai-key-note">No models are available for this account.</p>}
    </>
  )
  const connectionFields = (
    <>
      <div className="ai-settings-heading">
        <KeyRound size={17} />
        <strong>Generation settings</strong>
      </div>
      <label className="field-label" htmlFor={fieldID('ai-provider')}>
        Provider
      </label>
      <select id={fieldID('ai-provider')} value={provider} onChange={(event) => changeProvider(event.target.value as AiProvider)}>
        {providers.map((item) => (
          <option
            key={item.provider}
            value={item.provider}
            disabled={!item.models.length && item.provider !== 'opencode-go' && !(item.provider === 'openai' && chatgpt?.enabled)}
          >
            {providerName(item.provider)}
            {!item.models.length && item.provider !== 'opencode-go' && !(item.provider === 'openai' && chatgpt?.enabled)
              ? ' (unavailable)'
              : ''}
          </option>
        ))}
      </select>
      <div className="field-label ai-access-label">Access mode</div>
      <div className="ai-mode-options">
        {provider === 'opencode-go' && (
          <label className="chosen">
            <input type="radio" name="credential-mode" value="opencode" checked readOnly />
            <span>
              <strong>Go / Go Plus subscription</strong>
              <small>Use the local OpenCode connection</small>
            </span>
          </label>
        )}
        {selectedProvider?.managed_available && selectedProvider.models.length > 0 && (
          <label className={credentialMode === 'managed' ? 'chosen' : ''}>
            <input
              type="radio"
              name="credential-mode"
              value="managed"
              checked={credentialMode === 'managed'}
              onChange={() => changeMode('managed')}
            />
            <span>
              <strong>Managed</strong>
              <small>Server configured key</small>
            </span>
          </label>
        )}
        {selectedProvider?.byok_available && selectedProvider.models.length > 0 && (
          <label className={credentialMode === 'byok' ? 'chosen' : ''}>
            <input
              type="radio"
              name="credential-mode"
              value="byok"
              checked={credentialMode === 'byok'}
              onChange={() => changeMode('byok')}
            />
            <span>
              <strong>Bring your own key</strong>
              <small>For this request only</small>
            </span>
          </label>
        )}
        {provider === 'openai' && chatgpt?.enabled && (
          <label className={credentialMode === 'chatgpt' ? 'chosen' : ''}>
            <input
              type="radio"
              name="credential-mode"
              value="chatgpt"
              checked={credentialMode === 'chatgpt'}
              onChange={() => changeMode('chatgpt')}
            />
            <span>
              <strong>ChatGPT subscription</strong>
              <small>Use a connected account</small>
            </span>
          </label>
        )}
      </div>
      {credentialMode === 'opencode' && (
        <OpenCodeConnection
          key={token}
          token={token}
          disabled={generating}
          onBusy={setOpenCodeBusy}
          onStatus={(status) => {
            invalidateContext()
            setOpenCode(status)
            setModel('')
          }}
        />
      )}
      {credentialMode === 'chatgpt' && chatgpt?.enabled && (
        <div className="ai-chatgpt">
          <p>
            Use your ChatGPT plan for proposals. Connect in your browser to authorize requests from this local app; no API key is
            needed.
          </p>
          {chatgpt.profiles.length > 0 && (
            <>
              <label className="field-label" htmlFor={fieldID('ai-chatgpt-account')}>
                Account
              </label>
              <select
                id={fieldID('ai-chatgpt-account')}
                value={selectedProfileId}
                disabled={chatgptBusy || loginPending}
                onChange={(event) => {
                  invalidateContext()
                  selectedProfileIdRef.current = event.target.value
                  setSelectedProfileId(event.target.value)
                  setChatgptError('')
                  setChatgptNotice('')
                }}
              >
                <option value="">Choose an account</option>
                {chatgpt.profiles.map((profile) => (
                  <option key={profile.id} value={profile.id}>
                    {accountName(profile)}
                    {profile.connected ? '' : ' (disconnected)'}
                  </option>
                ))}
              </select>
            </>
          )}
          <div className="ai-chatgpt-actions">
            {selectedProfile?.connected ? (
              <>
                <span className="ai-connected">
                  <Check size={14} />
                  Connected{selectedProfile.sharing ? '' : ' · sharing unavailable'}
                </span>
                {chatgpt.active_profile_id !== selectedProfile.id && selectedProfile.sharing && (
                  <button
                    type="button"
                    className="button"
                    disabled={chatgptBusy || loginPending}
                    onClick={() => void updateChatgpt('select', selectedProfile.id)}
                  >
                    Use this account
                  </button>
                )}
                <button
                  type="button"
                  className="button"
                  disabled={chatgptBusy || loginPending}
                  onClick={() => void connectChatgpt(selectedProfile.id)}
                >
                  Reconnect account
                </button>
                <button
                  type="button"
                  className="link-button"
                  disabled={chatgptBusy || loginPending}
                  onClick={() => void updateChatgpt('disconnect', selectedProfile.id)}
                >
                  Disconnect
                </button>
              </>
            ) : (
              <button
                type="button"
                className="button"
                disabled={chatgptBusy || loginPending}
                onClick={() => void connectChatgpt(selectedProfile?.id)}
              >
                {selectedProfile ? 'Reconnect account' : 'Continue with ChatGPT'}
              </button>
            )}
            {chatgpt.profiles.length > 0 && (
              <button
                type="button"
                className="link-button"
                disabled={chatgptBusy || loginPending}
                onClick={() => void connectChatgpt()}
              >
                Add another account
              </button>
            )}
            <button type="button" className="link-button" disabled={chatgptBusy} onClick={() => void refreshChatgpt()}>
              <RefreshCw size={13} />
              Refresh
            </button>
          </div>
          {chatgpt.login?.status === 'pending' && (
            <div className="ai-chatgpt-pending">
              <LoaderCircle size={14} className="spin" />
              <span>Finish connecting in the browser tab. Checking for authorization…</span>
              <button type="button" className="link-button" disabled={chatgptBusy} onClick={() => void cancelChatgptLogin()}>
                Cancel
              </button>
            </div>
          )}
          {chatgptError && (
            <div className="error-banner">
              <AlertCircle size={16} />
              <span>{chatgptError}</span>
            </div>
          )}
          {chatgptNotice && <p className="ai-chatgpt-notice">{chatgptNotice}</p>}
          <a href="https://chatgpt.com/settings/usage" target="_blank" rel="noopener noreferrer">
            Manage usage <ExternalLink size={12} />
          </a>
        </div>
      )}
    </>
  )
  const modelFields = (
    <>
      {configError && <div className="error-banner">{configError}</div>}
      {!configured && <p>Connect an AI provider to draft new checks. You can still run approved checks.</p>}
      <div className="ai-form-grid">
        <div className="ai-main-fields">
          {!conversation && !signInSearch && !settingsOnly && (
            <>
              <label className="field-label" htmlFor={fieldID('ai-request')}>
                Testing request <span>*</span>
              </label>
              <textarea
                id={fieldID('ai-request')}
                maxLength={4000}
                rows={4}
                placeholder="What business behaviour should be checked? What could go wrong?"
                value={prompt}
                onChange={(event) => {
                  setMessage(event.target.value)
                  invalidateContext()
                }}
              />
              <div className="input-count">{prompt.length} / 4,000</div>
            </>
          )}
          {!conversation?.taskContext && !repositorySearch && !signInSearch && !settingsOnly && contextField}
        </div>
        <div className="ai-settings">
          {conversation?.taskContext ? (
            <>
              {modelField}
              <details
                className="provider-controls"
                open={(!chosenModelAvailable && !chatgptModelsLoading && !openCodeBusy) || undefined}
              >
                <summary>
                  {credentialMode === 'chatgpt'
                    ? 'ChatGPT plan'
                    : credentialMode === 'opencode'
                      ? 'OpenCode Go'
                      : recipient + (credentialMode === 'byok' ? ' key' : ' · Managed')}{' '}
                  · Change connection
                </summary>
                {connectionFields}
              </details>
            </>
          ) : (
            connectionFields
          )}
          {!conversation?.taskContext && modelField}
          {credentialMode === 'byok' && settingsOnly && (
            <p>Enter a one-time key when you draft a test plan or search for source files.</p>
          )}
          {credentialMode === 'byok' && !settingsOnly && (
            <>
              <label className="field-label" htmlFor={fieldID('ai-provider-key')}>
                {recipient} API key
              </label>
              <input
                id={fieldID('ai-provider-key')}
                type="password"
                autoComplete="off"
                placeholder="Enter key for this request"
                value={providerKey}
                onChange={(event) => {
                  setProviderKey(event.target.value)
                  invalidateContext()
                }}
              />
              {provider === 'anthropic' && (
                <>
                  <label className="field-label" htmlFor={fieldID('ai-workspace')}>
                    Anthropic workspace ID <span className="optional">optional</span>
                  </label>
                  <input
                    id={fieldID('ai-workspace')}
                    type="text"
                    autoComplete="off"
                    placeholder="wrkspc_…"
                    value={workspaceId}
                    onChange={(event) => {
                      setWorkspaceId(event.target.value)
                      invalidateContext()
                    }}
                  />
                  <p className="ai-workspace-note">Required for a key that is not scoped to one workspace.</p>
                </>
              )}
              <p className="ai-key-note">
                <LockKeyhole size={13} />
                Cleared on submit. Never stored in browser storage.
              </p>
            </>
          )}
        </div>
      </div>
    </>
  )
  if (signInSearch) {
    if (configLoading) return <p role="status">Checking your AI connection…</p>
    if (!configured) return <p role="status">{configError || 'Connect an AI model to find sign-in automatically.'}</p>
    const loadingModel = chatgptModelsLoading || openCodeBusy
    return (
      <form className="ai-panel access-search" onSubmit={generate}>
        <details className="chat-model-settings" open={(!modelReady && !loadingModel && !generating) || undefined}>
          <summary>
            AI connection{' '}
            <span>
              {recipient}
              {model && ' · ' + model}
            </span>
          </summary>
          <fieldset disabled={generating}>{modelFields}</fieldset>
        </details>
        <p id={fieldID('share-info')}>
          Share file lists and relevant code with {recipient} to find the sign-in steps. Your test account stays on the browser
          worker.
        </p>
        {requestError && (
          <p className="error-banner" role="alert">
            {requestError}
          </p>
        )}
        {generating ? (
          <div className="flow-row">
            <span role="status">
              <LoaderCircle className="spin" size={16} /> Looking through the code…
            </span>
            <button type="button" className="link-button" onClick={cancel}>
              Stop search
            </button>
          </div>
        ) : (
          <button
            type="submit"
            className="button button-primary"
            aria-describedby={fieldID('share-info')}
            disabled={!canGenerate}
          >
            <Sparkles size={16} aria-hidden="true" />
            {loadingModel ? 'Loading models…' : 'Share & find sign-in'}
          </button>
        )}
      </form>
    )
  }
  const modelLabel =
    credentialMode === 'opencode'
      ? openCode?.models.find((item) => item.id === model)?.name || model
      : credentialMode === 'chatgpt'
        ? chatgptModels.find((item) => item.slug === model)?.display_name || model
        : model
  function showModelPicker(key = false) {
    setNeedsPrompt(false)
    const options = modelOptions.current
    if (!options) return
    options.open = true
    const field = options.querySelector<HTMLElement>(key ? 'input[type=password]' : 'select[id$="-ai-model"]:enabled')
    const focus = field ?? options.querySelector<HTMLElement>('.provider-controls summary') ?? options.querySelector('summary')
    focus?.focus()
    focus?.scrollIntoView({ block: 'nearest' })
  }
  const modelCaption =
    chatgptModelsLoading || openCodeBusy ? 'Loading models…' : configured ? modelLabel || 'Choose model' : 'AI unavailable'
  const requestModel = conversation?.taskContext && configured && !command && (
    <button
      type="button"
      className="request-model"
      aria-label={`Change model, ${modelCaption}`}
      title={`Change model · ${modelCaption}`}
      disabled={generating || conversation.disabled}
      onClick={() => showModelPicker()}
    >
      <Box size={15} aria-hidden="true" />
      <span>{modelCaption}</span>
      <ChevronDown size={14} aria-hidden="true" />
    </button>
  )
  const toolGroup = fieldID('composer-tools')
  const modelSettings = conversation ? (
    <details className="chat-model-settings" ref={modelOptions} name={toolGroup}>
      <summary title="Choose a connection and model">
        <Box size={17} aria-hidden="true" />
        <span>{modelCaption}</span>
        <ChevronDown size={14} />
      </summary>
      {modelFields}
    </details>
  ) : (
    <section className="model-fields">
      {settingsOnly && <h2>AI connection</h2>}
      {modelFields}
    </section>
  )
  const sourceSettings = !repositorySearch && !settingsOnly && (
    <details
      className="chat-source-settings"
      name={toolGroup}
      open={conversation?.sourceToReview || !conversation ? true : undefined}
    >
      <summary title="Add context">
        <Paperclip size={16} aria-hidden="true" />
        Add context
        {selectedSources && <span className="source-selection-count">{snapshotIds.length + Number(Boolean(discoveryId))}</span>}
        {context.trim() && <span className="custom-dot" aria-label="Context added" />}
      </summary>
      {conversation?.taskContext && <div className="additional-context">{contextField}</div>}
      {conversation?.onFindSource && (
        <button type="button" className="button button-outline" onClick={() => conversation.onFindSource!(prompt)}>
          Find relevant source
        </button>
      )}
      <div className="ai-repository-section">
        <div className="ai-repository-heading">
          <div>
            <div className="eyebrow">SOURCE CONTEXT</div>
            <h3>Use a specific version</h3>
            <p>
              QA Agent checks connected repositories automatically. Select a saved snapshot to use that version for a repository.
            </p>
          </div>
        </div>
        <SnapshotBrowser
          token={token}
          projectId={projectId}
          refreshKey={configRevision}
          focusSnapshotId={conversation?.sourceToReview}
          selected={snapshotIds}
          onSelectionChange={(ids) => {
            setSnapshotIds(ids)
            invalidateContext()
          }}
        />
      </div>
      <div className="ai-repository-section">
        <div className="ai-repository-heading">
          <div>
            <div className="eyebrow">OPTIONAL BROWSER CONTEXT</div>
            <h3>Review discovery observations</h3>
            <p>
              Select one completed discovery. Observed text must be checked against your requirements before it becomes a test
              expectation.
            </p>
          </div>
        </div>
        <DiscoveryBrowser
          token={token}
          projectId={projectId}
          selectedId={discoveryId}
          onSelectionChange={(id) => {
            setDiscoveryId(id)
            invalidateContext()
          }}
        />
      </div>
    </details>
  )
  const suggestions = [
    { text: 'Test the whole app', detail: 'Find journeys across your repositories.', Icon: ScanLine },
    ...(conversation?.resultID
      ? [
          { text: 'What did we test?', detail: 'See the scope of this run.', Icon: MessageCircleQuestion },
          ...(conversation.currentRun?.status === 'failed'
            ? [{ text: 'Why did this fail?', detail: 'Review the recorded evidence.', Icon: CircleHelp }]
            : []),
        ]
      : [{ text: 'Test a feature', detail: 'Focus on a flow or expected outcome.', Icon: MousePointer2 }]),
    ...(conversation?.approvedCount
      ? [
          {
            text: 'Run approved checks (' + conversation.approvedCount + ')',
            detail: 'Review the number of checks and target before starting.',
            Icon: ListChecks,
          },
        ]
      : []),
  ]
  const panel = (
    <section
      className={conversation ? 'ai-panel chat-composer' : 'ai-panel'}
      aria-label={planReply ? 'Answer plan questions' : repositorySearch ? 'Agent file search' : conversation ? 'Chat composer' : 'AI scenario proposals'}
    >
      {!conversation && !settingsOnly && (
        <div className="ai-panel-head">
          <div className="ai-panel-icon">
            <Sparkles size={20} />
          </div>
          <div>
            <div className="eyebrow">{repositorySearch ? 'AGENT FILE SEARCH' : 'AI ASSISTED DRAFTING'}</div>
            <h2>{repositorySearch ? 'What should the agent inspect?' : 'Ask AI to propose checks'}</h2>
            <p>
              {repositorySearch
                ? 'The AI receives file names and sizes to choose relevant files. Review imported content below before using it in Chat.'
                : 'Describe what you want to test and supply the relevant facts. You review every draft before it can run.'}
            </p>
          </div>
          <button
            className="icon-button"
            onClick={onClose}
            aria-label={repositorySearch ? 'Close file search' : 'Close AI proposals'}
          >
            <X size={19} />
          </button>
        </div>
      )}
      {!conversation && !repositorySearch && !settingsOnly && (
        <div className="ai-boundary">
          <Info size={16} />
          <span>
            QA Agent checks connected repositories, app setup and relevant approved tests. You can add your own requirements or
            choose a specific version of the code.
          </span>
        </div>
      )}
      {configLoading ? (
        <div className="ai-config-state">
          <LoaderCircle size={18} className="spin" />
          Checking model availability…
        </div>
      ) : configError && !conversation ? (
        <div className="error-banner">
          <AlertCircle size={17} />
          <span>Could not load AI configuration: {configError}</span>
        </div>
      ) : (!config || !configured) && !conversation ? (
        <div className="ai-unavailable">
          <LockKeyhole size={22} />
          <div>
            <strong>Proposal generation is unavailable</strong>
            <p>No model access is configured on this server. Ask the operator to configure access, then reopen this panel.</p>
          </div>
        </div>
      ) : (
        <>
          {generating && conversation?.taskContext && (
            <div className="request-pending">
              <p>{prompt}</p>
              <div className="flow-row">
                <span>{command ? submitLabel : modelCaption}</span>
                <button className="button button-outline" type="button" onClick={cancel}>
                  <Square size={14} />
                  Cancel request
                </button>
              </div>
            </div>
          )}
          <form
            hidden={generating && conversation?.taskContext}
            onSubmit={generate}
            onKeyDown={(event) => {
              // Enter in a settings field must not submit the message.
              if (conversation && event.key === 'Enter' && event.target instanceof HTMLInputElement) event.preventDefault()
            }}
          >
            {editing && replyToEdit && <div className="flow-row">
              <span>{follow.question ? 'Replying about ' : 'Updating the draft for '}{follow.name}</span>
              <button type="button" className="link-button" onClick={() => setDismissedEdit(follow.turn)}>Start a separate plan</button>
            </div>}
            {replyingToSetup && (
              <div className="flow-row">
                <span>Replying about {question?.name || 'the missing setup'}</span>
                <button
                  type="button"
                  className="link-button"
                  onClick={() => {
                    setDismissedQuestion(question!.turn)
                    invalidateContext()
                  }}
                >
                  Ask something else
                </button>
              </div>
            )}
            {planReply ? (
              <PlanAnswerFields reply={planReply} draft={answerDraft} disabled={generating || Boolean(conversation?.disabled)} />
            ) : conversation && (
              <div className="chat-message-field">
                <label className="visually-hidden" htmlFor={fieldID('ai-chat-message')}>
                  Your message
                </label>
                <textarea
                  id={fieldID('ai-chat-message')}
                  aria-describedby={needsPrompt && emptyRequest ? fieldID('empty-hint') : undefined}
                  maxLength={4000}
                  rows={3}
                  placeholder={
                    editing
                      ? editing.reply_to ? 'Reply about this journey…' : editing.parent ? 'What should change in this draft?' : 'Describe what to add, remove or change in the journey…'
                      : replyingToSetup
                      ? 'Add the missing details…'
                      : conversation.answeringInChat
                        ? 'Answer the questions or tell me what to change…'
                        : conversation.resultID
                          ? 'Ask about this result or describe what to check next…'
                          : conversation.home
                            ? 'Describe a feature, journey, or expected outcome…'
                            : 'Ask a question or describe what to check next…'
                  }
                  value={prompt}
                  disabled={generating || conversation.disabled}
                  onChange={(event) => {
                    setNeedsPrompt(false)
                    setMessage(event.target.value)
                    setInterpretation(null)
                    if (clarify || !event.target.value.trim()) setScopeOverride(null)
                    invalidateContext()
                  }}
                />
                {!conversation.taskContext && (
                  <small>
                    {conversation.saveJourney
                      ? 'Try “save the [name] journey” or “run the [name] journey”.'
                      : 'Try “run the [name] journey” or “run all approved checks”.'}
                  </small>
                )}
              </div>
            )}
            {needsPrompt && emptyRequest && (
              <p className="empty-hint" role="status" id={fieldID('empty-hint')}>
                Describe what you’d like to test first.
              </p>
            )}
            {clarify && (
              <section className="action-preview">
                <strong>What should the full check include?</strong>
                <div className="journey-actions">
                  <button
                    type="button"
                    className="button button-outline"
                    aria-pressed={interpretation === 'new'}
                    disabled={generating}
                    onClick={() => {
                      setInterpretation('new')
                      setScopeOverride(true)
                      invalidateContext()
                    }}
                  >
                    Discover a new plan
                  </button>
                  <button
                    type="button"
                    className="button button-outline"
                    aria-pressed={interpretation === 'approved'}
                    disabled={generating || !conversation?.approvedCount}
                    onClick={() => {
                      setInterpretation('approved')
                      setScopeOverride(false)
                      invalidateContext()
                    }}
                  >
                    Use approved checks ({conversation?.approvedCount})
                  </button>
                </div>
                <p>
                  Discovery reads connected repositories for a new plan. Repeating approved checks uses the existing expectations.
                </p>
              </section>
            )}
            {projectDraft && !command && sourceError && (
              <p role="alert">{sourceError} <button className="link-button" type="button" onClick={() => setSourceRetry(v => v + 1)}>Try again</button></p>
            )}
            {inspecting && !command && !undecided && !sourceError && (
              <section className="action-preview" aria-live="polite">
                <strong>
                  {reviewOnly ? 'Prepare for review' : resolving ? 'Prepare and run' : 'Discover journeys'} · {targetOrigin}
                </strong>
                {noSources ? (
                  <p>
                    {sourceError || noProjectRepositories}{' '}
                    <button type="button" className="link-button" onClick={() => conversation?.onFindSource?.(prompt, true)}>
                      Connect a repository
                    </button>
                  </p>
                ) : sources ? (
                  <details>
                    <summary>
                      {sources.length} {sources.length === 1 ? 'repository' : 'repositories'} · Review sources
                    </summary>
                    {sources.map((s) => (
                      <p key={s.id}>
                        {s.repository} · {s.ref} · {s.has_saved_access ? 'Saved read access' : 'No saved token'}
                      </p>
                    ))}
                  </details>
                ) : (
                  <p>Checking project repositories…</p>
                )}
              </section>
            )}
            {conversation?.taskContext && command && (
              <div className="action-preview">
                <strong>
                  {command === 'explain'
                    ? 'Explain recorded results'
                    : command === 'save_journey'
                      ? 'Save to Coverage'
                      : command === 'run_journey'
                        ? 'Use a saved journey'
                        : command === 'rerun_failed'
                          ? 'Repeat failed checks'
                          : 'Run ' + conversation.approvedCount + ' approved checks'}
                </strong>
                <p>
                  {command === 'save_journey'
                    ? 'No checks will run.'
                    : command === 'explain' || command === 'rerun_failed'
                      ? (conversation.currentRun?.base_url ?? 'Selected result')
                      : targetOrigin}
                </p>
                {!clarify && (
                  <button
                    className="link-button"
                    type="button"
                    disabled={generating}
                    onClick={() => {
                      setInterpretation('draft')
                      invalidateContext()
                    }}
                  >
                    Draft a new plan instead
                  </button>
                )}
              </div>
            )}
            {!conversation && modelSettings}
            {conversation && !editing && !planReply && !emptyRequest && !undecided && !resolving && !command && (!clarify || !noSources) && (
              <details className="plan-options">
                <summary>
                  <SlidersHorizontal size={15} aria-hidden="true" />
                  {conversation.wholeMode ? 'Test data' : 'Test scope'}
                  <span>
                    {scope}
                    {usesData && !noSources && ' · ' + (fixtureId ? fixture?.name || 'Check test data' : wholeApp ? 'Automatic setup' : 'Existing data')}
                  </span>
                  <ChevronDown size={15} aria-hidden="true" />
                </summary>
                <div className="journey-controls">
                  {!clarify && !conversation.wholeMode && (
                    <>
                      <label htmlFor={fieldID('scope')}>Test scope</label>
                      <select
                        id={fieldID('scope')}
                        value={scope}
                        disabled={generating || conversation.disabled}
                        onChange={(event) => {
                          const value = event.target.value
                          setScopeOverride(value === 'Whole app')
                          setJourney(value === 'Complete journey')
                          invalidateContext()
                        }}
                      >
                        <option>Focused checks</option>
                        <option>Complete journey</option>
                        {conversation.taskContext && !conversation.preparingJourney && <option>Whole app</option>}
                      </select>
                      <p>
                        {wholeApp
                          ? 'Find journeys across all project repositories and propose one plan.'
                          : journey
                            ? 'Test all participants in order. A failed required step stops later stages.'
                            : 'Draft individual checks for the feature you describe.'}
                      </p>
                    </>
                  )}
                  {usesData && !noSources && (
                    <>
                      <label htmlFor={fieldID('fixture')}>Test data</label>
                      <select
                        id={fieldID('fixture')}
                        value={fixtureId}
                        disabled={generating || conversation.disabled}
                        onChange={(event) => {
                          setFixtureId(event.target.value)
                          invalidateContext()
                        }}
                      >
                        <option value="">{wholeApp ? 'Automatic setup' : 'Use existing app data'}</option>
                        {missingFixture && (
                          <option disabled value={fixtureId}>
                            Unavailable for this target
                          </option>
                        )}
                        {availableFixtures.map((f) => (
                          <option key={f.id} value={f.id}>
                            {f.name} · fresh data each run
                          </option>
                        ))}
                      </select>
                      {!missingFixture &&
                        (fixture ? (
                          <p>
                            {fixture.description} Data is prepared after approval. Results show whether cleanup succeeded. This
                            skips app exploration. Attach source context or existing observations.
                          </p>
                        ) : wholeApp ? (
                          <p>QA Agent can reuse approved steps and earlier checks for this app version.{availableFixtures.some(f => f.accounts?.length) && ' It can propose temporary accounts when a check needs them.'} You’ll review the plan before anything runs.</p>
                        ) : (
                          <p>Browser sessions start fresh. App records are reused unless you choose a fresh data routine.</p>
                        ))}
                      <TemporaryAccounts profile={fixture} />
                      {fixtureError && <p role="alert">{fixtureError}</p>}
                    </>
                  )}
                </div>
              </details>
            )}
            {missingFixture && !noSources && !undecided && <p role="alert">Choose available test data before drafting.</p>}
            {needsConfirmation && !emptyRequest && !waitingForSources && !settingsOnly && !command && !undecided && !noSources && configured && (
              <label className="ai-consent">
                <input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} />
                <span>
                  {reviewOnly
                    ? `Share relevant code and setup details, including previous checks, with ${recipient} to prepare a plan. No checks will run.`
                    : resolving
                      ? `Share relevant code from connected repositories, available setup details and previous checks with ${recipient}. Run this journey on ${targetOrigin} if its setup is ready.`
                      : repositorySearch
                        ? `I agree to send my testing request and repository file names and sizes to ${recipient} to find relevant files. File contents and repository credentials are excluded from this AI request.`
                        : wholeApp
                          ? `I agree to send this request, project repository file lists, relevant source contents, setup and previous checks to ${recipient} to discover journeys and draft a plan.`
                          : selectedSources
                            ? `I have reviewed the selected context and agree to send my request, relevant source, setup, previous checks and ${selectedSources} to ${recipient} to generate proposals.`
                            : `I agree to send my request, relevant source, setup and previous checks to ${recipient} to generate proposals.`}
                </span>
              </label>
            )}
            {conversation && !command && !configLoading && !configured && (
              <div className="connection-notice">
                <LockKeyhole size={16} aria-hidden="true" />
                <div>
                  <strong>AI drafting is unavailable</strong>
                  <p>
                    {configError || 'An operator can enable a model for this workspace. Existing approved checks can still run.'}
                  </p>
                  {conversation.onSettings && (
                    <button type="button" className="link-button" onClick={conversation.onSettings}>
                      View AI connections
                    </button>
                  )}
                </div>
              </div>
            )}
            {conversation &&
              !command &&
              !emptyRequest &&
              configured &&
              !configLoading &&
              !chatgptModelsLoading &&
              !openCodeBusy &&
              (!credentialReady || !chosenModelAvailable) && (
                <p className="field-help">
                  {credentialMode === 'byok' && chosenModelAvailable
                    ? 'This request needs a one-time key.'
                    : 'Choose a connection and model to draft a plan.'}{' '}
                  <button
                    type="button"
                    className="link-button"
                    onClick={() => showModelPicker(credentialMode === 'byok' && chosenModelAvailable)}
                  >
                    {credentialMode === 'byok' && chosenModelAvailable ? 'Enter one-time key' : 'Choose a model'}
                  </button>
                  {conversation.onSettings && (
                    <>
                      {' '}
                      ·{' '}
                      <button type="button" className="link-button" onClick={conversation.onSettings}>
                        Manage connections
                      </button>
                    </>
                  )}
                </p>
              )}
            {requestError && (
              <div className="error-banner" role="alert">
                <AlertCircle size={17} />
                <span>
                  {requestError}
                  {requestError === noProjectRepositories && conversation?.onFindSource && (
                    <>
                      {' '}
                      <button type="button" className="link-button" onClick={() => conversation.onFindSource!(prompt, true)}>
                        Connect a repository
                      </button>
                    </>
                  )}
                </span>
              </div>
            )}
            {conversation && confirmation && !emptyRequest && !undecided && !noSources && (
              <p className="action-confirmation">
                <ShieldCheck size={16} />
                {confirmation}
              </p>
            )}
            {projectDraft && !inspecting && conversation && !command && !emptyRequest && sources && (
              <details className="automatic-context">
                <summary>
                  {sources.length > 0 ? `Using ${sources.length} ${sources.length === 1 ? 'repository' : 'repositories'}, setup and past checks` : 'Using project setup and past checks'}
                </summary>
                <p>{recipient} receives your request, app observations, relevant setup and approved checks, and any context you add.
                  {sources.length > 0 && ' This includes file lists and relevant code from the repositories below.'} You’ll review the plan before any checks run.</p>
                {sources.map(source => <p key={source.id}>{source.repository} · {source.ref}</p>)}
                {conversation.home && conversation.onAccessSetup && (
                  <button
                    type="button"
                    className="link-button"
                    disabled={generating || conversation.disabled}
                    onClick={() => void conversation.onAccessSetup!(prompt).catch(err =>
                      setRequestError(errorMessage(err, 'Could not save the request.')),
                    )}
                  >
                    Save request & open setup
                  </button>
                )}
              </details>
            )}
            {!settingsOnly && (
              <div className="ai-actions">
                {conversation ? (
                  !command && (
                    <>
                      {sourceSettings}
                      {!conversation.taskContext && modelSettings}
                      {!editing && conversation.options && (
                        <details className="composer-options" name={toolGroup} ref={modelOptions}>
                          <summary>
                            <SlidersHorizontal size={16} aria-hidden="true" />
                            Options{conversation.customOptions && <span aria-label="Customized" className="custom-dot" />}
                          </summary>
                          {modelFields}
                          {conversation.options}
                        </details>
                      )}
                      {requestModel}
                    </>
                  )
                ) : (
                  <span>
                    <ShieldCheck size={16} />
                    {confirmation}
                  </span>
                )}
                {generating ? (
                  <button className="button button-danger" type="button" onClick={cancel}>
                    <Square size={14} />
                    Cancel request
                  </button>
                ) : emptyRequest && configured ? (
                  <button
                    className="button button-primary"
                    type="button"
                    disabled={conversation?.disabled}
                    onClick={() => {
                      setNeedsPrompt(true)
                      document.getElementById(fieldID('ai-chat-message'))?.focus()
                    }}
                  >
                    {submitLabel}
                    <ArrowRight size={17} />
                  </button>
                ) : (
                  <button
                    className="button button-primary"
                    type="submit"
                    title={conversation && !command && !needsConfirmation ? `Send this request and its context to ${recipient}` : undefined}
                    disabled={!canGenerate}
                  >
                    {submitLabel}
                    {command && command !== 'explain' && command !== 'save_journey' ? (
                      <Play size={16} />
                    ) : (
                      <ArrowRight size={17} />
                    )}
                  </button>
                )}
              </div>
            )}
          </form>
        </>
      )}
      {emptyRequest && conversation && !conversation.home && !generating && (
        <div className="suggestions" role="group" aria-label="Suggested requests">
          {suggestions.map(({ text, detail, Icon }) => (
            <button
              type="button"
              title={detail}
              disabled={generating || conversation.disabled}
              key={text}
              onClick={() => {
                setMessage(
                  text === 'Test a feature'
                    ? 'Test the '
                    : text === 'Test the whole app'
                      ? 'Test the whole app end to end'
                      : text.startsWith('Run approved')
                        ? 'Run all approved checks'
                        : text,
                )
                setScopeOverride(null)
                setInterpretation(null)
                invalidateContext()
                document.getElementById(fieldID('ai-chat-message'))?.focus()
              }}
            >
              <Icon size={17} aria-hidden="true" />
              <span>{text}</span>
            </button>
          ))}
        </div>
      )}
      {!conversation && sourceSettings}
      {!conversation && !settingsOnly && response && (
        <div className="ai-results">
          <div className="ai-results-head">
            <div>
              <div className="eyebrow">PROPOSAL REVIEW</div>
              <h3>
                {response.scenarios.length
                  ? `${response.scenarios.length} draft ${response.scenarios.length === 1 ? 'scenario' : 'scenarios'}`
                  : 'More context needed'}
              </h3>
              <p>Generated with {response.model}. Review assertions against your own requirements before saving.</p>
              {response.evidence && <PlanEvidence proposal={response} />}
              {!response.evidence && response.discovery_id && (
                <p>
                  Discovery source: <code>{response.discovery_id}</code>
                </p>
              )}
              {!response.evidence && response.repository_snapshots && response.repository_snapshots.length > 0 && (
                <p>
                  Repository sources:{' '}
                  {response.repository_snapshots
                    .map((item) => `${item.repository} (${item.role}, ${item.commit_sha.slice(0, 12)})`)
                    .join(' · ')}
                </p>
              )}
            </div>
            <span className="ai-provider-badge">
              <Sparkles size={14} />
              {(response.credential_mode ?? credentialMode) === 'chatgpt'
                ? 'Using ChatGPT plan'
                : providerName(response.provider)}
            </span>
          </div>
          <div className="ai-results-grid">
            <div className="ai-drafts">
              {response.scenarios.length ? (
                response.scenarios.map((scenario, index) => (
                  <article className="ai-draft" key={`${index}-${scenario.name}`}>
                    <div className="ai-draft-label">DRAFT {String(index + 1).padStart(2, '0')} · UNAPPROVED</div>
                    <h4>{scenario.name}</h4>
                    {scenario.description && <p>{scenario.description}</p>}
                    <div className="expected">
                      <span>PROPOSED OUTCOME</span>
                      <p>{scenario.expected_outcome}</p>
                    </div>
                    <div className="ai-draft-foot">
                      <span>{scenario.steps.length} browser steps</span>
                      <button className="link-button" onClick={() => onReview({ ...scenario, approved: false })}>
                        Review in editor <ArrowRight size={15} />
                      </button>
                    </div>
                  </article>
                ))
              ) : (
                <div className="ai-no-drafts">
                  <CircleHelp size={20} />
                  <strong>No scenarios proposed</strong>
                  <p>
                    The supplied context was not enough to form a check. Answer the questions, add more facts, and generate again.
                  </p>
                </div>
              )}
            </div>
            <aside className="ai-notes">
              <div className="ai-note-section">
                <h4>
                  <CircleHelp size={17} />
                  Questions <span>{response.questions.length}</span>
                </h4>
                {response.questions.length ? (
                  <ol>
                    {response.questions.map((item, index) => (
                      <li key={index}>{item}</li>
                    ))}
                  </ol>
                ) : (
                  <p>No open questions returned.</p>
                )}
              </div>
              <div className="ai-note-section">
                <h4>
                  <Info size={17} />
                  Assumptions <span>{response.assumptions.length}</span>
                </h4>
                {response.assumptions.length ? (
                  <ol>
                    {response.assumptions.map((item, index) => (
                      <li key={index}>{item}</li>
                    ))}
                  </ol>
                ) : (
                  <p>No assumptions returned.</p>
                )}
              </div>
            </aside>
          </div>
          <div className="ai-results-foot">
            <Check size={15} />
            Suggestions enter coverage only when you save them in the editor.
            <button
              type="button"
              onClick={() => {
                setResponse(null)
                setRequestError('')
              }}
            >
              <RefreshCw size={14} />
              Start over
            </button>
          </div>
        </div>
      )}
    </section>
  )
  // Keep a single composer and connection when the editor moves next to the questions.
  return planReply ? createPortal(panel, planReply.target) : panel
}
