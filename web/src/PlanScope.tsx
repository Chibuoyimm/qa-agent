import { ArrowUpRight, CircleAlert } from 'lucide-react'
import type { PlanScope, Run } from './api'
import { scopeLabel } from './workspace'

export function PlanGaps({ scope, project, coverage = false }: { scope: PlanScope; project: string; coverage?: boolean }) {
  const setup = scope.needs_setup ?? []
  const omitted = scope.omitted ?? []
  const pending = scope.awaiting_review ?? []
  if (!setup.length && !pending.length && !omitted.length && !scope.unknown_selection) return null
  return (
    <section className="scope-warning" aria-label={coverage ? 'From this plan' : 'Outside this run'}>
      <CircleAlert size={18} aria-hidden="true" />
      <div>
        <h3>{coverage ? scope.title : 'Outside this run'}</h3>
        {pending.length > 0 && (
          <p>
            <strong>{pending.length} awaiting review</strong> · {pending.slice(0, 2).join(' · ')}
          </p>
        )}
        {setup.length > 0 && (
          <p>
            <strong>
              {setup.length} {setup.length === 1 ? 'journey needed' : 'journeys needed'} setup
            </strong>{' '}
            · {setup.slice(0, 2).join(' · ')}
          </p>
        )}
        {omitted.length > 0 && (
          <p>
            <strong>
              {omitted.length} {omitted.length === 1 ? 'check' : 'checks'} left out
            </strong>{' '}
            · {omitted.slice(0, 2).join(' · ')}
          </p>
        )}
        {scope.unknown_selection && <p>The original selection was not recorded for this approval.</p>}
        {(pending.length > 2 || setup.length > 2 || omitted.length > 2) && (
          <details>
            <summary>Show remaining items</summary>
            <ul>
              {pending.slice(2).map((name, i) => (
                <li key={'ready' + i}>Awaiting review · {name}</li>
              ))}
              {setup.slice(2).map((name, i) => (
                <li key={i}>Needs setup · {name}</li>
              ))}
              {omitted.slice(2).map((name, i) => (
                <li key={'omitted' + i}>Left out · {name}</li>
              ))}
            </ul>
          </details>
        )}
        <a className="link-button" href={`#/test?project=${project}&task=${scope.task_id}&plan=${scope.turn_id}`}>
          Review original plan <ArrowUpRight size={14} />
        </a>
      </div>
    </section>
  )
}

export default function RunScope({ run, compact = false }: { run: Run; compact?: boolean }) {
  const scopes = run.plan_scopes ?? []
  if (!scopes.length)
    return run.task_id && !compact && !run.scenarios.some(c => c.journey_version) ? (
      <p className="muted">Original plan scope unavailable. Only the checks listed here are recorded for this run.</p>
    ) : null
  if (compact) {
    const caption = scopeLabel(run)
    return caption ? <p className="scope-caption">{caption}</p> : null
  }
  const plans = (
    <>
      {scopes.map((scope) => (
        <div key={scope.turn_id} className="scope-record">
          <PlanGaps scope={scope} project={run.project_id} coverage={run.historical_plan_scopes}/>
          <details>
            <summary>Plan and sources · {scope.title}</summary>
            <p>Browser target · {run.base_url}</p>
            {scope.sources?.map((source, index) => (
              <p key={index}>
                {source.repository} · {source.ref} <code>{source.commit_sha?.slice(0, 12)}</code>{' '}
                {source.status === 'saved' ? '· Saved files' : source.status === 'unavailable' ? '· Unavailable' : ''}
              </p>
            ))}
            {!!scope.sources?.length && (
              <p>The inspected code may differ from the deployment. Its version was not independently verified.</p>
            )}
            <a href={`#/test?project=${run.project_id}&task=${scope.task_id}&plan=${scope.turn_id}`}>Open this plan version</a>
          </details>
        </div>
      ))}
    </>
  )
  if (!run.historical_plan_scopes) return plans
  return <details className="flow-card">
    <summary>{scopes.length === 1 ? 'Original plan and sources' : scopes.length + ' original plans and sources'}</summary>
    <p>These notes describe each plan when it was approved. Other plans and later edits may cover items listed here.</p>
    {plans}
  </details>
}
