import type { Browser, Locator, Page } from 'playwright';
import { mkdir, rename } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { openGuardedPage } from './browser-context.js';
import {
  safePart,
  validateBaseUrl,
  bindingToken,
  safeStepPath,
  decimalLiteral,
  type Run,
  type Scenario,
  type Step,
  type ScenarioResult,
  type ExecutionStepResult,
  type UXNote,
  type Artifact
} from './contract.js';
import { alertMessage, stepLocator } from './locator.js';
import { reviewErrors } from './ux.js';
import { ReviewScreens } from './screens.js';
import { RunFixture, type FixtureProfile } from './fixtures.js';
import { accountRef, validFixtureReferences } from './accounts.js';

const TIMEOUT = 8000;
class Failed extends Error {
  constructor(
    message: string,
    readonly observed = ''
  ) {
    super(message);
  }
}
const identifier = /^[A-Za-z0-9_-]{1,128}$/;
function decimal(value: unknown): string {
  const text = String(value);
  if (
    (typeof value !== 'string' && typeof value !== 'number') ||
    !decimalLiteral.test(text) ||
    (typeof value === 'number' &&
      (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER))
  )
    throw new Error('Expected a bounded decimal value');
  const negative = text.startsWith('-');
  const [whole, fraction = ''] = text.replace(/^[+-]/, '').split('.');
  const normalized =
    (whole.replace(/^0+(?=\d)/, '') || '0') +
    (fraction.replace(/0+$/, '') ? '.' + fraction.replace(/0+$/, '') : '');
  return negative && normalized !== '0' ? '-' + normalized : normalized;
}
export { decimal };
function pointer(data: unknown, path: string, count: boolean): unknown {
  let value = data;
  for (const part of path
    .slice(1)
    .split('/')
    .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'))) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, part))
      throw new Failed('The approved JSON field is missing');
    value = (value as Record<string, unknown>)[part];
  }
  if (count) {
    if (!Array.isArray(value)) throw new Failed('The approved JSON field is not a list');
    return value.length;
  }
  if (value !== null && !['string', 'number', 'boolean'].includes(typeof value))
    throw new Failed('The approved JSON field is not a scalar');
  return value;
}
// Read one visible control in a single DOM snapshot. A missing state,
// mixed checkbox or second match cannot count as a negative assertion.
async function matchesControlState(target: Locator, step: Step): Promise<boolean> {
  return target.filter({ visible: true }).evaluateAll((matches, { action, expected }) => {
    if (matches.length !== 1) return false;
    const control = matches[0];
    if (action === 'assert_input_limit') {
      const text = control instanceof HTMLTextAreaElement ||
        (control instanceof HTMLInputElement && ['text','email','search','tel','url','password'].includes(control.type));
      return text && !control.matches(':disabled') && !control.readOnly &&
        !control.closest('[aria-disabled=true]') && control.maxLength === Number(expected);
    }
    if (action === 'assert_option_unavailable') {
      if (!(control instanceof HTMLSelectElement) || control.multiple || control.matches(':disabled') ||
          !control.value || control.value === expected || control.getAttribute('aria-busy') === 'true') return false;
      const choices = Array.from(control.options).filter(option => !option.matches(':disabled'));
      return choices.includes(control.selectedOptions[0]) && !choices.some(option => option.value === expected);
    }
    const role = control.getAttribute('role');
    if (expected === 'checked' || expected === 'unchecked') {
      if (control instanceof HTMLInputElement && ['checkbox', 'radio'].includes(control.type))
        return !control.indeterminate && control.checked === (expected === 'checked');
      if (!role || !['switch', 'checkbox', 'radio'].includes(role)) return false;
      return control.getAttribute('aria-checked') === (expected === 'checked' ? 'true' : 'false');
    }
    if (!control.matches('button, input, select, textarea, option, a[href]') &&
        (!role || !['button', 'switch', 'checkbox', 'radio', 'combobox', 'option', 'tab', 'menuitem', 'textbox', 'link', 'spinbutton', 'searchbox'].includes(role)))
      return false;
    const disabled = control.matches(':disabled') ||
      control.closest('[aria-disabled]')?.getAttribute('aria-disabled') === 'true';
    return disabled === (expected === 'disabled');
  }, { action: step.action, expected: step.value! });
}

