import { Fragment, useEffect, useId, useRef, useState } from 'react'
import { Bookmark, Copy, Ellipsis, Play } from 'lucide-react'
import { matchesJourney, savedPlanItem, setupAreas } from './workspace'
import type { Journey, SetupJourney, AiProposalResponse, SourceSurvey } from './api'

const sourceStatus: Record<SourceSurvey['status'], string> = {
  scanning: 'Reading source',
  live: 'Read live',
  saved: 'Used saved files',
  no_files: 'No files selected',
  unavailable: 'Could not read',
}

export function EvidenceFiles({ source, paths }: { source: SourceSurvey; paths: string[] }) {
  function fileURL(path: string) {
    if (!/^[0-9a-f]{40}$/i.test(source.commit_sha)) return undefined
    if (source.provider === 'github') {
      const repo = source.repository.split('/').map(encodeURIComponent).join('/')
      return `https://github.com/${repo}/blob/${source.commit_sha}/${path.split('/').map(encodeURIComponent).join('/')}`
    }
    if (source.provider === 'azure' && source.repository.startsWith('https://dev.azure.com/')) {
      const url = new URL(source.repository)
      url.searchParams.set('path', '/' + path)
      url.searchParams.set('version', 'GC' + source.commit_sha)
      return url.href
    }
  }
  return (
    <>
      {paths.map((path, index) => (
        <Fragment key={path}>
          {index > 0 && ', '}
          <a href={fileURL(path)} target="_blank" rel="noreferrer">
            {path}
          </a>
        </Fragment>
      ))}
    </>
  )
}

type PlanProps = { proposal: AiProposalResponse; turnId: string }

type SetupProps = PlanProps & {
  saved: Journey[]
  busy: boolean
  linkedItem?: string
  onSelect: (item: string, name: string, prepare: boolean, run?: boolean) => void
}

type SetupActionsProps = Pick<SetupProps, 'busy' | 'onSelect' | 'turnId'> & {
  item: string
  journey: SetupJourney
  flow?: Journey
}

function SetupActions({ turnId, item, journey, flow, busy, onSelect }: SetupActionsProps) {
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [above, setAbove] = useState(false)
  const [copy, setCopy] = useState('')
  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !menu.current?.contains(event.target) && !trigger.current?.contains(event.target)) {
        setOpen(false)
      }
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [open])

  function closeMenu() {
    setOpen(false)
    trigger.current?.focus()
  }

  async function handoff() {
    const url = new URL(location.href)
    const [path, query] = url.hash.split('?')
    const request = new URLSearchParams(query)
    const params = new URLSearchParams({ project: request.get('project') ?? '', task: request.get('task') ?? '' })
    params.set('plan', turnId)
    params.set('item', item)
    url.hash = path + '?' + params
    try {
      await navigator.clipboard.writeText(
        [
          journey.name,
          journey.expected_outcome,
          ...journey.missing_setup.map((line) => '• ' + line),
          'Please configure test access in Settings. Keep credentials out of chat.',
          url.href,
        ].join('\n'),
      )
      setCopy('copied')
    } catch {
      setCopy('failed')
    }
  }
  return (
    <>
      <div
        className="setup-actions"
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false)
        }}
        onKeyDown={(event) => {
          if (open && event.key === 'Escape') {
            event.preventDefault()
            closeMenu()
          }
        }}
      >
        <button
          type="button"
          className="button button-primary"
          disabled={busy}
          onClick={() => {
            setOpen(false)
            onSelect(item, journey.name, true)
          }}
        >
          {flow?.saved_state === 'approved'
            ? 'Open saved journey'
            : flow?.saved_state === 'review'
              ? 'Review saved checks'
              : flow
                ? 'Prepare journey'
                : 'Save & prepare'}
        </button>
        <button
          type="button"
          ref={trigger}
          className="button button-outline setup-more"
          aria-expanded={open}
          aria-controls={id}
          aria-label={'More actions for ' + journey.name}
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect()
            setAbove(window.innerHeight - rect.bottom < 170 && rect.top > 230)
            setCopy('')
            setOpen(!open)
          }}
        >
          <Ellipsis size={18} />
        </button>
        <div ref={menu} id={id} hidden={!open} className={above ? 'setup-menu above' : 'setup-menu'}>
          {(!flow || flow.saved_state === 'setup') && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                closeMenu()
                onSelect(item, journey.name, true, true)
              }}
            >
              <Play size={15} />
              Prepare &amp; run…
            </button>
          )}
          {!flow && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                closeMenu()
                onSelect(item, journey.name, false)
              }}
            >
              <Bookmark size={15} />
              Save for later
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              closeMenu()
              void handoff()
            }}
          >
            <Copy size={15} />
            Copy setup request
          </button>
        </div>
      </div>
      {copy === 'copied' && <p role="status">Setup request copied.</p>}
      {copy === 'failed' && <p role="alert">Copy unavailable. Select the requirements below to share them.</p>}
    </>
  )
}

