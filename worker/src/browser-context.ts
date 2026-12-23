import type { Browser, BrowserContextOptions, Page } from 'playwright';

function allowedRequest(value: string, origins: Set<string>): boolean {
  try {
    const url = new URL(value);
    if (url.protocol === 'data:' || url.protocol === 'blob:') return true;
    return ['http:', 'https:'].includes(url.protocol) && origins.has(url.origin) && !url.username && !url.password;
  } catch { return false; }
}

// Test execution and discovery must enforce the same boundary, including native redirects.
export async function openGuardedPage(browser: Browser, origins: Set<string>, options: BrowserContextOptions = {}) {
  const context = await browser.newContext({ ...options, serviceWorkers: 'block' });
  let page: Page;
  let forbidden = false, socketAttempt = false, popupAttempt = false, frameAttempt = false, writeAttempt = false;
  let readsOnly = false;
  let simulated: { target: URL; kind: 'network' | '503'; intercepted: boolean; startPath: string; leftPage: boolean } | undefined;
  let unexpectedWrite = false;
  const permits = (url: string, method: string) => {
    if (!allowedRequest(url, origins)) { forbidden = true; return false; }
    if (readsOnly && !['GET', 'HEAD', 'OPTIONS'].includes(method)) { writeAttempt = true; return false; }
    return true;
  };
  try {
    await context.routeWebSocket(/.*/, async socket => { socketAttempt = true; await socket.close(); });
    page = await context.newPage();
    context.on('page', opened => {
      if (opened !== page) { popupAttempt = true; void opened.close().catch(() => {}); }
    });
    await context.route('**/*', async route => {
      if (!permits(route.request().url(), route.request().method())) {
        await route.abort('blockedbyclient').catch(() => {}); return;
      }
      try {
        const frame = route.request().frame();
        if (frame.page() !== page) { popupAttempt = true; await route.abort('blockedbyclient'); return; }
        if (frame !== page.mainFrame()) { frameAttempt = true; await route.abort('blockedbyclient'); return; }
      } catch {
        popupAttempt = true; await route.abort('blockedbyclient').catch(() => {}); return;
      }
      // Apply faults only after all the normal request and frame checks.
      // An unexpected write must never reach the app during a simulation.
      if (simulated) {
        const request = route.request(), url = new URL(request.url()), fault = simulated;
        if (url.origin === fault.target.origin && url.pathname === fault.target.pathname &&
            ['fetch', 'xhr'].includes(request.resourceType())) {
          try {
            if (fault.kind === 'network') await route.abort('failed');
            else await route.fulfill({ status: 503, contentType: 'application/json', body: '{}' });
            fault.intercepted = true;
          } catch { /* A cancelled request cannot prove the simulation. */ }
          return;
        }
        if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method())) {
          unexpectedWrite = true;
          await route.abort('blockedbyclient').catch(() => {});
          return;
        }
      }
      await route.continue().catch(() => {});
    });
    const cdp = await context.newCDPSession(page);
    cdp.on('Fetch.requestPaused', ({ requestId, request }: { requestId: string; request: { url: string; method: string } }) => {
      if (permits(request.url, request.method)) {
        void cdp.send('Fetch.continueRequest', { requestId }).catch(() => {});
      } else {
        void cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => {});
      }
    });
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    page.on('framenavigated', frame => {
      if (frame !== page.mainFrame()) return;
      try {
        const url = new URL(frame.url());
        if (simulated && (url.origin !== simulated.target.origin || url.pathname !== simulated.startPath))
          simulated.leftPage = true;
        if (frame.url() === 'about:blank') return;
        if (['http:', 'https:'].includes(url.protocol) && origins.has(url.origin) && !url.username && !url.password) return;
      } catch { /* An unparsable document URL cannot be inside the boundary. */ }
      forbidden = true; void page.close().catch(() => {});
    });
    return {
      context, page,
      restrictToReads() { readsOnly = true; },
      simulateFailure(target: URL, kind: 'network' | '503') {
        const start = new URL(page.url());
        if (start.origin !== target.origin || !origins.has(target.origin)) throw new Error('Unexpected simulation origin');
        simulated = { target, kind, intercepted: false, startPath: start.pathname, leftPage: false };
        return simulated;
      },
      get simulatedFailure() { return simulated; },
      restoreNetwork() { simulated = undefined; },
      violation(): string {
        if (forbidden) return 'Target requested an origin outside the worker allowlist';
        if (socketAttempt) return 'Target attempted a WebSocket connection, unsupported in this pilot';
        if (popupAttempt) return 'Target attempted a popup, unsupported in this pilot';
        if (frameAttempt) return 'Target attempted an iframe request, unsupported in this pilot';
        if (writeAttempt) return 'Discovery blocked a non-read request after approved setup';
        if (unexpectedWrite) return 'A different write was blocked during failure simulation';
        return '';
      },
    };
  } catch (error) {
    await context.close().catch(() => {});
    throw error;
  }
}