export async function executeJourney(
  browser: Browser,
  run: Run,
  scenario: Scenario,
  origins: Set<string>,
  root: string,
  signal: AbortSignal,
  profiles: FixtureProfile[],
  progress?: (result: ScenarioResult) => Promise<void>
): Promise<ScenarioResult> {
  const started = Date.now(),
    base = validateBaseUrl(run.base_url, origins),
    records: ExecutionStepResult[] = [],
    notes: UXNote[] = [],
    artifacts: Artifact[] = [];
  const bindings = new Map<string, string>([['run_id', run.id]]),
    secrets: Record<string, string | undefined> = { ...process.env };
  const actors = new Map<string, Awaited<ReturnType<typeof openGuardedPage>>>();
  const screens = new ReviewScreens(join(root, safePart(run.id), safePart(scenario.id)), scenario.priorityScreenSteps);
  const precedingURLs = new Map<string, string>();
  // Never add a revision to the identifier bindings, evidence or logs.
  const revisions = new Map<string, string>();
  let actor = 'default',
    fixture: RunFixture | undefined;
  const prepared =
    scenario.steps[0]?.action === 'prepare_fixture'
      ? profiles.find((p) => p.id === scenario.steps[0].value && p.origins.includes(base.origin) &&
          (!p.accounts || (run.project_id && p.project_id === run.project_id)) &&
          validFixtureReferences(p,scenario.steps))
      : undefined;
  const missing = scenario.steps.some(
    (s) => s.secret_env && !secrets[s.secret_env] && !prepared?.secret_refs.includes(s.secret_env)
  );
  if (missing || (scenario.steps[0]?.action === 'prepare_fixture' && !prepared))
    return {
      scenario_id: scenario.id,
      status: 'blocked',
      message: missing
        ? 'A referenced QA_TEST_ secret is unavailable'
        : 'The approved test-data profile is unavailable for this project, origin or account selection',
      duration_ms: 0,
      artifacts,
      step_results: []
    };
  let status: ScenarioResult['status'] = 'passed',
    message = 'All approved journey steps passed',
    stopped = false;
  const timeout = AbortSignal.timeout(10 * 60 * 1000),
    combined = AbortSignal.any([signal, timeout]);
  const stop = () => {
    for (const entry of actors.values()) void entry.page.close().catch(() => {});
  };
  combined.addEventListener('abort', stop, { once: true });
  const resolve = (text: string, path = false) =>
    text.replace(bindingToken, (_, name: string) => {
      const value = bindings.get(name);
      if (value === undefined) throw new Error('A required journey identifier is unavailable');
      return path ? encodeURIComponent(value) : value;
    });
  const url = (path: string) => {
    const expanded = resolve(path, true);
    if (!safeStepPath(expanded)) throw new Error('Resolved path is outside the approved boundary');
    const target = new URL(expanded, base);
    if (target.origin !== base.origin || target.username || target.password)
      throw new Error('Resolved origin is not approved');
    return target;
  };
  const pageFor = async () => {
    let entry = actors.get(actor);
    if (!entry) {
      const dir = join(root, safePart(run.id), safePart(scenario.id), safePart(actor));
      await mkdir(dir, { recursive: true });
      entry = await openGuardedPage(browser, prepared?.accounts ? new Set([base.origin]) : origins, {
        viewport: { width: 1280, height: 720 },
        // Keep only masked review frames when staff accounts may be present.
        recordVideo: prepared?.accounts ? undefined : { dir, size: { width: 1280, height: 720 } }
      });
      actors.set(actor, entry);
    }
    return entry.page;
  };
  const snapshot = (): ScenarioResult => ({
    scenario_id: scenario.id,
    status: stopped ? status : 'running',
    message: stopped ? message : 'Executing the approved journey',
    duration_ms: Date.now() - started,
    artifacts: [...artifacts],
    ...screens.snapshot(),
    ...(notes.length ? { ux_notes: [...notes] } : {}),
    step_results: [...records]
  });
  const checkpoint = async () => {
    for (const entry of actors.values())
      if (entry.violation()) throw new Error('The target attempted an unsupported browser request');
    if (progress) await progress(snapshot());
  };
  async function waitPath(page: Page, step: Step, capture: boolean) {
    const target = resolve(step.path!, true),
      deadline = Date.now() + TIMEOUT;
    while (Date.now() < deadline) {
      combined.throwIfAborted();
      const current = new URL(page.url());
      // A redirect can carry a return destination. Only the pathname is
      // asserted. Capturing a new record still requires a bare, unambiguous URL.
      if (!capture && current.origin === base.origin && current.pathname === target) return;
      if (capture && current.origin === base.origin && !current.search && !current.hash) {
        const id = current.pathname.slice(target.length);
        if (
          current.pathname.startsWith(target) &&
          current.href !== precedingURLs.get(actor) &&
          identifier.test(id)
        ) {
          bindings.set(step.save_as!, id);
          return;
        }
      }
      await page.waitForTimeout(100);
    }
    throw new Failed(
      capture
        ? 'The created record URL did not match the approved prefix'
        : 'The page did not reach the approved path'
    );
  }
  async function readAPI(page: Page, step: Step): Promise<unknown> {
    const target = url(step.path!);
    if (new URL(page.url()).origin !== base.origin)
      throw new Error('Navigate the current actor to the app before reading saved values');
    // Use the browser's own cookie and security rules, including Secure cookies on loopback.
    const response = await page.evaluate(
      async ({ href, timeout, statusOnly }) => {
        const response = await fetch(href, {
          method: 'GET',
          credentials: 'same-origin',
          redirect: 'error',
          cache: 'no-store',
          signal: AbortSignal.timeout(timeout)
        });
        if (statusOnly || !response.ok || !response.headers.get('content-type')?.includes('json')) {
          await response.body?.cancel();
          return { ok: false, raw: '', status: response.status };
        }
        if (Number(response.headers.get('content-length') ?? 0) > 65536) {
          await response.body?.cancel();
          throw new Error('JSON response exceeds the read budget');
        }
        const reader = response.body!.getReader();
        const decoder = new TextDecoder();
        let raw = '',
          bytes = 0;
        try {
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            bytes += chunk.value.byteLength;
            if (bytes > 65536) throw new Error('JSON response exceeds the read budget');
            raw += decoder.decode(chunk.value, { stream: true });
          }
          return { ok: true, raw: raw + decoder.decode(), status: response.status };
        } finally {
          await reader.cancel();
        }
      },
      { href: target.href, timeout: TIMEOUT, statusOnly: step.action === 'assert_http_status' }
    );
    if (step.action === 'assert_http_status') {
      if (String(response.status) !== step.value)
        throw new Failed(`The request returned HTTP ${response.status} instead of ${step.value}`);
      return;
    }
    if (!response.ok)
      throw new Failed(`The approved JSON read was unsuccessful (HTTP ${response.status})`);
    const document = JSON.parse(
      response.raw,
      (_key, value: unknown, context?: { source?: string }) => {
        // Preserve the original decimal token before JSON.parse rounds it to a double.
        if (typeof value === 'number') {
          if (!context?.source)
            throw new Error('Exact JSON numbers require the supported Node runtime');
          return context.source;
        }
        return value;
      }
    );
    return pointer(document, step.json_pointer!, step.action === 'assert_json_count');
  }
  for (const [index, step] of scenario.steps.entries()) {
    if (step.action === 'cleanup_fixture') break;
    if (stopped) {
      records.push({
        index,
        action: step.action,
        status: 'not_run',
        duration_ms: 0,
        message: 'An earlier required step did not pass'
      });
      continue;
    }
    const begin = Date.now();
    try {
      combined.throwIfAborted();
      if (step.action === 'phase') {
        // Record the stage marker before publishing progress so it appears active.
      } else if (step.action === 'use_actor') {
        actor = step.value!;
      } else if (step.action === 'prepare_fixture') {
        fixture = new RunFixture(prepared!, run.id, base.origin, run.project_id);
        Object.assign(secrets, await fixture.prepare(combined));
        for (const [key, value] of fixture.ids) bindings.set(key, value);
      } else if (step.action === 'advance_fixture') {
        await fixture!.advance(step.value!, combined);
      } else if (step.action==='assert_fixture_count') {
        const actual=await fixture!.count(step.path!,combined);
        if (String(actual)!==step.value)
          throw new Failed(`Expected ${step.value} temporary records, found ${actual}`);
      } else {
        const page = await pageFor();
        let row: Locator | undefined;
        if (step.locator?.within_account) {
          const email = secrets[accountRef(step.locator.within_account) + '_EMAIL'];
          if (!prepared?.accounts || !email) throw new Error('Account is unavailable');
          row = page.getByRole('row').filter({ has: page.getByText(email,{exact:true}).filter({visible:true}) });
          try {
            await row.waitFor({state:'visible',timeout:TIMEOUT});
          } catch {
            throw new Failed('Expected one visible row for the temporary account');
          }
        }
        let target = step.test_id || step.locator ? stepLocator(page, step, row) : undefined;
        // Keep automatic retries inside the simulated outage through the
        // outcome assertions. Restore normal traffic on deliberate interaction.
        if (['navigate', 'click', 'fill', 'select_option', 'assert_print'].includes(step.action))
          actors.get(actor)!.restoreNetwork();
        switch (step.action) {
          case 'navigate':
            precedingURLs.set(actor, page.url());
            await page.goto(url(step.path!).href, {
              waitUntil: 'networkidle',
              timeout: TIMEOUT
            });
            break;
          case 'capture_id':
            await waitPath(page, step, true);
            break;
          case 'assert_link_path': {
            const expected = url(step.path!).href;
            const links = page.getByRole('link').filter({ visible: true });
            const deadline = Date.now() + TIMEOUT;
            while (true) {
              combined.throwIfAborted();
              const count = await links.evaluateAll((elements, href) =>
                elements.filter(element => element instanceof HTMLAnchorElement && element.href === href).length, expected);
              if (count === 1) break;
              if (Date.now() >= deadline) throw new Failed('Expected one visible link to the approved destination');
              await page.waitForTimeout(100);
            }
            break;
          }
          case 'assert_path': {
            const failure = actors.get(actor)!.simulatedFailure;
            if (scenario.steps[index - 1]?.action === 'click_with_failure' &&
                failure && failure.startPath === resolve(step.path!, true)) {
              // A point-in-time match can race the app's error handler or
              // miss a redirect back to the starting page. Observe from
              // before the click through the post-failure window.
              await page.waitForTimeout(2000);
              if (failure.leftPage) throw new Failed('The app left the expected page during the simulated failure');
            }
            await waitPath(page, step, false);
            break;
          }
          case 'fill':
            if (prepared?.accounts && step.secret_env?.endsWith('_PASSWORD'))
              target = target!.and(page.locator('input[type=password i]'));
            await target!.fill(step.secret_env ? secrets[step.secret_env]! : resolve(step.value!), {
              timeout: TIMEOUT
            });
            break;
          case 'click':
            precedingURLs.set(actor, page.url());
            await target!.click({ timeout: TIMEOUT });
            break;
          case 'click_with_failure': {
            precedingURLs.set(actor, page.url());
            const fault = actors.get(actor)!.simulateFailure(url(step.path!), step.value === '503' ? '503' : 'network');
            await target!.click({ timeout: TIMEOUT });
            const deadline = Date.now() + TIMEOUT;
            while (!fault.intercepted && Date.now() < deadline) {
              combined.throwIfAborted();
              if (actors.get(actor)!.violation()) throw new Error('Unexpected request in simulation');
              await page.waitForTimeout(50);
            }
            if (!fault.intercepted) throw new Failed('The control did not make the expected request');
            break;
          }
          case 'assert_print': {
            // Observe the browser API without opening a print dialog or
            // sending a document to a printer.
            const observer = await page.evaluateHandle(() => {
              const observation = { original: window.print, called: false };
              window.print = () => { observation.called = true; };
              return observation;
            });
            try {
              await target!.click({ timeout: TIMEOUT });
              await page.waitForFunction(handle => handle.called, observer, { timeout: TIMEOUT });
            } catch {
              throw new Failed('The control did not request printing on this page');
            } finally {
              await observer.evaluate(handle => { window.print = handle.original; }).catch(() => {});
              await observer.dispose();
            }
            break;
          }
          case 'select_option':
            await target!.selectOption(step.value!, { timeout: TIMEOUT });
            break;
          case 'assert_visible':
            try {
              await target!.waitFor({ state: 'visible', timeout: TIMEOUT });
            } catch {
              throw new Failed('Expected control was not visible');
            }
            break;
          case 'assert_absent':
            try {
              await target!.waitFor({ state: 'hidden', timeout: TIMEOUT });
              if (row && !(await row.isVisible())) throw new Error('Account row disappeared');
            } catch {
              throw new Failed('A forbidden control remained visible');
            }
            break;
          case 'assert_input_limit':
          case 'assert_option_unavailable':
          case 'assert_control_state': {
            const deadline = Date.now() + TIMEOUT;
            while (!await matchesControlState(target!, step)) {
              combined.throwIfAborted();
              if (Date.now() >= deadline)
                throw new Failed(step.action === 'assert_input_limit'
                  ? `Expected an editable field limited to ${step.value} characters`
                  : step.action === 'assert_option_unavailable'
                  ? 'Expected a loaded select with the specified option unavailable'
                  : `Expected one visible control to be ${step.value}`);
              await page.waitForTimeout(100);
            }
            break;
          }
          case 'assert_invalid': {
            const invalid = page.locator('input:invalid, select:invalid, textarea:invalid, [aria-invalid="true" i]');
            try {
              await target!.waitFor({ state: 'visible', timeout: TIMEOUT });
              await target!.and(invalid).waitFor({ state: 'visible', timeout: TIMEOUT });
            } catch {
              throw new Failed('The field was not visibly marked invalid');
            }
            break;
          }
          case 'assert_text_count': {
            if (page.url() === 'about:blank') throw new Failed('Open the page before counting text');
            const matches = page.getByText(step.locator!.label!, { exact: true }).filter({ visible: true });
            const deadline = Date.now() + TIMEOUT;
            while (true) {
              combined.throwIfAborted();
              const count = await matches.count();
              if (String(count) === step.value) break;
              if (Date.now() >= deadline)
                throw new Failed(`Expected ${step.value} visible matches, found ${count}`);
              await page.waitForTimeout(100);
            }
            break;
          }
          case 'assert_page_text_absent': {
            if (page.url() === 'about:blank') throw new Failed('Open the page before checking for absent text');
            const messages = page.getByText(step.value!, { exact: true }).filter({ visible: true });
            try {
              await messages.first().waitFor({ state: 'hidden', timeout: TIMEOUT });
            } catch {
              throw new Failed('The excluded text remained visible');
            }
            break;
          }
          case 'assert_metric': {
            // Same values often appear under several labels. Never accept a
            // matching number from a different card or a navigation link.
            const labels = page.getByText(step.locator!.label!, { exact: true }).filter({ visible: true });
            const deadline = Date.now() + TIMEOUT;
            while (true) {
              combined.throwIfAborted();
              const matched = await labels.evaluateAll((nodes, expected) => {
                const pairs = nodes.filter(el => !el.closest('nav, a, button, [role=link], [role=button]') &&
                  el.nextElementSibling instanceof HTMLElement);
                if (pairs.length !== 1) return false;
                const value = pairs[0].nextElementSibling as HTMLElement;
                return value.getClientRects().length > 0 && getComputedStyle(value).visibility === 'visible' &&
                  value.innerText.replace(/\s+/g, ' ').trim() === expected;
              }, step.value!.replace(/\s+/g, ' ').trim());
              if (matched) break;
              if (Date.now() >= deadline) throw new Failed('The labeled summary did not show the expected value');
              await page.waitForTimeout(100);
            }
            break;
          }
          case 'assert_page_text':
          case 'assert_alert':
          case 'assert_text': {
            const alert = step.action === 'assert_alert';
            const message = step.action === 'assert_page_text';
            const subject = message ? page.getByText(step.value!, { exact: true }).filter({ visible: true })
              : alert ? alertMessage(page, step.value!) : target!;
            // Text selectors also see hidden descendants. Require the rendered
            // text to match, retaining the alert selector's whitespace rules.
            const text = (value: string) => alert || message ? value.replace(/\s+/g, ' ').trim() : value;
            const expected = text(step.value!);
            let matched = false;
            const deadline = Date.now() + TIMEOUT;
            while (Date.now() < deadline) {
              combined.throwIfAborted();
              try {
                matched = text(await subject.innerText({ timeout: 500 })) === expected;
                if (matched) break;
              } catch {}
              await page.waitForTimeout(100);
            }
            if (!matched)
              throw new Failed(alert ? 'Expected one visible alert with the exact message' : 'Text did not match the approved expected value');
            break;
          }
          case 'assert_http_status':
            await readAPI(page, step);
            break;
          case 'capture_json': {
            const value = await readAPI(page, step);
            if (typeof value !== 'string' || !identifier.test(value))
              throw new Failed('The captured identifier is invalid');
            bindings.set(step.save_as!, value);
            break;
          }
          case 'remember_revision':
          case 'assert_revision_unchanged': {
            const revision = await readAPI(page, step);
            if (typeof revision !== 'string' || !revision.trim() || revision.length > 128)
              throw new Failed('Expected a record version or update timestamp');
            const key = JSON.stringify([actor, step.path, step.json_pointer]);
            if (step.action === 'remember_revision') revisions.set(key, revision);
            else {
              if (revisions.get(key) !== revision) throw new Failed('The record version changed');
              revisions.delete(key);
            }
            break;
          }
          case 'assert_json_count':
          case 'assert_json':
          case 'assert_json_number': {
            const value = await readAPI(page, step),
              expected = step.value_ref ? bindings.get(step.value_ref) : step.value;
            let equal = false;
            try {
              equal =
                step.action === 'assert_json_number'
                  ? decimal(value) === decimal(expected)
                  : String(value) === expected;
            } catch {
              throw new Failed('The saved JSON field is not a valid decimal amount');
            }
            if (!equal)
              throw new Failed('The saved JSON value did not match the approved expectation');
            break;
          }
        }
      }
      for (const entry of actors.values())
        if (entry.violation()) throw new Error('Target boundary violation');
      records.push({
        index,
        action: step.action,
        status: 'passed',
        duration_ms: Date.now() - begin
      });
      if (step.action === 'phase' || step.action === 'prepare_fixture') await checkpoint();
    } catch (error) {
      stopped = true;
      status = !combined.aborted && error instanceof Failed ? 'failed' : 'error';
      message = combined.aborted
        ? 'Journey interrupted or timed out'
        : error instanceof Failed
          ? error.message
          : 'Journey action could not complete';
      if (records.at(-1)?.index === index) records.pop();
      records.push({
        index,
        action: step.action,
        status: status as 'failed' | 'error',
        duration_ms: Date.now() - begin,
        message
      });
    }
    const page = actors.get(actor)?.page;
    const record = records.at(-1);
    if (page && record && !combined.aborted && (record.status === 'passed' || record.status === 'failed')) {
      await reviewErrors(page, step.action, index, notes);
      await screens.observe(page, scenario.steps, record, secrets);
    }
  }
  // Finish every actor's media before removing owned application data.
  combined.removeEventListener('abort', stop);
  for (const [name, entry] of actors) {
    const dir = join(root, safePart(run.id), safePart(scenario.id), safePart(name));
    const video = entry.page.video();
    try {
      if (!entry.page.isClosed() && !prepared?.accounts) {
        const path = join(dir, 'final.png');
        await entry.page.screenshot({ path, timeout: 3000 });
        artifacts.push({
          kind: 'screenshot',
          actor: name,
          path: relative(root, path).split(sep).join('/')
        });
      }
    } catch {}
    await entry.context.close().catch(() => {});
    if (video)
      try {
        const path = join(dir, 'session.webm');
        await rename(await video.path(), path);
        artifacts.push({
          kind: 'video',
          actor: name,
          path: relative(root, path).split(sep).join('/')
        });
      } catch {}
  }
  const cleanup = scenario.steps.at(-1);
  if (cleanup?.action === 'cleanup_fixture') {
    const begin = Date.now();
    try {
      await fixture?.cleanup();
      records.push({
        index: scenario.steps.length - 1,
        action: 'cleanup_fixture',
        status: 'passed',
        duration_ms: Date.now() - begin
      });
    } catch {
      status = 'error';
      message = 'Test-data cleanup failed; operator attention is required';
      records.push({
        index: scenario.steps.length - 1,
        action: 'cleanup_fixture',
        status: 'error',
        duration_ms: Date.now() - begin,
        message
      });
    }
  }
  const result: ScenarioResult = {
    scenario_id: scenario.id,
    status,
    message,
    duration_ms: Date.now() - started,
    artifacts,
    ...screens.snapshot(),
    ...(notes.length ? { ux_notes: notes } : {}),
    step_results: records
  };
  if (progress) await progress(result).catch(() => {});
  return result;
}
