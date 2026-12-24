import { ChevronDown, Layers3, ArrowUpRight, Database, Info } from 'lucide-react'
import type { AiProposalResponse } from './api'

export default function PlanEvidence({ proposal, onAccess, onRepos }: {
  proposal: AiProposalResponse
  onAccess?: () => void
  onRepos?: () => void
}) {
  const evidence = proposal.evidence
  if (!evidence) return null
  const sources = evidence.sources ?? []
  const checks = evidence.checks ?? []
  const snapshots = proposal.repository_snapshots ?? []
  const files = sources.reduce((sum, source) => sum + source.paths.length, 0)
  const pages = evidence.browser_pages ?? 0
  const repositories = sources.filter(source => source.paths.length).length
  const incomplete = sources.some(source => source.limited || (!source.commit && source.note))
  const warnings = [
    evidence.browser_unavailable && 'The browser couldn’t open the app.',
    incomplete && (repositories ? 'Only part of the relevant code was available.' : 'The connected repositories couldn’t be read.'),
  ].filter(Boolean).join(' ')
  const reviewed = [
    repositories && `${repositories} ${repositories === 1 ? 'repository' : 'repositories'}`,
    files && `${files} source ${files === 1 ? 'file' : 'files'}`,
    snapshots.length && `${snapshots.length} saved ${snapshots.length === 1 ? 'snapshot' : 'snapshots'}`,
    pages && `${pages} app ${pages === 1 ? 'page' : 'pages'}`,
    evidence.verified_sign_in && 'Verified sign-in',
    checks.length && `${checks.length} previous ${checks.length === 1 ? 'check' : 'checks'}`,
  ].filter(Boolean)
  return (
    <div className="plan-evidence">
      <details>
        <summary>
          <Layers3 size={15} aria-hidden="true" />
          <span>{reviewed.length ? reviewed.join(' · ') : 'Review project context'}</span>
          <ChevronDown size={15} aria-hidden="true" />
        </summary>
        <div className="evidence-details">
          <strong>Context used for this {proposal.edit ? 'edit' : 'plan'}</strong>
          {!sources.length && !snapshots.length && !proposal.whole_app && !proposal.resolution && <p>No repositories connected.</p>}
          {sources.map(source => (
            <details key={source.provider + '/' + source.repository}>
              <summary>{source.repository} · {source.role} · {source.paths.length} {source.paths.length === 1 ? 'file' : 'files'}</summary>
              <p>{source.ref} {source.commit && <code>{source.commit.slice(0, 12)}</code>}</p>
              {source.note && <p>{source.note}</p>}
              {source.paths.length > 0 && <ul>{source.paths.map(path => <li key={path}><code>{path}</code></li>)}</ul>}
            </details>
          ))}
          {snapshots.map(source => <p key={source.id}>{source.repository} · {source.role} · {source.commit_sha.slice(0,12)}</p>)}
          {evidence.test_account !== undefined && <p>{evidence.test_account ? 'Test account details are configured.' : 'No default test account is configured.'}</p>}
          {evidence.profiles?.length ? <p>Available test data · {evidence.profiles.join(', ')}</p> : null}
          {checks.length > 0 ? (
            <>
              <p>Approved checks and their last recorded results on this app</p>
              <ul>{checks.map((check, i) => <li key={i}>{check.name} · <strong>{check.status || 'No recent result'}</strong></li>)}</ul>
            </>
          ) : <p>{proposal.edit ? 'No recent results found for this journey.' : 'No matching approved checks found.'}</p>}
        </div>
      </details>
      {warnings && (
        <p className="evidence-notice evidence-warning">
          <Info size={16} aria-hidden="true" />
          <span>{warnings} This draft uses the other available evidence.</span>
        </p>
      )}
      {!proposal.whole_app?.scan_origin && evidence.proposed_data?.length ? (
        <p className="evidence-notice">
          <Database size={16} aria-hidden="true" />
          <span>Checks using <strong>{evidence.proposed_data.join(', ')}</strong> include temporary data setup and cleanup.</span>
        </p>
      ) : null}
      {proposal.setup_actions?.map(action => (
        <div className="plan-setup-action" key={action}>
          {action === 'sign_in' ? (
            <>
              <span>To check signed-in pages, QA Agent needs access to a test account.</span>
              {onAccess && <button type="button" className="link-button" onClick={onAccess}>Set up sign-in <ArrowUpRight size={15} /></button>}
            </>
          ) : action === 'source' ? (
            <>
              <span>QA Agent needs more information about the app to finish this check.</span>
              {onRepos && <button type="button" className="link-button" onClick={onRepos}>Review repositories <ArrowUpRight size={15} /></button>}
            </>
          ) : (
            <span>{evidence.profiles?.length ? 'Choose a complete journey and select the test data to use in Test scope.' : 'This check needs test data. Ask a teammate to prepare it in the test app.'}</span>
          )}
        </div>
      ))}
    </div>
  )
}
