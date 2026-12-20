import { useEffect, useRef, useState } from 'react'
import { ArrowRight, Check, FileCode2, GitBranch, Keyboard, PencilLine, RefreshCw, ShieldCheck } from 'lucide-react'
import { api, type ProjectSource, type Scenario } from './api'
import AiProposals from './AiProposals'
import { errorText } from './workspace'

export type SignIn = {
  path: string
  identifier: string
  password: string
  submit: string
  success_role: 'heading' | 'link' | 'button' | ''
  success_name: string
}
type Method = 'password' | 'unknown' | 'code' | 'sso' | 'multi_step'
type Match = SignIn & { source: number; method: Method }
type Findings = {
  options: Match[]
  sources: { repository: string; commit?: string; paths: string[]; note?: string }[]
}
type Props = {
  token: string
  projectId: string
  busy: boolean
  target: string
  initial?: Scenario
  onRepos: () => void
  onFinding: (busy: boolean) => void
  onVerify: (value: SignIn) => Promise<void>
}
const manual: SignIn = {
  path: '/login',
  identifier: 'Email',
  password: 'Password',
  submit: 'Sign in',
  success_role: 'heading',
  success_name: '',
}
const title = { heading: 'Heading', link: 'Link', button: 'Button' }
const unsupported = { sso: 'single sign-on', code: 'a one-time code', multi_step: 'multiple sign-in screens' }

function fromCheck(s?: Scenario): SignIn | undefined {
  if (!s) return
  const [page, email, password, button, success] = s.steps
  return {
    path: page.path ?? '',
    identifier: email.locator?.label ?? '',
    password: password.locator?.label ?? '',
    submit: button.locator?.name ?? '',
    success_role: success.locator?.role as SignIn['success_role'],
    success_name: success.locator?.name ?? '',
  }
}

