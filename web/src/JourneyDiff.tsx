import { useState } from 'react'
import { ChevronDown, Eye, EyeOff } from 'lucide-react'
import type { JourneyChanges, JourneyCheck, Step } from './api'
import { checkCount, stepLabel } from './workspace'

type Delta = JourneyChanges['checks'][number]['steps'][number]

function sameTextTarget({before, after, from_actor, to_actor}: Delta) {
  if (from_actor !== to_actor) return false
  if (!before || !after || before.value === undefined || after.value === undefined || before.value === after.value) return false
  if (!['assert_text', 'assert_alert', 'assert_page_text', 'assert_page_text_absent', 'assert_json'].includes(before.action)) return false
  return JSON.stringify({...before, value:undefined}) === JSON.stringify({...after, value:undefined})
}

// Show repeated expectations once, while retaining every affected step number.
function groupSteps(changes: Delta[]) {
  const byValue = new Map<string, Delta[]>()
  for (const item of changes) {
    const key = sameTextTarget(item)
      ? JSON.stringify([item.before!.value, item.after!.value])
      : JSON.stringify([item.before, item.after, item.from_actor, item.to_actor])
    const group = byValue.get(key)
    if (group) group.push(item)
    else byValue.set(key, [item])
  }
  return [...byValue.values()]
}

function StepText({ step, reveal }: {step: Step; reveal: boolean}) {
  const label = stepLabel(step)
  if (step.action !== 'fill' || step.secret_env || step.value === undefined) return <>{label}</>
  const start = step.value.length - step.value.trimStart().length
  const end = step.value.length - step.value.trimEnd().length
  return <>{label}
    {reveal && <span className="je-value">“{step.value}”</span>}
    {(start > 0 || end > 0) && <small>Spaces before {start} · after {end}</small>}
  </>
}

function StepPair({ group }: {group: Delta[]}) {
  const [reveal, setReveal] = useState(false)
  const { before, after, from_actor, to_actor } = group[0]
  const actorChanged = from_actor !== to_actor
  const hasInput = [before, after].some(s => s?.action === 'fill' && s.value !== undefined && !s.secret_env)
  const from = group.map(item => item.from).join(', ')
  const to = group.map(item => item.to).join(', ')
  const position = !before ? 'Added' : !after ? 'Removed' : 'Changed'
  if (group.length > 1 && sameTextTarget(group[0])) {
    const targets = new Map<string, number[]>()
    for (const {before: step, from} of group) {
      const place = step!.action === 'assert_json' ? step!.json_pointer + ' on ' + step!.path
        : step!.action === 'assert_alert' ? 'On-screen alert'
        : step!.action === 'assert_page_text' ? 'Visible page text'
        : step!.action === 'assert_page_text_absent' ? 'Text that must be absent'
        : stepLabel({...step!,value:''}).replace(/ reads “”!?$/,'')
      targets.set(place, [...targets.get(place) ?? [], from!])
    }
    return <div className="je-delta">
      <strong className="je-position">Expected text · {group.length} assertions</strong>
      <div className="je-pair">
        <div className="je-before"><small>Before</small>“{before!.value}”</div>
        <div className="je-after"><small>After</small>“{after!.value}”</div>
      </div>
      <details className="je-technical">
        <summary>Changed steps {from}{from !== to && ' → ' + to}</summary>
        {[...targets].map(([place, steps]) => <div key={place}><strong>{steps.join(', ')}</strong> · {place}</div>)}
      </details>
    </div>
  }
  if (hasInput && before?.action === 'fill' && after?.action === 'fill' && !before.secret_env && !after.secret_env
      && JSON.stringify({...before,value:undefined}) === JSON.stringify({...after,value:undefined})) {
    return <div className="je-delta">
      <div className="je-position">
        <strong>Step {from}{from !== to && ' → ' + to} · {stepLabel(before).replace('Enter the configured value in ', '')}</strong>
        <button type="button" className="link-button" onClick={() => setReveal(!reveal)}>
          {reveal ? <EyeOff size={14}/> : <Eye size={14}/>} {reveal ? 'Hide' : 'Show'} entered text
        </button>
      </div>
      {reveal ? <div className="je-pair">
        <div className="je-before"><small>Before</small><StepText step={before} reveal/></div>
        <div className="je-after"><small>After</small><StepText step={after} reveal/></div>
      </div> : <span className="je-caption">Entered text changed. Hidden for privacy.</span>}
    </div>
  }
  return <div className="je-delta">
    <div className="je-position">
      <strong>{position} {group.length > 1 ? 'steps' : 'step'} {from || to}{before && after && from !== to && ' → ' + to}</strong>
      {hasInput && <button type="button" className="link-button" onClick={() => setReveal(!reveal)}>
        {reveal ? <EyeOff size={14}/> : <Eye size={14}/>} {reveal ? 'Hide' : 'Show'} entered text
      </button>}
    </div>
    <div className="je-pair">
      {before && <div className="je-before">{after && <small>Before{actorChanged && ' · ' + (from_actor || 'Default browser')}</small>}<StepText step={before} reveal={reveal}/></div>}
      {after && <div className="je-after">{before && <small>After{actorChanged && ' · ' + (to_actor || 'Default browser')}</small>}<StepText step={after} reveal={reveal}/></div>}
    </div>
    {before && after && !actorChanged && stepLabel(before) === stepLabel(after) && !hasInput && (
      <details className="je-technical">
        <summary>See exact step settings</summary>
        {[before, after].map((step, i) => <code key={i}>{JSON.stringify({...step, secret_env:step.secret_env ? 'Protected input' : undefined})}</code>)}
      </details>
    )}
  </div>
}

