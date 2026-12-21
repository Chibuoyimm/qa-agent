import type { Run, UXNote } from './api'

export function uxLabel(count: number) {
  return count === 1 ? '1 UX note' : `${count} UX notes`
}

export function uxCount(run: Run) {
  return run.results.reduce((count, result) => count + (result.ux_notes?.length ?? 0), 0)
}

export function uxSummary(run: Run) {
  const first = run.results.find(r => r.ux_notes?.length)?.ux_notes?.[0]
  return first ? `${uxLabel(uxCount(run))} · ${uxCopy(first).title}` : ''
}

// Only the two exact length templates can be quoted. The worker deliberately
// discards the contents of diagnostics and server responses.
export function uxCopy(note: UXNote): { title: string; observed?: string; suggestion: string } {
  switch (note.kind) {
    case 'technical_max_length':
    case 'technical_min_length': {
      const max = note.kind === 'technical_max_length'
      const unit = note.limit === 1 ? 'character' : 'characters'
      return {
        title: 'Explain the character limit in plain language',
        observed: `Too ${max ? 'big' : 'small'}: expected string to have ${max ? '<=' : '>='}${note.limit} characters`,
        suggestion: max ? `Use ${note.limit} ${unit} or fewer.` : `Use at least ${note.limit} ${unit}.`,
      }
    }
    case 'technical_type':
      return {
        title: 'The error describes an internal data type',
        suggestion: 'Name the field and give an example of a value the person can enter.',
      }
    case 'exception':
      return {
        title: 'The error exposes debugging details',
        suggestion: 'Keep the technical details in logs. Explain what went wrong and how to continue.',
      }
    case 'raw_error':
      return {
        title: 'The app displays raw error data',
        suggestion: 'Replace it with a short message that tells people what to do next.',
      }
  }
}