export function SetupJourneys({ proposal, turnId, saved, busy, linkedItem, onSelect }: SetupProps) {
  const [filter, setFilter] = useState('')
  const [area, setArea] = useState('')
  const [all, setAll] = useState(false)
  useEffect(() => {
    if (!linkedItem) return
    setFilter('')
    setArea('')
    setAll(true)
    const frame = requestAnimationFrame(() => {
      const row = document.getElementById(turnId + '-' + linkedItem)
      if (row instanceof HTMLDetailsElement) {
        row.open = true
        row.querySelector('summary')?.focus({ preventScroll: true })
        row.scrollIntoView({ block: 'start' })
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [turnId, linkedItem])
  const plan = proposal.whole_app
  const setup = plan?.needs_setup
  if (!plan || !setup?.length) return null
  const entries = setup.map((journey, index) => {
    const item = 'setup:' + index
    const flow = savedPlanItem(saved, turnId, item, plan.scan_origin)
    const aliases = plan.sources.flatMap((src, s) =>
      src.journeys
        .filter((_, j) => journey.source_refs.includes(`R${s + 1}.J${j + 1}`))
        .map((j) => j.name)
        .filter((name) => name !== journey.name),
    )
    const categories = setupAreas(journey.missing_setup)
    return { journey, item, flow, aliases, categories }
  })
  const groups = [...new Set(entries.flatMap((entry) => entry.categories))]
  const journeys = entries.filter(
    ({ journey, aliases, categories }) =>
      (!area || categories.some((category) => category === area)) &&
      matchesJourney(filter, [journey.name, journey.expected_outcome, ...aliases, ...journey.missing_setup]),
  )
  const visible = all ? journeys : journeys.slice(0, 6)
  return (
    <section className="setup-journeys" aria-labelledby={`setup-${turnId}`}>
      <h3 id={`setup-${turnId}`} tabIndex={-1}>
        Needs setup ({setup.length})
      </h3>
      <p className="muted">
        Prepare a journey to find missing setup in the connected repositories. You can review the plan before running it.
      </p>
      {setup.length > 5 && (
        <div className="setup-filter">
          <label htmlFor={`filter-${turnId}`}>Find a journey or prerequisite</label>
          <input
            id={`filter-${turnId}`}
            type="search"
            value={filter}
            onChange={(event) => {
              setFilter(event.target.value)
              setAll(false)
            }}
          />
          <select
            aria-label="Group by setup requirement"
            value={area}
            onChange={(event) => {
              setArea(event.target.value)
              setAll(false)
            }}
          >
            <option value="">All requirements</option>
            {groups.map((g) => (
              <option value={g} key={g}>
                {g} ({entries.filter((entry) => entry.categories.includes(g)).length})
              </option>
            ))}
          </select>
          <span role="status">
            {journeys.length
              ? `${visible.length} shown · ${journeys.length} matching`
              : 'No matches. Try a shorter name or clear the filter.'}
          </span>
        </div>
      )}
      {visible.map(({ journey, item, flow, aliases, categories }, i) => (
        <details className="setup-journey" id={turnId + '-' + item} key={item} open={linkedItem ? linkedItem === item : i === 0}>
          <summary>{journey.name}</summary>
          <p>{journey.expected_outcome}</p>
          <SetupActions {...{ turnId, item, journey, flow, busy, onSelect }} />
          <strong>{flow?.saved_state && flow.saved_state !== 'setup' ? 'Original requirements' : 'What’s missing'}</strong>
          <span className="setup-types">{categories.join(' · ')}</span>
          <ul>
            {journey.missing_setup.map((line, index) => (
              <li key={index}>{line}</li>
            ))}
          </ul>
          <details className="setup-sources">
            <summary>Source evidence</summary>
            {aliases.length > 0 && <p>{[...new Set(aliases)].join(' · ')}</p>}
            {plan.sources.map((source, sourceIndex) => {
              const paths = source.journeys
                .filter((_, j) => journey.source_refs.includes(`R${sourceIndex + 1}.J${j + 1}`))
                .flatMap((j) => j.paths)
              return (
                paths.length > 0 && (
                  <p key={source.source_id}>
                    <strong>{source.repository}</strong> · <EvidenceFiles source={source} paths={[...new Set(paths)]} />
                  </p>
                )
              )
            })}
          </details>
        </details>
      ))}
      {journeys.length > 6 && (
        <button className="link-button" onClick={() => setAll(!all)}>
          {all ? 'Show fewer journeys' : `Show all ${journeys.length} journeys`}
        </button>
      )}
    </section>
  )
}

export default function WholeAppReview({ proposal, turnId }: PlanProps) {
  const plan = proposal.whole_app
  if (!plan) return null
  const candidates = plan.sources.flatMap((source, i) =>
    source.journeys.map((journey, j) => ({
      id: `R${i + 1}.J${j + 1}`,
      source,
      journey,
    })),
  )
  const setup = plan.needs_setup ?? []
  const reused = plan.reused_checks ?? 0
  const kept = plan.kept_checks ?? 0
  const adapted = plan.adapted?.length ?? 0
  const fresh = proposal.scenarios.length - reused - kept - adapted
  const covered = new Set([...plan.coverage.flat(), ...setup.flatMap((journey) => journey.source_refs)])
  const outside = candidates
    .filter((candidate) => !covered.has(candidate.id))
    .map(({ source, journey }) => `${journey.name} · ${source.repository}`)
  const gaps = plan.sources.flatMap((source) => source.gaps.map((gap) => `${source.repository} · ${gap}`))
  return (
    <section className="whole-app-review" aria-label={plan.individual ? 'Journey evidence' : 'Whole-app coverage'}>
      <h3>{plan.individual ? 'Journey evidence' : 'Whole-app coverage'}</h3>
      <p>
        {plan.sources.length} project {plan.sources.length === 1 ? 'repository' : 'repositories'} · {proposal.scenarios.length}{' '}
        {plan.scan_origin?.item?.startsWith('partial:') ? 'partial check ready for review' : 'ready for review'}
        {setup.length > 0 && (
          <>
            {' '}
            ·{' '}
            <button
              className="link-button"
              type="button"
              onClick={() => {
                const h = document.getElementById(`setup-${turnId}`)
                h?.focus({ preventScroll: true })
                h?.scrollIntoView({ block: 'start' })
              }}
            >
              {setup.length} {setup.length === 1 ? 'needs' : 'need'} setup
            </button>
          </>
        )}
      </p>
      {(reused + kept + adapted > 0) && (
        <p>{[
          reused > 0 && `${reused} reused from approved checks`,
          adapted > 0 && `${adapted} ${plan.adapted?.some(item => item.from_earlier_draft) ? 'with approved setup' : 'new with approved setup'}`,
          kept > 0 && `${kept} kept from earlier drafts`,
          fresh > 0 && `${fresh} new from source`,
        ].filter(Boolean).join(' · ')}</p>
      )}
      {plan.sources
        .filter((source) => source.note)
        .map((source) => (
          <p key={source.source_id}>
            <strong>{source.repository}</strong> · {source.note}
          </p>
        ))}
      <details>
        <summary>Repository evidence</summary>
        {plan.sources.map((source) => (
          <div key={source.source_id}>
            <strong>{source.repository}</strong> · {sourceStatus[source.status]} · {source.ref}{' '}
            {source.commit_sha && (
              <>
                · <code>{source.commit_sha.slice(0, 12)}</code>
              </>
            )}
            <p>
              {plan.individual
                ? `${source.paths.length} ${source.paths.length === 1 ? 'file' : 'files'} cited for this journey`
                : source.eligible_files
                ? `Read ${source.paths.length} of ${source.eligible_files} eligible ${source.eligible_files === 1 ? 'file' : 'files'}`
                : `${source.paths.length} ${source.paths.length === 1 ? 'file' : 'files'} inspected`}
              {!plan.individual && (source.batches_read ?? 0) > 1 && <> in {source.batches_read} batches</>}
              {!plan.individual && source.inventory_excluded ? <> · {source.inventory_excluded} inventory entries excluded</> : null}
              {source.paths.length > 0 && (
                <>
                  {' '}
                  · <EvidenceFiles source={source} paths={source.paths} />
                </>
              )}
            </p>
          </div>
        ))}
        {proposal.scenarios.map((scenario, i) => (
          <div key={i}>
            <strong>{scenario.name}</strong>
            <ul>
              {candidates
                .filter((candidate) => plan.coverage[i]?.includes(candidate.id))
                .map(({ id, source, journey }) => (
                  <li key={id}>
                    {source.repository} · {journey.name} · {journey.from_earlier_draft && 'Earlier review of this revision · '}<EvidenceFiles source={source} paths={journey.paths} />
                  </li>
                ))}
            </ul>
          </div>
        ))}
      </details>
      {!!plan.shared_questions?.length && <details>
        <summary>Questions from the full plan ({plan.shared_questions.length})</summary>
        <ul>{plan.shared_questions.map((text, i) => <li key={i}>{text}</li>)}</ul>
      </details>}
      {(outside.length > 0 || gaps.length > 0) && (
        <details>
          <summary>Additional source findings ({outside.length + gaps.length})</summary>
          <ul>
            {[...outside, ...gaps].map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ul>
        </details>
      )}
    </section>
  )
}
