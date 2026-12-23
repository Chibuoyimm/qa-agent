import type { Page } from 'playwright';
import type { Step, UXNote } from './contract.js';

// Match complete messages, never a substring in general page copy. Only the
// rule and a bounded character limit can leave the worker, even for exceptions
// or server errors that contain user data.
export function classifyError(message: string, step: number): UXNote | undefined {
  const text = message.trim().replace(/\s+/g, ' ');
  const max = /^Too big: expected string to have <=([1-9]\d{0,5}) characters$/.exec(text);
  if (max) return { step, kind: 'technical_max_length', limit: Number(max[1]) };
  const min = /^Too small: expected string to have >=([1-9]\d{0,5}) characters$/.exec(text);
  if (min) return { step, kind: 'technical_min_length', limit: Number(min[1]) };
  if (/^(?:Invalid input: )?expected (?:string|number|boolean|object|array|date|integer), received (?:undefined|null|nan|string|number|boolean|object|array)\.?$/i.test(text))
    return { step, kind: 'technical_type' };
  if (/^(?:(?:Uncaught )?(?:TypeError|ReferenceError|SyntaxError|RangeError):\s+\S|Cannot read properties of (?:null|undefined) \(reading |Traceback \(most recent call last\):|SQLSTATE\[[A-Z0-9]{5}\])/.test(text))
    return { step, kind: 'exception' };
  if (text === '[object Object]') return { step, kind: 'raw_error' };
  if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const value = JSON.parse(text);
      if (['error', 'errors', 'detail', 'exception'].some(key => Object.hasOwn(value, key)))
        return { step, kind: 'raw_error' };
    } catch { /* A message in braces need not be a server response. */ }
  }
}

const errorRegions = '[role~="alert" i], [aria-live="assertive" i], [data-testid$="-error" i], [id$="-error" i]';
const invalidFields = '[aria-invalid="true" i], input:invalid, textarea:invalid, select:invalid';
const reviewActions = new Set<Step['action']>([
  'click', 'click_with_failure', 'assert_print', 'assert_page_text', 'assert_page_text_absent', 'assert_visible', 'assert_text', 'assert_invalid', 'assert_control_state', 'assert_input_limit', 'assert_metric', 'assert_text_count', 'assert_option_unavailable', 'assert_alert', 'assert_path', 'assert_link_path', 'assert_absent'
]);
const maxNotes = 8;

// Sample the current page only at interactions and browser assertions. This
// never waits for another error, submits a form, or changes a required check.
export async function reviewErrors(page: Page, action: Step['action'], index: number, notes: UXNote[]) {
  if (notes.length >= maxNotes || !reviewActions.has(action)) return;
  try {
    const candidates = page.locator(errorRegions + ', ' + invalidFields).filter({ visible: true });
    const messages = await candidates.evaluateAll((elements, selectors) => {
      const lines = new Set<string>();
      for (const el of elements.slice(0, 32)) {
        const errors = [];
        if (el.matches(selectors.errorRegions)) errors.push(el);
        if (el.matches(selectors.invalidFields)) {
          for (const attr of ['aria-errormessage', 'aria-describedby']) {
            for (const id of (el.getAttribute(attr) || '').split(/\s+/).slice(0, 4)) {
              const error = id && document.getElementById(id);
              if (error) errors.push(error);
            }
          }
        }
        for (const error of errors) {
          if (!(error instanceof HTMLElement) || error.matches('input, textarea, select, [contenteditable]') ||
              !error.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
          const bounds = error.getBoundingClientRect();
          if (!bounds.width || !bounds.height) continue;
          const text = error.innerText;
          if (!text || text.length > 1024) continue;
          // Alerts can wrap a title, the error itself and a reference number.
          lines.add(text);
          for (const line of text.split('\n').slice(0, 8)) lines.add(line);
        }
      }
      return [...lines].slice(0, 64);
    }, { errorRegions, invalidFields });
    for (const message of messages) {
      const note = classifyError(message, index + 1);
      if (!note || notes.some(n => n.kind === note.kind && n.limit === note.limit)) continue;
      notes.push(note);
      if (notes.length >= maxNotes) break;
    }
  } catch {
    // The page can close or navigate while an optional observation is read.
    // Only the approved actions and assertions determine the result.
  }
}
