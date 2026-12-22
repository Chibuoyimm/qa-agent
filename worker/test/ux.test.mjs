import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { parseClaim, parseScenario } from '../src/contract.ts';
import { executeScenario } from '../src/execute.ts';
import { classifyError, reviewErrors } from '../src/ux.ts';

test('technical copy yields only a rule, step and an observed length when known', () => {
  assert.deepEqual(classifyError('Too big: expected string to have <=128 characters', 5),
    { step: 5, kind: 'technical_max_length', limit: 128 });
  assert.deepEqual(classifyError(' Too small: expected string  to have >=9 characters ', 2),
    { step: 2, kind: 'technical_min_length', limit: 9 });
  for (const [message, kind] of [
    ['Invalid input: expected string, received undefined', 'technical_type'],
    ['Expected number, received null', 'technical_type'],
    ['TypeError: Cannot read properties of undefined (reading "private")', 'exception'],
    ['Cannot read properties of null (reading "private")', 'exception'],
    ['[object Object]', 'raw_error'],
    ['Traceback (most recent call last): private', 'exception'],
    ['SQLSTATE[23505] private', 'exception'],
    ['{"detail":[{"input":"private"}]}', 'raw_error']
  ]) assert.deepEqual(classifyError(message, 7), { step: 7, kind });
  for (const message of [
    'Use at least 8 characters.', 'Use 128 characters or fewer.', 'Invalid authentication credentials.',
    'Enter a valid email address.', 'Something went wrong. Reference 987', 'Expected a number.',
    'Too big: expected string to have <=1234567 characters', 'Too big: expected string to have <=0 characters',
    'See an example of TypeError: Cannot read properties', '{"amount":100}', '{invalid JSON}'
  ]) assert.equal(classifyError(message, 3), undefined, message);
});

test('visible error copy is advisory for both browser checks and journeys, even without an exact copy assertion', async t => {
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(`
      <input data-testid="name" aria-invalid="false" aria-errormessage="error">
      <button data-testid="submit" onclick="showError()">Save</button>
      <div role="alert" hidden>TypeError: hidden</div>
      <div role="alert" style="opacity:0">ReferenceError: invisible</div>
      <p>Too big: expected string to have &lt;=25 characters</p>
      <div id="error" data-testid="error" hidden>
        ${req.url === '/type' ? 'Expected string, received null' : 'Too big: expected string to have &lt;=42 characters'}
      </div>
      <script>function showError() {
        document.querySelector('input').setAttribute('aria-invalid', 'true');
        const error = document.getElementById('error');
        if (location.pathname !== '/type') error.setAttribute('role', 'alert');
        error.hidden = false;
      }</script>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const root = await mkdtemp(join(tmpdir(), 'qa-ux-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const run = (id, steps, progress) => executeScenario(browser, { id, base_url: base }, parseScenario({ id, steps }),
    new Set([base]), root, new AbortController().signal, [], progress);
  const submit = { action: 'click', test_id: 'submit' };
  const invalid = { action: 'assert_invalid', test_id: 'name' };
  const visible = { action: 'assert_visible', test_id: 'error' };
  const open = { action: 'navigate', path: '/' };
  const published = [];
  const journey = await run('journey', [open, submit, invalid, visible, open], async state => { published.push(state); });
  assert.equal(journey.status, 'passed');
  assert.deepEqual(journey.review_screens.map(screen => screen.step), [1,4]);
  assert.deepEqual(published.at(-1).review_screens, journey.review_screens);
  assert.deepEqual(journey.ux_notes, [{ step: 2, kind: 'technical_max_length', limit: 42 }]);
  assert.deepEqual(published.at(-1).ux_notes, journey.ux_notes);
  const classic = await run('classic', [{ ...open, path: '/type' }, submit, visible]);
  assert.equal(classic.status, 'passed');
  assert.deepEqual(classic.review_screens.map(screen => screen.step), [1,3]);
  assert.deepEqual(classic.ux_notes, [{ step: 2, kind: 'technical_type' }]);
  const ordinary = await run('healthy', [open, { action: 'assert_visible', test_id: 'submit' }]);
  assert.equal(ordinary.status, 'passed');
  assert.equal(ordinary.ux_notes, undefined);
  const missed = await run('failure', [open, submit, { action: 'assert_alert', value: 'Use 42 characters or fewer.' }, invalid]);
  assert.equal(missed.status, 'failed');
  assert.deepEqual(missed.review_screens.map(screen => screen.step), [1,3]);
  assert.equal(missed.step_results.at(-1).status, 'not_run');
  assert.deepEqual(missed.ux_notes, journey.ux_notes);
});

test('classic and multi-actor checks keep a masked return visit for the requested step', async t => {
  const server = createServer((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<button style="appearance:none;background:white;border:none" data-testid="go" onclick="this.textContent=\'Done\'">Continue</button><input value="private">');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const root = await mkdtemp(join(tmpdir(), 'qa-revisit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const visit = [{ action: 'navigate', path: '/' }, { action: 'click', test_id: 'go' }];
  const last = { action: 'assert_text', test_id: 'go', value: 'Done' };
  const actor = value => ({ action: 'use_actor', value });
  const { run } = parseClaim({ lease_token: 'lease', run: { id: 'recheck', base_url: base,
    priority_screen_steps: { classic: [3], journey: [2, 5] }, scenarios: [
      { id: 'classic', steps: [...visit, ...visit, last] },
      { id: 'journey', steps: [actor('buyer'), ...visit, actor('seller'), ...visit, last] },
    ] } });
  for (const sc of run.scenarios) {
    const result = await executeScenario(browser, run, sc, new Set([base]), root, new AbortController().signal);
    assert.equal(result.status, 'passed');
    const screens = result.review_screens;
    assert.deepEqual(screens.map(s => s.step), sc.id === 'classic' ? [1, 3, 5] : [2, 5, 7]);
    assert.equal(screens[0].sha256, screens[1].sha256);
    assert.notEqual(screens[1].sha256, screens[2].sha256);
  }
});

test('review deduplicates repeated alerts, limits noise and ignores closed pages', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const notes = [];
  await page.setContent('<div role="alert"><p>Oops</p><p>TypeError: private</p><p>Ref 732</p></div>' +
    '<p id="name-error">[object Object]</p><p data-testid="field-error">[object Object]</p>' +
    '<input id="email-error" value="Expected number, received null">' +
    '<div role="alert" style="width:0;height:0;overflow:hidden">Expected string, received undefined</div>');
  await reviewErrors(page, 'assert_visible', 2, notes);
  await reviewErrors(page, 'assert_alert', 3, notes);
  assert.deepEqual(notes, [{ step: 3, kind: 'exception' }, { step: 3, kind: 'raw_error' }]);
  await page.setContent(Array.from({ length: 12 }, (_, i) =>
    `<p role="alert">Too small: expected string to have &gt;=${i+1} characters</p>`).join(''));
  await reviewErrors(page, 'assert_invalid', 4, notes);
  assert.equal(notes.length, 8);
  await page.close();
  const closed = [];
  await reviewErrors(page, 'click', 5, closed);
  assert.deepEqual(closed, []);
});
