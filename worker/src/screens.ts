import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from 'playwright';
import type { ExecutionStepResult, ReviewScreen, Step } from './contract.js';

const browserAssertions = new Set<Step['action']>([
  'assert_visible', 'assert_text', 'assert_invalid', 'assert_alert', 'assert_path', 'assert_absent'
]);

// These are separate from the original local screenshots and videos. Only
// these masked PNGs are eligible for a manual or opted-in project review.
export class ReviewScreens {
  private readonly captures: ReviewScreen[] = [];
  private incomplete = false;

  constructor(private readonly directory: string) {}

  async observe(page: Page, steps: Step[], record: ExecutionStepResult, secrets: NodeJS.ProcessEnv) {
    const { index, action, status } = record;
    const next = steps[index + 1]?.action;
    // Keep the state just proved before leaving the screen, including errors
    // followed by a redirect or another attempt. Don't take a frame per field.
    const entry = action === 'navigate' && next === 'click';
    if (!entry && !browserAssertions.has(action)) return;
    if (status === 'passed' && browserAssertions.has(next)) return;
    if (status !== 'passed' && status !== 'failed') return;
    const final = status === 'failed' || !next || next === 'cleanup_fixture';
    if (this.captures.length >= (final ? 4 : 3)) {
      this.incomplete = true;
      return;
    }
    try {
      const mask = [page.locator(
        'input:not([type=button i],[type=submit i],[type=reset i],[type=checkbox i],[type=radio i],[type=hidden i]),' +
        'textarea,select,[contenteditable]:not([contenteditable=false i]),[role=textbox],[role=searchbox],' +
        '[role=combobox],[data-qa-private],iframe,frame,object,embed'
      )];
      const values = new Set<string>();
      for (const step of steps.slice(0, index + 1)) {
        const value = step.secret_env && secrets[step.secret_env];
        if (value) values.add(value);
      }
      for (const value of values) mask.push(page.getByText(value));
      // A signed-in page can echo account details outside form fields.
      // Mask common opaque IDs as well as email, including on other pages.
      mask.push(page.getByText(/[^\s@]{1,64}@[^\s@]{1,255}\.[a-z]{2,}/i));
      mask.push(page.getByText(/[a-f0-9]{24,}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/i));
      const bytes = await page.screenshot({ type: 'png', mask, maskColor: '#dce2ee', timeout: 2500 });
      if (bytes.length > 3 * 1024 * 1024) {
        this.incomplete = true;
        return;
      }
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      if (this.captures.some(capture => capture.sha256 === sha256)) return;
      const step = index + 1;
      await writeFile(join(this.directory, 'screen-' + step + '.png'), bytes, { mode: 0o600 });
      this.captures.push({ step, sha256 });
    } catch {
      // Never fall back to an unmasked screenshot, leak locator errors, or
      // change a functional verdict when an optional capture was unavailable.
      this.incomplete = true;
    }
  }

  snapshot() {
    return {
      ...(this.captures.length ? { review_screens: [...this.captures] } : {}),
      ...(this.incomplete ? { screen_capture_incomplete: true } : {})
    };
  }
}
