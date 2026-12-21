import type { Browser, Page } from 'playwright';
import { openGuardedPage } from './browser-context.js';
import { executeSteps } from './execute.js';
import { parseScenario, parseLocator, validateBaseUrl, type Scenario, type ElementLocator } from './contract.js';
import { stepLocator } from './locator.js';

export type DiscoveryInput = { base_url: string; start_path: string; max_pages: number; setup_scenario?: Scenario };
export type PageObservation = {
  path: string;
  title: string;
  headings: string[];
  elements: { test_id: string; tag: string; role: string; label: string; text: string; input_type: string; required?: boolean; locator?: ElementLocator }[];
  links: { path: string; text: string }[];
  truncated: boolean;
};
export type DiscoveryResult = { pages: PageObservation[]; limited: boolean; warnings: string[]; test_account_configured: boolean };

// Only fixed descriptions may leave the worker. Playwright errors can contain
// account values, HTML, and private URLs.
export class AccessSetupError extends Error {}

async function runSetup(page: Page, setup: Scenario, base: URL, signal: AbortSignal) {
  const [screen, identifier, password, submit, success] = setup.steps;
  if (setup.steps.length !== 5 || screen.action !== 'navigate' || identifier.secret_env !== 'QA_TEST_EMAIL' ||
      password.secret_env !== 'QA_TEST_PASSWORD' || submit.action !== 'click' || success.action !== 'assert_visible') {
    await executeSteps(page, setup, base, signal);
    return;
  }
  const instructions = [
    'The sign-in page could not open. Check the page path and whether the test app is running.',
    'The account field could not be filled. Check its label on the sign-in page.',
    'The password field could not be filled. Check its label and input type.',
    'The sign-in button could not be clicked. Check its name and whether the form is ready.',
    'The signed-in page did not appear. Check the test account and the control used to confirm sign-in.',
  ];
  for (const [index, step] of setup.steps.entries()) {
    try {
      if (step === identifier || step === password) {
        if (new URL(page.url()).origin !== base.origin) throw new AccessSetupError('The sign-in form opened on a different site. Use a same-site test login.');
        const field = stepLocator(page, step);
        const type = await field.evaluate(el => el instanceof HTMLInputElement ? el.type : '', undefined, { timeout: 8000 });
        if (step === password ? type !== 'password' : !['email','text','tel'].includes(type)) {
          throw new AccessSetupError(instructions[index]);
        }
      }
      if (step === submit && await stepLocator(page, success).isVisible()) {
        throw new AccessSetupError('The confirmation is already visible before sign-in. Choose a heading, link or button only visible after signing in.');
      }
      await executeSteps(page, { id: setup.id, steps: [step] }, base, signal);
    } catch (error) {
      if (error instanceof AccessSetupError) throw error;
      throw new AccessSetupError(instructions[index]);
    }
  }
}

