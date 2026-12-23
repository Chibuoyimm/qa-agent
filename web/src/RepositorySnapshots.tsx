import { useEffect, useRef, useState, type FormEvent } from 'react'
import { AlertCircle, Check, Code2, GitBranch, GitCommitHorizontal, LockKeyhole, Plus, Search, X } from 'lucide-react'
import { api, formatDate, type ProjectSource, type RepositoryProvider, type RepositoryRole, type RepositorySnapshot } from './api'

import { SnapshotBrowser } from './SnapshotBrowser'
import AiProposals from './AiProposals'
import { DiscoverySettings, useJourneyDiscovery } from './DiscoverySettings'

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'The request failed.'
}

function ConnectedRepository({
  source,
  token,
  projectId,
  refresh,
  findFiles,
}: {
  source: ProjectSource
  token: string
  projectId: string
  refresh: () => void
  findFiles?: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState(source.ref)
  const [pending, setPending] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const root = `/api/projects/${projectId}/repository-sources/${source.id}`
  async function removeAccess(forgetOnly: boolean) {
    setPending(true)
    setError('')
    setNotice('')
    try {
      await api(token, root + (forgetOnly ? '/credential' : ''), { method: 'DELETE' })
      setNotice(forgetOnly ? 'Saved access removed.' : 'Repository disconnected.')
      refresh()
    } catch (err) {
      setError(message(err))
    } finally {
      setPending(false)
    }
  }
  const pinned = /^[0-9a-f]{40}$/i.test(source.ref)
  const last = source.survey_commit
  async function verify(next: string) {
    setPending(true)
    setNotice('')
    setError('')
    try {
      const result = await api<{ commit: string }>(token, root + '/revision', {
        method: 'POST',
        body: JSON.stringify({ previous_ref: source.ref, ref: next }),
      })
      const previous = source.checked_commit
      setNotice(
        next !== source.ref
          ? 'Revision updated.'
          : previous === result.commit
            ? 'No changes since the last check.'
            : 'Revision verified · ' + result.commit.slice(0, 12),
      )
      setEditing(false)
      refresh()
    } catch (e) {
      setError(message(e))
    } finally {
      setPending(false)
    }
  }
  return (
    <li className="source-revision flow-card">
      <header>
        <h3>{source.repository}</h3>
        <span className="pill">{source.role === 'frontend' ? 'Frontend' : 'Backend'}</span>
        <span>
          {source.provider === 'azure' ? 'Azure Repos' : 'GitHub'} · {source.has_saved_access ? 'Saved access' : 'No saved token'}
        </span>
      </header>
      <div className="source-facts">
        <div>
          <strong>{pinned ? 'Pinned commit' : source.ref.startsWith('refs/tags/') ? 'Tag' : 'Following'}</strong>
          <span>
            {pinned ? <GitCommitHorizontal size={15} /> : <GitBranch size={15} />}
            <code title={source.ref}>{pinned ? source.ref.slice(0, 12) : source.ref}</code>
          </span>
        </div>
        <div>
          <strong>Last checked</strong>
          {source.checked_commit ? (
            <code title={source.checked_commit}>{source.checked_commit.slice(0, 12)}</code>
          ) : (
            <span>Not checked yet</span>
          )}
          {source.checked_at && <time dateTime={source.checked_at}>{formatDate(source.checked_at)}</time>}
        </div>
        <div>
          <strong>Last scan</strong>
          {source.surveyed_at ? (
            <>
              <span>
                {source.survey_status === 'saved'
                  ? 'Saved files'
                  : source.survey_status === 'live'
                    ? 'Live read'
                    : source.survey_status === 'unavailable'
                      ? 'Unavailable'
                      : 'No files'}
                {last && <code title={last}>{last.slice(0, 12)}</code>}
              </span>
              <time dateTime={source.surveyed_at}>{formatDate(source.surveyed_at)}</time>
            </>
          ) : (
            <span>Not scanned yet</span>
          )}
        </div>
      </div>
      {source.checked_at &&
        source.surveyed_at &&
        Date.parse(source.checked_at) > Date.parse(source.surveyed_at) &&
        last &&
        last !== source.checked_commit && (
          <p className="scope-caption">This revision is different from the one last scanned.</p>
        )}
      {editing ? (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void verify(value.trim())
          }}
        >
          <label>
            Branch, tag or full commit
            <input autoFocus required disabled={pending} value={value} onChange={(e) => setValue(e.target.value)} />
          </label>
          <div className="journey-actions">
            <button disabled={pending || !value.trim()} className="button button-outline">
              Verify &amp; save
            </button>
            <button type="button" disabled={pending} className="link-button" onClick={() => setEditing(false)}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <div className="journey-actions source-actions">
          <button type="button" disabled={pending} className="button button-outline" onClick={() => void verify(source.ref)}>
            Check for changes
          </button>
          <button
            type="button"
            disabled={pending}
            className="link-button"
            onClick={() => {
              setValue(source.ref)
              setEditing(true)
            }}
          >
            Change revision
          </button>
          {findFiles && (
            <button type="button" disabled={pending} className="link-button" onClick={findFiles}>
              <Search size={14} />
              Find files
            </button>
          )}
          <details>
            <summary>More actions</summary>
            <div className="journey-actions">
              {!pinned && source.checked_commit && (
                <button
                  type="button"
                  disabled={pending}
                  className="link-button"
                  onClick={() => {
                    setValue(source.checked_commit!)
                    setEditing(true)
                  }}
                >
                  Pin commit
                </button>
              )}
              {source.has_saved_access && (
                <button
                  type="button"
                  disabled={pending}
                  className="link-button remove-source"
                  aria-label={`Forget saved access for ${source.repository}`}
                  onClick={() => void removeAccess(true)}
                >
                  Forget saved access
                </button>
              )}
              <button
                type="button"
                disabled={pending}
                className="link-button remove-source"
                onClick={() => void removeAccess(false)}
                aria-label={`Disconnect ${source.repository}`}
              >
                Disconnect
              </button>
            </div>
          </details>
        </div>
      )}
      {(pending || notice) && <p role="status">{pending ? 'Updating repository…' : notice}</p>}
      {error && (
        <p role="alert" className="error-banner">
          {error}
        </p>
      )}
    </li>
  )
}