export function JourneySteps({ checks, title }: {checks: JourneyCheck[]; title: string}) {
  const [open, setOpen] = useState(false)
  const count = checks.reduce((n, c) => n + c.steps.length, 0)
  return <details className="je-steps" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><ChevronDown size={15}/>{title} · {count} {count === 1 ? 'step' : 'steps'}</summary>
    {open && checks.map((check, i) => <section key={i}>
      <strong>{check.name}</strong>
      <p>{check.expected_outcome}</p>
      <ol>{check.steps.map((step, index) => <li key={index}>{stepLabel(step)}</li>)}</ol>
    </section>)}
  </details>
}

export default function JourneyDiff({ before, after, changes, journeyName }: {
  before: JourneyCheck[]; after: JourneyCheck[]; changes: JourneyChanges; journeyName?: string
}) {
  if (!changes.checks.length) return <p>These versions contain the same checks.</p>
  const steps = changes.checks.flatMap(check => check.steps)
  const added = steps.filter(step => !step.before).length
  const removed = steps.filter(step => !step.after).length
  const changed = steps.length - added - removed
  const counts = [[added, 'added'], [changed, 'changed'], [removed, 'removed']] as const
  const checks = (['added', 'modified', 'removed'] as const).map(kind => {
    const n = changes.checks.filter(c => c.change === kind).length
    return n ? checkCount(n) + ' ' + (kind === 'modified' ? 'updated' : kind) : ''
  }).filter(Boolean)
  return <div className="je-diff">
    {(before.length !== 1 || after.length !== 1 || changes.checks.length > 1) &&
      <strong>{checks.join(' · ')}</strong>}
    {!!steps.length && <p className="je-counts">{counts.filter(([count]) => count > 0)
      .map(([count, verb]) => count + ' ' + (count === 1 ? 'step' : 'steps') + ' ' + verb).join(' · ')}</p>}
    {changes.checks.map(change => {
      const previous = before.find(c => c.key === change.key)
      const next = after.find(c => c.key === change.key)
      const groups = groupSteps(change.steps)
      const preserved = (previous?.steps.length ?? 0) - change.steps.filter(s => s.before).length
      return <section key={change.key} className="je-check">
        {(after.length !== 1 || before.length !== 1 || next?.name !== journeyName || change.change !== 'modified') && <header>
          <span className={'je-kind je-' + change.change}>{change.change === 'modified' ? 'Updated' : change.change === 'removed' ? 'Removed' : 'Added'}</span>
          <strong>{next?.name || previous?.name}</strong>
        </header>}
        {(['name', 'description', 'expected_outcome'] as const).map(key => {
          if (previous?.[key] === next?.[key] || (key === 'name' && (!previous || !next))) return null
          return <div className="je-delta" key={key}>
            <strong className="je-position">{{name:'Check name', description:'Description', expected_outcome:'Expected outcome'}[key]}</strong>
            <div className="je-pair">
              {previous && <div className="je-before"><small>Before</small>{previous[key] || 'None'}</div>}
              {next && <div className="je-after"><small>After</small>{next[key] || 'None'}</div>}
            </div>
          </div>
        })}
        {groups.map((group, i) => <StepPair key={i} group={group}/>)}
        {preserved > 0 && <span className="je-caption">{preserved} {preserved === 1 ? 'step stays' : 'steps stay'} the same</span>}
      </section>
    })}
    {!!changes.unchanged && <p>{checkCount(changes.unchanged)} unchanged</p>}
  </div>
}