export function safeDiscoveryPath(path: string): boolean {
  return path.startsWith('/') && !path.startsWith('//') && path.length <= 2048 && !/[?#\\\u0000-\u0020]/.test(path) && !path.includes('..');
}

// Only approved setup steps may interact. Exploration follows ordinary same-origin
// links and blocks writes, but GET endpoints can still have application side effects.
export async function discover(browser: Browser, input: DiscoveryInput, origins: Set<string>, signal: AbortSignal): Promise<DiscoveryResult> {
  const base = validateBaseUrl(input.base_url, origins);
  if (!safeDiscoveryPath(input.start_path) || !Number.isInteger(input.max_pages) || input.max_pages < 1 || input.max_pages > 5) throw new Error('Invalid discovery scope');
  const setup = input.setup_scenario ? parseScenario(input.setup_scenario) : undefined;
  if(setup?.steps.some(step=>!['navigate','fill','click','assert_text','assert_visible'].includes(step.action))) throw new Error('Choose a dedicated browser sign-in check instead of a complete journey');
  const secrets = [...new Set(setup?.steps.flatMap(step => step.secret_env ? [process.env[step.secret_env]] : []) ?? [])];
  if (secrets.some(secret => !secret)) throw new AccessSetupError('A required test account secret is unavailable. Ask an engineer to configure the test account on the browser worker.');
  signal.throwIfAborted();
  const guarded = await openGuardedPage(browser, origins, { viewport: { width: 1280, height: 720 } });
  const { page, context } = guarded;
  const deadline = AbortSignal.timeout(60000);
  const combined = AbortSignal.any([signal, deadline]);
  const stop = () => { void context.close().catch(() => {}); };
  combined.addEventListener('abort', stop, { once: true });
  try {
    combined.throwIfAborted();
    if (setup) await runSetup(page, setup, base, combined);
    if (guarded.violation()) throw new Error(guarded.violation());
    guarded.restrictToReads();
    const queue = [input.start_path];
    const queued = new Set(queue), visited = new Set<string>();
    const pages: PageObservation[] = [];
    const warnings = new Set<string>();
    let limited = false;
    while (queue.length && pages.length < input.max_pages) {
      combined.throwIfAborted();
      const path = queue.shift()!;
      if (visited.has(path)) continue;
      visited.add(path);
      const response = await page.goto(new URL(path, base).href, { waitUntil: 'networkidle', timeout: 10000 });
      if (guarded.violation()) throw new Error(guarded.violation());
      if (!response?.ok()) throw new Error('Discovery page returned an unsuccessful response');
      const actual = new URL(page.url());
      if (actual.origin !== base.origin || !safeDiscoveryPath(actual.pathname) || actual.search || actual.hash) throw new Error('Discovery navigation left its page scope');
      if (actual.pathname !== path && visited.has(actual.pathname)) continue;
      visited.add(actual.pathname);
      const observation = await page.evaluate(() => {
        const candidates = [...document.querySelectorAll('[data-testid],button,input,select,textarea,a,[role],h1,h2,h3,h4,h5,h6')].filter(element => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden');
        const headings = [...document.querySelectorAll('h1,h2,h3')].filter(element => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden');
        const anchors = [...document.querySelectorAll<HTMLAnchorElement>('a[href]')].filter(element => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden');
        return {
          path: location.pathname,
          title: document.title.replace(/\s+/g, ' ').trim().slice(0, 200),
          headings: headings.slice(0, 20).map(element => ((element as HTMLElement).innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)),
          elements: candidates.slice(0, 80).map(element => {
            const label = (element.getAttribute('aria-label') ?? (element as HTMLInputElement).labels?.[0]?.textContent ?? '').replace(/\s+/g, ' ').trim();
            const labelledBy = (element.getAttribute('aria-labelledby') ?? '').split(/\s+/).map(id => document.getElementById(id)?.textContent ?? '').join(' ').replace(/\s+/g, ' ').trim();
            const type = element.getAttribute('type') ?? 'text';
            const implicitRole = element.tagName === 'BUTTON' ? 'button' : element.tagName === 'A' && element.hasAttribute('href') ? 'link' : /^H[1-6]$/.test(element.tagName) ? 'heading' : element.tagName === 'TEXTAREA' ? 'textbox' : element.tagName === 'SELECT' ? 'combobox' : element.tagName === 'INPUT' ? ({ checkbox: 'checkbox', radio: 'radio', number: 'spinbutton', search: 'searchbox', text: 'textbox', email: 'textbox', tel: 'textbox', url: 'textbox', submit: 'button', button: 'button' }[type] ?? '') : '';
            const role = element.getAttribute('role') ?? implicitRole;
            const name = labelledBy || label || (['INPUT', 'TEXTAREA', 'SELECT'].includes(element.tagName) ? '' : (element as HTMLElement).innerText ?? '');
            return {
            test_id: (element.getAttribute('data-testid') ?? '').slice(0, 200),
            tag: element.tagName.toLowerCase(),
            role: role.slice(0, 100),
            label: label.slice(0, 200),
            locator: label ? { label } : { role, name: name.replace(/\s+/g, ' ').trim() },
            // Never collect input values, hidden fields, cookies or browser storage.
            text: ['INPUT', 'TEXTAREA', 'SELECT'].includes(element.tagName) ? '' : ((element as HTMLElement).innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 300),
            input_type: element.tagName === 'INPUT' ? (element.getAttribute('type') ?? 'text').slice(0, 50) : '',
            required: element.hasAttribute('required') || element.getAttribute('aria-required') === 'true',
          }; }),
          links: anchors.slice(0, 80).map(a => ({ path: a.href, text: a.innerText.replace(/\s+/g, ' ').trim().slice(0, 300) })),
          truncated: candidates.length > 80 || headings.length > 20 || anchors.length > 80 || document.title.length > 200 ||
            candidates.some(element => (element as HTMLElement).innerText?.length > 300 || (element.getAttribute('aria-label')?.length ?? 0) > 200 || (element.getAttribute('data-testid')?.length ?? 0) > 200) ||
            headings.some(element => (element as HTMLElement).innerText?.length > 300),
        };
      });
      // DOM names are candidates only. Playwright confirms the accessible target
      // resolves uniquely to the original observed element before it is shared.
      for (const [index, element] of observation.elements.entries()) {
        let verified: ElementLocator | undefined;
        try {
          const locator = parseLocator(element.locator);
          const target = stepLocator(page, { locator });
          if (await target.count() === 1 && await target.evaluate((node, position) => {
            const nodes = [...document.querySelectorAll('[data-testid],button,input,select,textarea,a,[role],h1,h2,h3,h4,h5,h6')].filter(item => item.getClientRects().length > 0 && getComputedStyle(item).visibility !== 'hidden');
            return nodes[position] === node;
          }, index)) verified = locator;
        } catch { /* Unnamed, unsupported or ambiguous controls need more context. */ }
        Object.assign(element, { locator: verified });
      }
      const links: PageObservation['links'] = [];
      for (const link of observation.links) {
        const url = new URL(link.path, base);
        if (url.origin !== base.origin || url.search || url.hash || !safeDiscoveryPath(url.pathname) || /(?:logout|signout|sign-out|delete|remove|destroy|unsubscribe)/i.test(url.pathname)) {
          warnings.add('External, parameterized, fragment, or potentially state-changing links were not followed.'); continue;
        }
        links.push({ path: url.pathname, text: link.text });
        if (!queued.has(url.pathname)) { queued.add(url.pathname); queue.push(url.pathname); }
      }
      observation.links = links;
      const redact = (value: string) => secrets.reduce<string>((text, secret) => secret ? text.split(secret).join('[redacted]') : text, value);
      const sanitized: PageObservation = {
        ...observation,
        path: redact(observation.path),
        title: redact(observation.title).slice(0, 200),
        headings: observation.headings.map(text => redact(text).slice(0, 300)),
        elements: observation.elements.map(element => ({
          ...(element.locator && !secrets.some(secret => JSON.stringify(element.locator).includes(secret!)) ? { locator: element.locator as ElementLocator } : {}),
          test_id: redact(element.test_id).slice(0, 200), tag: redact(element.tag).slice(0, 100), role: redact(element.role).slice(0, 100),
          text: redact(element.text).slice(0, 300), label: redact(element.label).slice(0, 200), input_type: redact(element.input_type).slice(0, 50),
          ...(element.required ? { required: true } : {}),
        })),
        links: observation.links.map(link => ({ path: redact(link.path), text: redact(link.text).slice(0, 300) })),
      };
      if (Buffer.byteLength(JSON.stringify([...pages, sanitized]), 'utf8') > 40000) {
        limited = true; warnings.add('The discovery content budget was reached; remaining observations were omitted.'); break;
      }
      pages.push(sanitized);
      if (sanitized.truncated) { limited = true; warnings.add('A page exceeded the element or text limits; observations are partial.'); }
    }
    if (queue.some(path => !visited.has(path))) { limited = true; warnings.add('The page limit was reached; additional linked pages were not visited.'); }
    if (!pages.length) throw new Error('Discovery did not produce a page observation');
    if (guarded.violation()) throw new Error(guarded.violation());
    // Account availability is distinct from permission to use it on this site.
    return { pages, limited, warnings: [...warnings], test_account_configured: Boolean(process.env.QA_TEST_EMAIL && process.env.QA_TEST_PASSWORD) };
  } finally {
    combined.removeEventListener('abort', stop);
    await context.close().catch(() => {});
    if (guarded.violation()) throw new Error(guarded.violation());
  }
}

export type DiscoveryClaim = {
  discovery: DiscoveryInput & { id: string };
  lease_token: string;
};

export function parseDiscoveryClaim(value: unknown): DiscoveryClaim {
  if (!value || typeof value !== 'object') throw new Error('Invalid discovery claim');
  const claim = value as Record<string, unknown>;
  if (!claim.discovery || typeof claim.discovery !== 'object' || typeof claim.lease_token !== 'string' || !claim.lease_token) throw new Error('Invalid discovery claim');
  const job = claim.discovery as Record<string, unknown>;
  if (typeof job.id !== 'string' || !job.id || typeof job.base_url !== 'string' || typeof job.start_path !== 'string' || !safeDiscoveryPath(job.start_path) || typeof job.max_pages !== 'number' || !Number.isInteger(job.max_pages) || job.max_pages < 1 || job.max_pages > 5) throw new Error('Invalid discovery scope');
  let setup: Scenario | undefined;
  if (job.setup_scenario !== undefined && job.setup_scenario !== null) {
    if (typeof job.setup_scenario !== 'object' || (job.setup_scenario as Record<string, unknown>).approved !== true) throw new Error('Unapproved discovery setup');
    setup = parseScenario(job.setup_scenario);
  }
  return { discovery: { id: job.id, base_url: job.base_url, start_path: job.start_path, max_pages: job.max_pages, setup_scenario: setup }, lease_token: claim.lease_token };
}