function fieldError(value: SignIn) {
  if (value.path && (!/^\/(?!\/)/.test(value.path) || /[\s?#\\%:\[\]{}<>]/.test(value.path) || value.path.includes('..'))) {
    return 'Use a page path such as /login, without the site address or query parameters.'
  }
  if (value.identifier && value.identifier === value.password) return 'The account and password fields need different labels.'
  if (value.success_role === 'button' && value.success_name && value.submit === value.success_name)
    return 'Choose a different button that appears only after sign-in.'
  return ''
}

export default function SignInSetup({ token, projectId, target, initial, busy, onFinding, onVerify, onRepos }: Props) {
  const [sources, setSources] = useState<ProjectSource[] | null>(null)
  const [loadError, setLoadError] = useState('')
  const [revision, setRevision] = useState(0)
  const [findings, setFindings] = useState<Findings | null>(null)
  const [selected, setSelected] = useState<number | null>(null)
  const [draft, setDraft] = useState<SignIn | undefined>(() => fromCheck(initial))
  const [editing, setEditing] = useState(Boolean(initial))
  const [asking, setAsking] = useState(false)
  const [manually, setManually] = useState(Boolean(initial))
  const panel = useRef<HTMLElement>(null)
  const root = `/api/projects/${projectId}`
  const match = selected === null ? null : findings?.options[selected]
  const method = match?.method ?? 'unknown'
  useEffect(() => {
    if (manually || findings) return
    const abort = new AbortController()
    setLoadError('')
    setSources(null)
    void api<ProjectSource[]>(token, root + '/repository-sources', { signal: abort.signal })
      .then(setSources)
      .catch((err) => {
        if (!abort.signal.aborted) setLoadError(errorText(err))
      })
    return () => abort.abort()
  }, [root, token, revision, manually, Boolean(findings)])

  function focusReview() {
    requestAnimationFrame(() => {
      const section = panel.current
      if (!section) return
      const first = section.querySelector<HTMLElement>('input, select, h3[tabindex]') ?? section
      first.focus({ preventScroll: true })
      section.scrollIntoView({ block: 'nearest' })
    })
  }
  function chooseMatch(index: number, result: Findings) {
    const { source, method, ...values } = result.options[index]
    const incomplete = Object.values(values).some((v) => !v)
    setSelected(index)
    setDraft({ ...values, success_role: values.success_role || 'heading' })
    setAsking(incomplete)
    setEditing(false)
    focusReview()
  }
  async function find(options: RequestInit) {
    const result = await api<Findings>(token, root + '/access/sign-in', options)
    if (options.signal?.aborted) return
    setFindings(result)
    if (result.options.length === 1) chooseMatch(0, result)
    else focusReview()
  }
  function startManual() {
    setManually(true)
    setDraft(manual)
    setAsking(false)
    setEditing(true)
    setSelected(null)
    focusReview()
  }
  function restart() {
    setSelected(null)
    setDraft(undefined)
    setFindings(null)
    setManually(false)
    setAsking(false)
    setEditing(false)
    setRevision((n) => n + 1)
  }
  const paths = findings?.sources.reduce((n, s) => n + s.paths.length, 0) ?? 0
  const unavailable = findings?.sources.some((s) => s.note)
  const form = draft && (editing || asking)
  const trimmed = draft && {
    ...draft,
    path: draft.path.trim(),
    identifier: draft.identifier.trim(),
    password: draft.password.trim(),
    submit: draft.submit.trim(),
    success_name: draft.success_name.trim(),
  }
  const issue = trimmed ? fieldError(trimmed) : ''
  const canSubmit = trimmed && !issue && Object.values(trimmed).every(Boolean)
  const needed = (key: keyof SignIn) => editing || (asking && !match?.[key])
  const missing = match ? (['path', 'identifier', 'password', 'submit', 'success_name'] as const).filter((k) => !match[k]) : []
  const special = method !== 'unknown' && method !== 'password'
  function input(key: Exclude<keyof SignIn, 'success_role'>, label: string, hint: string) {
    return (
      needed(key) &&
      draft && (
        <label>
          {label}
          <input
            autoComplete="off"
            maxLength={key === 'path' ? 2048 : 300}
            placeholder={hint}
            value={draft[key]}
            onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
          />
        </label>
      )
    )
  }
  return (
    <section className="access-guide" ref={panel} tabIndex={-1} aria-label="Sign-in setup">
      {!draft && !findings && (
        <>
          <h3>Find sign-in in your code</h3>
          {loadError ? (
            <p role="alert">
              {loadError}{' '}
              <button className="link-button" onClick={restart}>
                Retry
              </button>
            </p>
          ) : sources === null ? (
            <p role="status">Looking for connected repositories…</p>
          ) : sources.length ? (
            <>
              <p>
                QA Agent can find the login page, form fields and how to tell you’re signed in. You’ll review the steps first.
              </p>
              <details className="access-sources">
                <summary>
                  <GitBranch size={15} />
                  {sources.length} connected {sources.length === 1 ? 'repository' : 'repositories'}
                </summary>
                {sources.map((s) => (
                  <div key={s.id}>
                    <span>{s.repository}</span> <code>{s.ref || 'Default branch'}</code>
                  </div>
                ))}
                <button className="link-button" disabled={busy} onClick={onRepos}>
                  Manage repositories
                </button>
              </details>
              <AiProposals
                token={token}
                projectId={projectId}
                onReview={() => {}}
                onClose={() => {}}
                signInSearch={{ sources, onBusy: onFinding, send: find }}
              />
            </>
          ) : (
            <>
              <p>
                Connect the repository with your login page so QA Agent can work out the steps. You can also enter the labels
                yourself.
              </p>
              <button className="button button-primary" onClick={onRepos}>
                <GitBranch size={16} />
                Connect a repository
              </button>
            </>
          )}
          <button className="link-button manual-entry" disabled={busy} onClick={startManual}>
            <Keyboard size={16} />
            Set up manually
          </button>
        </>
      )}
      {findings && !manually && (
        <>
          <h3 tabIndex={-1}>
            {!findings.options.length
              ? 'No sign-in screen found'
              : !match
                ? 'Which sign-in page should we use?'
                : special
                  ? 'This sign-in needs another step'
                  : asking
                    ? `${missing.length} ${missing.length === 1 ? 'detail is' : 'details are'} missing`
                    : editing
                      ? 'Edit sign-in'
                      : 'Review sign-in'}
          </h3>
          <details className="access-sources">
            <summary>
              <FileCode2 size={15} />
              {paths} {paths === 1 ? 'file' : 'files'} reviewed{unavailable ? ' · Source notes' : ''}
            </summary>
            {findings.sources.map((s, i) => (
              <div key={i}>
                <strong>{s.repository}</strong> {s.commit && <code>{s.commit.slice(0, 8)}</code>}
                {s.note && <p>{s.note}</p>}
                {s.paths.length > 0 && (
                  <ul>
                    {s.paths.map((path) => (
                      <li key={path}>{path}</li>
                    ))}
                  </ul>
                )}
              </div>
            ))}
          </details>
          {!findings.options.length && (
            <p>
              {paths
                ? 'I couldn’t identify a login form. Check that the frontend is connected or enter the sign-in labels manually.'
                : 'Check the repository connection, branch and read access, then try again.'}{' '}
              <button className="link-button" onClick={onRepos}>
                Check repositories
              </button>
            </p>
          )}
          {findings.options.length > 1 && (
            <label>
              Sign-in page
              <select disabled={busy} value={selected ?? ''} onChange={(e) => chooseMatch(Number(e.target.value), findings)}>
                <option value="" disabled>
                  Choose a sign-in page
                </option>
                {findings.options.map((opt, i) => (
                  <option key={i} value={i}>
                    {findings.sources[opt.source].repository} · {opt.path || opt.submit || 'Option ' + (i + 1)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {special && (
            <p>
              The code indicates {unsupported[method]}. This setup supports an account and password on one page. Ask an engineer
              for a password-based test login or an approved access check.
            </p>
          )}
        </>
      )}
      {draft && !special && (
        <>
          {manually && <h3 tabIndex={-1}>{form ? 'Enter sign-in details' : 'Review sign-in'}</h3>}
          {form ? (
            <>
              <p>
                {asking ? 'I found the other steps. ' : ''}Enter the labels as they appear in the app. Keep actual account details
                out of these fields.
              </p>
              <fieldset disabled={busy} className="access-fields">
                {input('path', 'Sign-in page path', '/login')}
                {input('identifier', 'Email or username field label', 'Email address')}
                {input('password', 'Password field label', 'Password')}
                {input('submit', 'Sign-in button name', 'Sign in')}
                {needed('success_name') && (
                  <>
                    <label>
                      Confirm sign-in using a
                      <select
                        value={draft.success_role}
                        onChange={(e) => setDraft({ ...draft, success_role: e.target.value as SignIn['success_role'] })}
                      >
                        <option value="heading">Heading</option>
                        <option value="link">Link</option>
                        <option value="button">Button</option>
                      </select>
                    </label>
                    {input(
                      'success_name',
                      title[draft.success_role || 'heading'] + ' visible after sign-in',
                      'e.g. Your dashboard',
                    )}
                  </>
                )}
              </fieldset>
              {issue && (
                <p role="alert" className="error-banner">
                  {issue}
                </p>
              )}
              <div className="flow-row">
                <button
                  className="button button-primary"
                  disabled={busy || !canSubmit}
                  onClick={() => {
                    setDraft(trimmed)
                    setEditing(false)
                    setAsking(false)
                    focusReview()
                  }}
                >
                  Review sign-in check <ArrowRight size={16} />
                </button>
                {asking && (
                  <button
                    className="link-button"
                    onClick={() => {
                      setAsking(false)
                      setEditing(true)
                    }}
                  >
                    Edit all details
                  </button>
                )}
              </div>
            </>
          ) : (
            <div className="sign-in-review">
              <div className="flow-row">
                <h4>What the browser will do</h4>
                <button
                  className="link-button"
                  disabled={busy}
                  onClick={() => {
                    setEditing(true)
                    focusReview()
                  }}
                >
                  <PencilLine size={14} />
                  Edit steps
                </button>
              </div>
              <ol>
                <li>
                  Open <code>{draft.path}</code> on {target}
                </li>
                <li>
                  Fill <strong>{draft.identifier}</strong> and <strong>{draft.password}</strong> with the test account
                </li>
                <li>
                  Click <strong>{draft.submit}</strong>
                </li>
                <li>
                  Look for the {draft.success_role} <strong>{draft.success_name}</strong> after sign-in
                </li>
              </ol>
              <p className="access-privacy">
                <ShieldCheck size={17} />
                The browser uses the test account on the worker. This becomes the default only if sign-in succeeds.
              </p>
              <button className="button button-primary" disabled={busy || !canSubmit} onClick={() => void onVerify(draft)}>
                <Check size={17} />
                Approve & verify sign-in
              </button>
            </div>
          )}
        </>
      )}
      {(draft || findings) && (
        <div className="access-restart">
          <button className="link-button" disabled={busy} onClick={restart}>
            <RefreshCw size={14} />
            Start over
          </button>
          {(!draft || special) && (
            <button className="link-button" disabled={busy} onClick={startManual}>
              Set up manually
            </button>
          )}
        </div>
      )}
    </section>
  )
}