export default function RepositorySnapshots({
  token,
  projectId,
  focusSnapshotId = '',
  requestPrompt,
  connect,
  onReturn,
}: {
  token: string
  projectId: string
  focusSnapshotId?: string
  requestPrompt?: string
  connect?: boolean
  onReturn?: (id: string) => void
}) {
  const [provider, setProvider] = useState<RepositoryProvider>('github')
  const [repository, setRepository] = useState('')
  const [ref, setRef] = useState('main')
  const [role, setRole] = useState<RepositoryRole>('frontend')
  const [mode, setMode] = useState<'connect' | 'agent' | 'manual'>(onReturn && !connect ? 'agent' : 'connect')
  const [sources, setSources] = useState<ProjectSource[] | null>(null)
  const [formOpen, setFormOpen] = useState(Boolean(onReturn))
  const showForm = formOpen || (sources?.length === 0 && !focusSnapshotId)
  const heading = useRef<HTMLHeadingElement>(null)
  const formTitle = useRef<HTMLHeadingElement>(null)
  const [remember, setRemember] = useState(false)
  const [listError, setListError] = useState('')
  const [foundId, setFoundId] = useState('')
  const [paths, setPaths] = useState('')
  const [repositoryToken, setRepositoryToken] = useState('')
  const [syncing, setSyncing] = useState(false)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState('')
  const [refreshKey, setRefreshKey] = useState(0)
  const discovery = useJourneyDiscovery(token, projectId, refreshKey, true)
  const completedScan = discovery.scan?.completed_at
  const controller = useRef<AbortController | null>(null)
  const generation = useRef(0)

  useEffect(
    () => () => {
      generation.current += 1
      controller.current?.abort()
      setRepositoryToken('')
    },
    [token, projectId],
  )

  useEffect(() => {
    const abort = new AbortController()
    void api<ProjectSource[]>(token, `/api/projects/${projectId}/repository-sources`, { signal: abort.signal })
      .then((value) => {
        if (!abort.signal.aborted) {
          setSources(value)
          setListError('')
        }
      })
      .catch((err) => {
        if (!abort.signal.aborted) setListError(message(err))
      })
    return () => abort.abort()
  }, [token, projectId, refreshKey, completedScan])

  function openForm(source?: ProjectSource) {
    setProvider(source?.provider ?? 'github')
    setMode(source ? 'agent' : 'connect')
    setRole(source?.role ?? 'frontend')
    setRepository(source?.repository ?? '')
    setRef(source?.ref ?? 'main')
    setRepositoryToken('')
    setRemember(false)
    setPaths('')
    setError('')
    setSuccess('')
    setFoundId('')
    setFormOpen(true)
    requestAnimationFrame(() => {
      formTitle.current?.focus({ preventScroll: true })
      formTitle.current?.scrollIntoView({ block: 'start' })
    })
  }

  function closeForm() {
    setFormOpen(false)
    setMode('connect')
    setRepository('')
    setRef('main')
    setPaths('')
    setRepositoryToken('')
    setRemember(false)
    setError('')
    setSuccess('')
    setFoundId('')
    heading.current?.focus()
  }

  async function search(options: RequestInit) {
    const transientToken = repositoryToken.trim()
    setRepositoryToken('')
    setRemember(false)
    setError('')
    setSuccess('')
    setFoundId('')
    const result = await api<{ snapshot: RepositorySnapshot | null; reason: string; candidates: number; excluded: number }>(
      token,
      `/api/projects/${encodeURIComponent(projectId)}/repositories/search`,
      {
        ...options,
        headers: {
          ...options.headers,
          ...(transientToken ? { [provider === 'azure' ? 'X-QA-Azure-PAT' : 'X-QA-GitHub-Token']: transientToken } : {}),
        },
        body: JSON.stringify({
          repository: { provider, repository: repository.trim(), ref: ref.trim(), role },
          ai: JSON.parse(String(options.body)),
        }),
      },
    )
    if (options.signal?.aborted) return
    setSuccess(
      `${result.reason} Searched ${result.candidates} eligible files and excluded ${result.excluded} entries. ${result.snapshot ? 'Review the imported files below.' : 'No files imported.'}`,
    )
    if (result.snapshot) {
      setFoundId(result.snapshot.id)
      setRefreshKey((value) => value + 1)
    }
  }

  async function sync(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError('')
    setSuccess('')
    setFoundId('')
    const transientToken = repositoryToken.trim()
    setRepositoryToken('')
    const exactPaths = paths.split(/\r?\n/).map((path) => path.trim())
    if (provider === 'github' && !/^[^/\s]+\/[^/\s]+$/.test(repository.trim())) {
      setError('Enter a GitHub owner/name repository.')
      return
    }
    if (provider === 'azure' && !/^https:\/\/dev\.azure\.com\/[^/]+\/[^/]+\/_git\/[^/?#]+$/.test(repository.trim())) {
      setError('Enter an Azure URL: https://dev.azure.com/organization/project/_git/repository.')
      return
    }
    if (!ref.trim()) {
      setError('Enter a branch, tag, or commit ref.')
      return
    }
    if (
      mode === 'manual' &&
      (exactPaths.length < 1 ||
        exactPaths.length > 20 ||
        exactPaths.some(
          (path) =>
            !path || path.startsWith('/') || path.includes('\\') || path.split('/').some((part) => part === '.' || part === '..'),
        ))
    ) {
      setError('Enter 1–20 exact repository-relative file paths, one per line.')
      return
    }
    if (mode === 'manual' && new Set(exactPaths).size !== exactPaths.length) {
      setError('Remove duplicate file paths.')
      return
    }
    const abort = new AbortController()
    controller.current = abort
    const current = ++generation.current
    setSyncing(true)
    try {
      if (mode === 'connect') {
        const input = {
          provider,
          repository: repository.trim(),
          ref: ref.trim(),
          role,
          remember_credentials: Boolean(transientToken && remember),
        }
        const saved = await api<ProjectSource>(token, `/api/projects/${projectId}/repository-sources`, {
          method: 'POST',
          signal: abort.signal,
          headers: transientToken
            ? { [provider === 'azure' ? 'X-QA-Azure-PAT' : 'X-QA-GitHub-Token']: transientToken }
            : undefined,
          body: JSON.stringify(input),
        })
        if (!abort.signal.aborted && current === generation.current) {
          setRepository('')
          setRemember(false)
          setSources((items) => [saved, ...(items ?? []).filter((item) => item.id !== saved.id)])
          setSuccess(`Connected ${input.repository}. Whole-app requests will include this repository.`)
          setFormOpen(false)
          setRefreshKey((key) => key + 1)
          heading.current?.focus()
        }
        return
      }
      const result = await api<RepositorySnapshot>(token, `/api/projects/${encodeURIComponent(projectId)}/repositories/sync`, {
        method: 'POST',
        signal: abort.signal,
        headers: transientToken ? { [provider === 'azure' ? 'X-QA-Azure-PAT' : 'X-QA-GitHub-Token']: transientToken } : undefined,
        body: JSON.stringify({ provider, repository: repository.trim(), ref: ref.trim(), role, paths: exactPaths }),
      })
      if (current === generation.current && !abort.signal.aborted) {
        setFoundId(result.id)
        setSuccess(`Saved ${result.repository} at ${result.commit_sha.slice(0, 12)}. Review the imported files below.`)
        setRefreshKey((value) => value + 1)
      }
    } catch (err) {
      if (current === generation.current && !abort.signal.aborted) setError(message(err))
    } finally {
      if (current === generation.current) {
        setSyncing(false)
        controller.current = null
      }
    }
  }

  function cancel() {
    generation.current += 1
    controller.current?.abort()
    controller.current = null
    setRepositoryToken('')
    setSyncing(false)
    setError(mode === 'connect' ? 'Connection cancelled.' : 'Import cancelled.')
  }

  const focused = foundId || focusSnapshotId
  const snapshots = <SnapshotBrowser token={token} projectId={projectId} refreshKey={refreshKey} focusSnapshotId={focused} />
  const back = onReturn && (
    <button className="button button-primary" disabled={syncing} onClick={() => onReturn(foundId)}>
      {foundId ? 'Review files in test request' : 'Return to test request'}
    </button>
  )
  return (
    <>
      <div className="page-heading source-heading">
        <div>
          <h2 ref={heading} tabIndex={-1}>
            Project repositories{sources?.length ? ` (${sources.length})` : ''}
          </h2>
          <p>
            {sources?.length
              ? 'Check for new revisions or change branches here. Pinned commits stay fixed.'
              : 'Connect the frontend and backend repositories that make up this application.'}
          </p>
        </div>
        <div className="flow-row">
          {!showForm && (sources || listError) && (
            <button className="button button-outline" onClick={() => openForm()}>
              <Plus size={16} />
              Add repository
            </button>
          )}
          {!foundId && back}
        </div>
      </div>
      {listError && (
        <div className="error-banner" role="alert">
          {listError}
          <button className="link-button" onClick={() => setRefreshKey((key) => key + 1)}>
            Retry
          </button>
        </div>
      )}
      {!sources && !listError && <p role="status">Loading repositories…</p>}
      <DiscoverySettings token={token} project={projectId} state={discovery} compact />
      {success && mode === 'connect' && (
        <div className="repository-success" role="status">
          <Check size={16} />
          {success}
        </div>
      )}
      {showForm && (
        <div className="panel repository-sync">
          <div className="flow-row">
            <h2 ref={formTitle} tabIndex={-1}>
              {mode === 'connect' ? 'Connect a repository' : 'Find files for your checks'}
            </h2>
            {Boolean(sources?.length || focusSnapshotId) && (
              <button
                type="button"
                disabled={syncing}
                className="icon-button"
                aria-label="Close repository form"
                onClick={closeForm}
              >
                <X size={18} />
              </button>
            )}
          </div>
          <label className="field-label" htmlFor="repository-mode">
            File selection
          </label>
          <select
            id="repository-mode"
            value={mode}
            disabled={syncing}
            onChange={(event) => {
              setFormOpen(true)
              setMode(event.target.value as 'connect' | 'agent' | 'manual')
              setRepositoryToken('')
              setRemember(false)
              setError('')
              setSuccess('')
              setFoundId('')
            }}
          >
            <option value="connect">Include repository in whole-app tests</option>
            <option value="agent">Let the agent find files</option>
            <option value="manual">Choose exact files manually</option>
          </select>
          {discovery.scan?.settings && mode !== 'connect' && <p className="field-help">
            Automatic discovery is on. A new import can also trigger a scan of related files beyond this selection.
          </p>}
          <form
            onSubmit={(event) => {
              if (mode !== 'agent') void sync(event)
              else event.preventDefault()
            }}
          >
            <label className="field-label" htmlFor="repository-provider">
              Repository provider
            </label>
            <select
              id="repository-provider"
              value={provider}
              disabled={syncing}
              onChange={(event) => {
                setProvider(event.target.value as RepositoryProvider)
                setRepositoryToken('')
                setRemember(false)
                setRepository('')
                setError('')
                setSuccess('')
              }}
            >
              <option value="github">GitHub</option>
              <option value="azure">Azure Repos</option>
            </select>
            <label className="field-label" htmlFor="repository-name">
              {provider === 'azure' ? 'Azure repository URL' : 'GitHub repository'} <span>*</span>
            </label>
            <input
              id="repository-name"
              disabled={syncing}
              value={repository}
              placeholder={provider === 'azure' ? 'https://dev.azure.com/org/project/_git/repo' : 'owner/name'}
              autoComplete="off"
              onChange={(event) => {
                setRepository(event.target.value)
                setRemember(false)
              }}
            />
            <div className="repository-form-row">
              <div>
                <label className="field-label" htmlFor="repository-ref">
                  Ref <span>*</span>
                </label>
                <input
                  id="repository-ref"
                  disabled={syncing}
                  value={ref}
                  placeholder="main"
                  onChange={(event) => setRef(event.target.value)}
                />
              </div>
              <div>
                <label className="field-label" htmlFor="repository-role">
                  Role <span>*</span>
                </label>
                <select
                  id="repository-role"
                  disabled={syncing}
                  value={role}
                  onChange={(event) => setRole(event.target.value as RepositoryRole)}
                >
                  <option value="frontend">Frontend</option>
                  <option value="backend">Backend</option>
                </select>
              </div>
            </div>
            {provider === 'azure' && (
              <p className="field-help">
                Azure DevOps Services only. Use a branch name, refs/tags/name for a tag, or a full commit SHA. Project and
                repository names may contain spaces.
              </p>
            )}
            {mode === 'manual' && (
              <>
                <label className="field-label" htmlFor="repository-paths">
                  Exact file paths <span>*</span>
                </label>
                <textarea
                  id="repository-paths"
                  rows={7}
                  value={paths}
                  placeholder={'src/App.tsx\nsrc/api.ts'}
                  onChange={(event) => setPaths(event.target.value)}
                />
                <p className="field-help">
                  One repository-relative text file per line, up to 20. Total content limit: 40,000 bytes.
                </p>
              </>
            )}
            <label className="field-label" htmlFor="repository-token">
              {provider === 'azure' ? 'Azure personal access token' : 'GitHub token'} <span className="optional">optional</span>
            </label>
            <div className="repository-token-field">
              <LockKeyhole size={16} />
              <input
                id="repository-token"
                disabled={syncing}
                type="password"
                autoComplete="off"
                value={repositoryToken}
                placeholder={
                  provider === 'azure' ? 'Needed when Azure denies anonymous access' : 'Only needed for a private repository'
                }
                onChange={(event) => setRepositoryToken(event.target.value)}
              />
            </div>
            <p className="field-help">
              {provider === 'azure' ? 'Use a token with Code (Read) permission. ' : ''}
              {mode === 'connect'
                ? 'Public repositories can connect without a token.'
                : 'Used for this import only. Cleared on submit, cancel, project change, or disconnect.'}
            </p>
            {mode === 'connect' && repositoryToken.trim() && (
              <label className="inline-check">
                <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
                Save read access for future scans of this repository
              </label>
            )}
            {mode === 'connect' && discovery.scan?.settings && repositoryToken.trim() && !remember && (
              <p className="field-help">For a private repository, save read access so discovery can check the code after you leave.</p>
            )}
            {error && (
              <div className="error-banner" role="alert">
                <AlertCircle size={16} />
                <span>{error}</span>
              </div>
            )}
            {success && mode !== 'connect' && (
              <div className="repository-success" role="status">
                <Check size={16} />
                {success}
              </div>
            )}
            {mode !== 'agent' && (
              <div className="repository-sync-actions">
                {syncing ? (
                  <button className="button button-danger" type="button" onClick={cancel}>
                    {mode === 'connect' ? 'Cancel connection' : 'Cancel import'}
                  </button>
                ) : (
                  <button
                    className="button button-primary"
                    type="submit"
                    disabled={mode === 'connect' && Boolean(repositoryToken.trim()) && !remember}
                  >
                    <Code2 size={16} />
                    {mode === 'connect' ? 'Connect repository' : 'Sync snapshot'}
                  </button>
                )}
              </div>
            )}
          </form>
          {mode === 'agent' && (
            <AiProposals
              key={`${projectId}:${provider}`}
              token={token}
              projectId={projectId}
              onClose={() => {
                setMode('manual')
                setRepositoryToken('')
              }}
              onReview={() => {}}
              repositorySearch={{
                prompt: requestPrompt,
                identity: `${repository}:${ref}:${role}`,
                ready: Boolean(repository.trim() && ref.trim()),
                send: search,
                onBusy: setSyncing,
              }}
            />
          )}
        </div>
      )}
      {foundId && back}
      {focused && snapshots}
      {Boolean(sources?.length) && (
        <section aria-label="Connected repositories" className="connected-sources">
          <ul>
            {sources?.map((source) => (
              <ConnectedRepository
                key={source.id}
                source={source}
                token={token}
                projectId={projectId}
                refresh={() => {
                  if (mode === 'connect') setSuccess('')
                  setRefreshKey((key) => key + 1)
                }}
                findFiles={showForm ? undefined : () => openForm(source)}
              />
            ))}
          </ul>
          <p>
            {discovery.scan?.settings
              ? 'A new revision starts discovery automatically. Existing plans and saved checks stay unchanged.'
              : 'Checking for changes verifies the revision. Turn on discovery or draft a whole-app plan to read the code.'}
          </p>
        </section>
      )}
      {!focused && snapshots}
    </>
  )
}
