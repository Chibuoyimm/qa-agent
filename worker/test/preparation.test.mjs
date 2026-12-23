import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { executeScenario } from '../src/execute.ts';
import { parseScenario } from '../src/contract.ts';

const text = value => ({ action: 'assert_page_text', value });
const checkStatus = (path, value) => ({ action: 'assert_http_status', path, value });
const fail = (path, value) => ({ action: 'click_with_failure', test_id: 'save', path, value });
const print = { action: 'assert_print', locator: { role: 'button', name: 'Print' } };

test('setup actions accept only one target, exact messages and bounded same-origin requests', () => {
  for (const step of [
    { ...print, value: 'Print' }, { ...print, path: '/' }, { ...print, test_id: 'print' },
    text(' '), { ...text('ok'), locator: print.locator },
    checkStatus('/data', '500'), checkStatus('//example.test', '200'), checkStatus('/foo?q=x', '404'),
    { ...checkStatus('/data', '200'), json_pointer: '/data' },
    fail('../data', 'network'), fail('/data', '200'), fail('https://example.test', 'network'),
    { ...fail('/data', '503'), secret_env: 'QA_TEST_ACCOUNT' }
  ]) assert.throws(() => parseScenario({ id: 'case', steps: [step, text('Done')] }));
});

test('browser verifies printing, status, and simulated outages without sending unintended writes', async t => {
  let writes = 0;
  const app = createServer((req, res) => {
    if (req.url === '/record') {
      if (req.method === 'POST') writes++;
      res.writeHead(req.method === 'POST' ? 200 : 403, { 'Content-Type': 'text/plain' });
      return res.end('never surface response body');
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<button onclick="setTimeout(()=>window.print(),50)">Print</button>
    <button data-testid="save" onclick="save()">Save</button>
    <p hidden>Hidden response</p><p id="response">Ready</p>
    <script>
      window.print=()=>{document.querySelector('#response').textContent='Unexpected print'};
      async function save(){
        const out=document.querySelector('#response');
        try{const r=await fetch('/record',{method:'POST'});out.textContent=r.ok?'Saved':'Unavailable'}
        catch{out.textContent='Offline'}
      }
    </script>`);
  });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const base_url = 'http://127.0.0.1:' + app.address().port;
  const directory = await mkdtemp(join(tmpdir(), 'qa-preparation-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const run = async (id, ...steps) => executeScenario(
    browser, { id, base_url }, parseScenario({ id, steps: [{ action: 'navigate', path: '/' }, ...steps] }),
    new Set([base_url]), directory, new AbortController().signal, []
  );
  const ok = await run('proof', print, text('Ready'), checkStatus('/record','403'),
    fail('/record','network'), text('Offline'), fail('/record','503'), text('Unavailable'),
    { action: 'click', test_id: 'save' }, text('Saved'));
  assert.equal(ok.status, 'passed', JSON.stringify(ok.step_results));
  assert.equal(writes, 1, 'only deliberate retry should reach the app');
  const mismatch = await run('unrelated', fail('/other','503'), text('Saved'));
  assert.equal(mismatch.status, 'error');
  assert.equal(writes, 1, 'a mismatched simulation leaked a write');
  const wrongStatus = await run('unexpected', checkStatus('/record', '200'));
  assert.equal(wrongStatus.status, 'failed');
  assert.doesNotMatch(JSON.stringify(wrongStatus), /never surface/);
  const hidden = await run('hidden', text('Hidden response'));
  assert.equal(hidden.status, 'failed');
});
