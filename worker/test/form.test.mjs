import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { parseScenario } from '../src/contract.ts';
import { executeScenario } from '../src/execute.ts';

test('redirects and form errors are checked against the rendered page', async t => {
  const server = createServer((req, res) => {
    if (req.url === '/private') {
      res.writeHead(307, { location: '/login?returnTo=%2Fprivate#access' });
      res.end();
      return;
    }
    res.setHeader('content-type', 'text/html');
    res.end(`<h1>Sign in</h1>
      <label>Email<input id="email" aria-invalid="false"></label>
      <label>Password<input required type="password"></label>
      <button onclick="setTimeout(showErrors, 60)">Continue</button>
      <p>Unrelated text</p><p role="alert" hidden>Unrelated text</p>
      <p role="alert">Email <span hidden>required.</span></p>
      <div role="alert"></div>
      <div id="errors"></div>
      <script>function showErrors() {
        document.getElementById('email').setAttribute('aria-invalid', 'true');
        document.getElementById('errors').innerHTML =
          '<p role="alert">Enter an email.</p><p role="alert">Password required.</p>' +
          '<div role="alert"><strong>Unable to sign in</strong><p>Access denied.</p><p>Reference 789</p></div>';
      }</script>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const root = await mkdtemp(join(tmpdir(), 'qa-form-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const open = { action: 'navigate', path: '/private' };
  const submit = { action: 'click', locator: { role: 'button', name: 'Continue' } };
  const invalidEmail = { action: 'assert_invalid', locator: { label: 'Email' } };
  const run = (id, steps) => executeScenario(browser, { id, base_url: base }, parseScenario({ id, steps }),
    new Set([base]), root, new AbortController().signal);
  const result = await run('form', [
    open, { action: 'assert_path', path: '/login' }, submit, invalidEmail,
    { action: 'assert_invalid', locator: { label: 'Password' } },
    { action: 'assert_alert', value: 'Enter an email.' },
    { action: 'assert_alert', value: 'Password required.' },
    { action: 'assert_alert', value: 'Access denied.' }
  ]);
  assert.equal(result.status, 'passed', JSON.stringify(result.step_results));
  const failures = await Promise.all([
    run('wrong-path', [open, { action: 'assert_path', path: '/private' }]),
    run('valid-field', [open, invalidEmail]),
    run('hidden-suffix', [open, { action: 'assert_alert', value: 'Email required.' }]),
    run('hidden-or-outside', [open, { action: 'assert_alert', value: 'Unrelated text' }]),
    run('substring', [open, submit, { action: 'assert_alert', value: 'Access' }])
  ]);
  for (const failure of failures) {
    assert.equal(failure.status, 'failed', failure.scenario_id);
    assert.equal(failure.step_results.at(-1).status, 'failed');
  }
});
