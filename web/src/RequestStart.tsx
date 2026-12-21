import { useEffect, useState } from 'react'
import { ArrowRight, GitBranch, ListChecks, LockKeyhole, Play, ScanLine, ShieldCheck, SquarePen } from 'lucide-react'
import { api, type ProjectSource, type Scenario } from './api'
import { checkCount } from './workspace'

export type RequestMode = 'new' | 'whole' | 'approved'

type AccessProps = {
  token: string
  projectId: string
  revision: number
  accessVerified: boolean
  hasSignIn: boolean
  onAccess: () => void
  onRepos: () => void
}

export function ProjectReadiness({ token, projectId, revision, accessVerified, hasSignIn, onAccess, onRepos }: AccessProps) {
  const [count, setCount] = useState<number | null>(null)
  useEffect(() => {
    const abort = new AbortController()
    void api<ProjectSource[]>(token, `/api/projects/${projectId}/repository-sources`, { signal: abort.signal })
      .then((sources) => {
        if (!abort.signal.aborted) setCount(sources.length)
      })
      .catch(() => {
        if (!abort.signal.aborted) setCount(null)
      })
    return () => abort.abort()
  }, [token, projectId, revision])

  return (
    <div className="project-readiness">
      <button type="button" onClick={onRepos}>
        <GitBranch size={17} aria-hidden="true" />
        {count === null
          ? 'Repositories'
          : count === 0
            ? 'Connect repositories'
            : count === 1
              ? '1 repository'
              : `${count} repositories`}
      </button>
      <button type="button" onClick={onAccess}>
        {accessVerified ? <ShieldCheck size={17} aria-hidden="true" /> : <LockKeyhole size={16} aria-hidden="true" />}
        {accessVerified ? (hasSignIn ? 'Sign-in verified' : 'Public access verified') : 'Set up access'}
      </button>
    </div>
  )
}

type RequestModesProps = {
  value: RequestMode
  count: number
  busy: boolean
  onChange: (next: RequestMode) => void
}

export function RequestModes({ value, count, busy, onChange }: RequestModesProps) {
  return (
    <div className="request-modes" role="group" aria-label="Ways to test">
      <button type="button" disabled={busy} aria-pressed={value === 'new'} onClick={() => onChange('new')}>
        <SquarePen size={17} aria-hidden="true" />
        New request
      </button>
      <button type="button" disabled={busy} aria-pressed={value === 'whole'} onClick={() => onChange('whole')}>
        <ScanLine size={17} aria-hidden="true" />
        Whole app
      </button>
      <button type="button" disabled={busy} aria-pressed={value === 'approved'} onClick={() => onChange('approved')}>
        <ListChecks size={18} aria-hidden="true" />
        <span>
          Approved<span className="checks-word"> checks</span>
        </span>
        {count > 0 && <span className="mode-count">{count}</span>}
      </button>
    </div>
  )
}

type ApprovedProps = {
  checks: Scenario[]
  target: string
  busy: boolean
  onRequest: () => void
  onRun: (ids: string[]) => void
}

export function ApprovedChecks({ checks, target, busy, onRequest, onRun }: ApprovedProps) {
  const [selection, setSelection] = useState<string[] | null>(null)
  const selected = checks.filter((check) => selection === null || selection.includes(check.id))
  const ids = selected.map((check) => check.id)
  if (!checks.length)
    return (
      <section className="approved-empty">
        <h2>No approved checks yet</h2>
        <p>Start with a test request. The checks you approve in a plan will appear here for future runs.</p>
        <button type="button" className="link-button" onClick={onRequest}>
          Describe a test <ArrowRight size={15} />
        </button>
      </section>
    )
  return (
    <section className="approved-checks">
      <header className="flow-row">
        <h2>{checkCount(selected.length)} selected</h2>
        <button
          type="button"
          className="link-button"
          disabled={busy}
          onClick={() => setSelection(ids.length === checks.length ? [] : null)}
        >
          {ids.length === checks.length ? 'Clear selection' : 'Select all'}
        </button>
      </header>
      <div className="approved-list">
        {checks.map((check) => (
          <label key={check.id}>
            <input
              type="checkbox"
              checked={ids.includes(check.id)}
              disabled={busy}
              onChange={(event) => setSelection(event.target.checked ? [...ids, check.id] : ids.filter((id) => id !== check.id))}
            />
            <span>
              <strong>{check.name}</strong>
              <small>{check.expected_outcome}</small>
            </span>
          </label>
        ))}
      </div>
      {ids.length > 50 && <p role="alert">Select up to 50 checks per run.</p>}
      <div className="flow-row">
        <span>
          Report findings on <bdi>{target}</bdi>
        </span>
        <button
          type="button"
          className="button button-primary"
          disabled={busy || !ids.length || ids.length > 50}
          onClick={() => onRun(ids)}
        >
          <Play size={15} />
          Run {checkCount(ids.length)}
        </button>
      </div>
    </section>
  )
}
