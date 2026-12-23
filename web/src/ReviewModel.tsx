import { useEffect, useState } from 'react'
import { api, type AiConfig, type ChatGptModel, type DiscoveryModel, type OpenCodeStatus, type ScreenReview, type ScreenReviewSettings } from './api'
import { reviewConnections, type ReviewConnection } from './screenReview'
import { errorText } from './workspace'

function preferredModel(projectId: string) {
  try {
    return (JSON.parse(localStorage.getItem('qa-ai-choice:' + projectId) || '{}') ?? {}) as {
      provider?: string; credentialMode?: string; model?: string; selectedProfileId?: string
    }
  } catch { return {} }
}

// An existing automatic review is pinned to one exact account. A general
// preference is only a starting suggestion when choosing a new connection.
type Connection = ReviewConnection | {
  provider: 'opencode-go'; mode: 'opencode'; profileID?: never; label: string; models: string[]
}
type ModelSettings = ScreenReviewSettings | (DiscoveryModel & { enabled: true })
export function useReviewModel(token: string, projectId: string, settings?: ModelSettings, recent?: ScreenReview, forJourneys = false) {
  const automatic = !!settings
  const [suggestion] = useState(() => settings?.enabled ? undefined : recent)
  const [preferred] = useState(() => settings?.enabled ? {
    provider: settings.provider, credentialMode: settings.credential_mode,
    model: settings.model, selectedProfileId: settings.chatgpt_profile_id,
  } : preferredModel(projectId))
  const [connections, setConnections] = useState<Connection[]>([])
  const [connection, setConnection] = useState<Connection>()
  const [models, setModels] = useState<ChatGptModel[]>([])
  const [model, setModel] = useState('')
  const [loading, setLoading] = useState(true)
  const [configError, setConfigError] = useState('')
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    const abort = new AbortController()
    setLoading(true)
    setConfigError('')
    void api<AiConfig>(token, '/api/ai/config', { signal: abort.signal }).then(async config => {
      if (abort.signal.aborted) return
      const choices: Connection[] = reviewConnections(config, automatic)
      if (forJourneys && config.opencode_enabled) {
        const go = await api<OpenCodeStatus>(token, '/api/ai/opencode', { signal: abort.signal }).catch(() => null)
        if (abort.signal.aborted) return
        if (go?.connected && go.models.length) {
          choices.push({ provider: 'opencode-go', mode: 'opencode', label: 'OpenCode Go', models: go.models.map(item => item.id) })
        }
      }
      setConnections(choices)
      const saved = choices.find(c => c.provider === preferred.provider && c.mode === preferred.credentialMode &&
        (!c.profileID || !preferred.selectedProfileId || preferred.selectedProfileId === c.profileID))
      setConnection(saved ?? (settings?.enabled ? undefined : choices[0]))
      if (choices.length === 0 || (settings?.enabled && !saved)) {
        setConfigError(!choices.length && forJourneys ? 'Connect a ChatGPT account, OpenCode Go or a workspace model in AI connections.' : !choices.length ? automatic
          ? 'Connect a ChatGPT account or a workspace model in AI connections. One-time keys can only be used for manual reviews.'
          : 'Connect an image-capable model in Settings to review these screens.'
          : 'The saved connection is unavailable. Reconnect it or choose a new one.')
        setLoading(false)
      }
    }).catch(err => {
      if (!abort.signal.aborted) { setConfigError(errorText(err)); setLoading(false) }
    })
    return () => abort.abort()
  }, [preferred, token, automatic, settings?.enabled, revision, forJourneys])

  useEffect(() => {
    if (!connection) return
    const abort = new AbortController()
    setConfigError('')
    setLoading(true)
    async function loadModels(choice: Connection) {
      try {
        const available = choice.profileID
          ? await api<ChatGptModel[]>(token, '/api/ai/chatgpt/models?profile_id=' + encodeURIComponent(choice.profileID), { signal: abort.signal })
          : choice.models.map(slug => ({ slug, display_name: slug }))
        if (abort.signal.aborted) return
        setModels(available)
        const lastUsed = suggestion?.provider === choice.provider ? available.find(m => m.slug === suggestion.model) : undefined
        const match = lastUsed ?? available.find(m => m.slug === preferred.model)
        setModel(match?.slug ?? (settings?.enabled ? '' : available[0]?.slug ?? ''))
        if (!available.length) setConfigError('No models available. Choose another connection or check Settings.')
      } catch (err) {
        if (!abort.signal.aborted) setConfigError(errorText(err))
      } finally {
        if (!abort.signal.aborted) setLoading(false)
      }
    }
    void loadModels(connection)
    return () => abort.abort()
  }, [connection, token, preferred, settings?.enabled, suggestion])

  function choose(next?: Connection) {
    setModels([])
    setModel('')
    setConnection(next)
  }

  return {
    connections, connection, models, model, setModel, loading, configError, choose, forJourneys,
    reload() { choose(); setConnections([]); setRevision(value => value + 1) },
  }
}

export function ReviewModelFields({ choice, disabled, onChange }: {
  choice: ReturnType<typeof useReviewModel>; disabled: boolean; onChange?: () => void
}) {
  const { connections, connection, models, model, setModel, choose, loading, configError, reload } = choice
  return <>
    {connections.length > 0 && <label>Connection
      <select value={connection ? connections.indexOf(connection) : ''} disabled={disabled} onChange={event => {
        onChange?.()
        choose(connections[Number(event.target.value)])
      }}>
        {!connection && <option value="" disabled>Choose a connection</option>}
        {connections.map((c, i) => <option key={c.label} value={i}>{c.label}</option>)}
      </select>
    </label>}
    {connection && <label>{choice.forJourneys ? 'Discovery model' : 'Review model'}
      <select value={model} disabled={disabled || loading || !models.length} onChange={event => setModel(event.target.value)}>
        {!model && <option value="" disabled>{loading ? 'Loading models…' : models.length ? 'Choose a model' : 'No models available'}</option>}
        {models.map(m => <option key={m.slug} value={m.slug}>{m.display_name || m.slug}</option>)}
      </select>
    </label>}
    {loading && !connection && <p role="status">Checking connections…</p>}
    {configError && <p className="review-model-error" role="alert">{configError}{' '}
      <button type="button" className="link-button" disabled={disabled} onClick={() => { onChange?.(); reload() }}>Check again</button>
    </p>}
  </>
}
