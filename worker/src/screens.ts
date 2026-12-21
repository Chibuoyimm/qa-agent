import { createHash, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Locator, Page } from 'playwright';
import type { ExecutionStepResult, ReviewScreen, Step } from './contract.js';

const browserAssertions = new Set<Step['action']>([
  'assert_visible', 'assert_text', 'assert_invalid', 'assert_alert', 'assert_path', 'assert_absent'
]);

// Playwright's mask covers the element's box. A long, unbroken account ID
// can paint past that box. Hide the matching text for the screenshot only,
// keeping its layout and the normal locator masks in place.
async function maskedScreenshot(page: Page, fields: Locator, privateText: Locator) {
  const options = { mask: [fields, privateText], maskColor: '#dce2ee', timeout: 2500 };
  const marker = 'data-qa-mask-' + randomUUID();
  try {
    const overflow = await privateText.evaluateAll((elements, name) => {
      // Keep ordinary labels untouched. Changing their opacity can leave
      // antialiased pixels at the edge of the box on Linux.
      const overflowing = elements.filter(el =>
        el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight);
      for (const el of overflowing) el.setAttribute(name, '');
      return overflowing.length > 0;
    }, marker);
    const style = overflow ? `[${marker}] { opacity: 0 !important; transition: none !important; }` : undefined;
    return await page.screenshot({ ...options, style });
  } finally {
    await page.locator(`[${marker}]`).evaluateAll((elements, name) => {
      for (const el of elements) el.removeAttribute(name);
    }, marker);
  }
}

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
      const fields = page.locator(
        'input:not([type=button i],[type=submit i],[type=reset i],[type=checkbox i],[type=radio i],[type=hidden i]),' +
        'textarea,select,[contenteditable]:not([contenteditable=false i]),[role=textbox],[role=searchbox],' +
        '[role=combobox],iframe,frame,object,embed'
      );
      const values = new Set<string>();
      for (const step of steps.slice(0, index + 1)) {
        const value = step.secret_env && secrets[step.secret_env];
        if (value) values.add(value);
      }
      // A signed-in page can echo account details outside form fields.
      // Mask common opaque IDs as well as email, including on other pages.
      let privateText = page.locator('[data-qa-private]')
        .or(page.getByText(/[^\s@]{1,64}@[^\s@]{1,255}\.[a-z]{2,}/i))
        .or(page.getByText(/[a-f0-9]{24,}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/i));
      for (const value of values) privateText = privateText.or(page.getByText(value));
      const bytes = await maskedScreenshot(page, fields, privateText);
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
