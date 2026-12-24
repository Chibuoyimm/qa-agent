import { useEffect, useRef, useState, type RefObject } from 'react'
import {
  ArrowDownRight,
  ArrowUpRight,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleHelp,
  CirclePause,
  CircleSlash,
  FilePenLine,
  LoaderCircle,
  MessageSquareText,
  Wrench,
} from 'lucide-react'
import { formatDate, isActive, type Run, type TestingTask } from './api'
import { scopeLabel } from './workspace'

function requestState(task: TestingTask, runs: Run[]) {
  switch (task.latest_action) {
    case 'draft':
      return { label: 'Draft', Icon: FilePenLine }
    case 'edit':
      return { label: 'Review changes', Icon: FilePenLine, tone: 'waiting' }
    case 'saved':
      return { label: 'Version saved', Icon: CircleCheck }
    case 'revised':
      return { label: 'Draft revised', Icon: FilePenLine }
    case 'discarded':
      return { label: 'Discarded', Icon: CircleSlash }
    case 'planning':
      return { label: 'Preparing plan', Icon: LoaderCircle }
    case 'retry':
      return { label: 'Review issue', Icon: CircleAlert, tone: 'issue' }
    case 'setup':
      return { label: 'Needs setup', Icon: Wrench, tone: 'waiting' }
    case 'answer':
      return { label: 'Needs input', Icon: CircleHelp, tone: 'waiting' }
    case 'review':
      return { label: 'Review plan', Icon: FilePenLine, tone: 'waiting' }
  }
  const run = runs.find((r) => r.task_id === task.id)
  if (!run) return { label: 'View result', Icon: ArrowUpRight }
  if (isActive(run.status)) return { label: 'Running', Icon: LoaderCircle }
  if (run.status === 'cancelled') return { label: 'Cancelled', Icon: CircleSlash }
  if (run.status === 'blocked') return { label: 'Blocked', Icon: CirclePause, tone: 'waiting' }
  if (run.status === 'error') return { label: 'Run error', Icon: CircleAlert, tone: 'issue' }
  if (run.status === 'failed') {
    const failed = run.results?.filter((r) => r.status === 'failed').length
    return { label: failed ? `${failed} failed` : 'Failed', Icon: CircleAlert, tone: 'issue' }
  }
  if (scopeLabel(run)) return { label: 'Passed with gaps', Icon: CircleAlert, tone: 'waiting' }
  return { label: 'Passed', Icon: CircleCheck, tone: 'success' }
}

function recentTime(value: string, now: number) {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return '—'
  const minutes = Math.floor((now - date.getTime()) / 60000)
  if (minutes < 1) return 'Just now'
  if (minutes < 60) return `${minutes} min ago`
  if (minutes < 1440) return `${Math.floor(minutes / 60)} hr ago`
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: minutes > 180 * 1440 ? 'numeric' : undefined,
    timeZone: 'Africa/Lagos',
  }).format(date)
}

type Props = {
  tasks: TestingTask[]
  runs: Run[]
  taskId: string
  home: boolean
  busy: boolean
  expanded: boolean
  toggle: RefObject<HTMLButtonElement | null>
  onToggle: (expanded: boolean) => void
  onSelect: (id: string) => void
}

export default function RequestHistory({ tasks, runs, taskId, home, busy, expanded, toggle, onToggle, onSelect }: Props) {
  const panel = useRef<HTMLElement>(null)
  const [now, setNow] = useState(Date.now)
  const visible = home || expanded
  useEffect(() => {
    if (!visible) return
    setNow(Date.now())
    const id = window.setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(id)
  }, [visible])
  useEffect(() => {
    if (!expanded || home) return
    const list = panel.current
    if (list) (list.querySelector<HTMLButtonElement>('button:enabled') ?? list).focus()
  }, [home, expanded])

  if (!visible || (home && !tasks.length)) return null
  const shown = expanded ? tasks : tasks.slice(0, 3)
  return (
    <aside
      id="recent-requests"
      aria-label="Recent requests"
      ref={panel}
      tabIndex={-1}
      className="task-list"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && expanded) {
          onToggle(false)
          toggle.current?.focus()
        }
      }}
    >
      <div className="flow-row">
        <h2>Recent requests</h2>
        {home && tasks.length > 3 && (
          <button
            type="button"
            className="history-more"
            ref={toggle}
            aria-expanded={expanded}
            aria-controls="task-links"
            onClick={() => onToggle(!expanded)}
          >
            {expanded ? (
              <>
                Show less <ArrowDownRight size={14} />
              </>
            ) : (
              <>
                View all <ArrowUpRight size={14} />
              </>
            )}
          </button>
        )}
      </div>
      {!tasks.length && <p>Your requests will appear here with their plans and results.</p>}
      <div id="task-links" className="task-links">
        {shown.map((item) => {
          const { label, Icon, tone } = requestState(item, runs)
          const timestamp = item.updated_at || item.created_at
          return (
            <button
              className="task-link"
              aria-current={taskId === item.id || undefined}
              disabled={busy}
              key={item.id}
              onClick={() => onSelect(item.id)}
            >
              <MessageSquareText size={16} aria-hidden="true" />
              <span>{item.title}</span>
              <small data-tone={tone}>
                <Icon className={Icon === LoaderCircle ? 'spin' : undefined} size={15} aria-hidden="true" />
                {label}
              </small>
              <time dateTime={timestamp} title={formatDate(timestamp)}>
                {recentTime(timestamp, now)}
              </time>
              <ChevronRight size={15} aria-hidden="true" />
            </button>
          )
        })}
      </div>
    </aside>
  )
}
