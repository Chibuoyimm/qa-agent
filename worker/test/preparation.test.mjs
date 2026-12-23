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
const before = { action:'remember_revision',path:'/mine',json_pointer:'/updated_at' };
const after = { ...before,action:'assert_revision_unchanged' };
const count = value => ({ action:'assert_json_count',path:'/mine',json_pointer:'/items',value });
const save = { action: 'click', test_id:'save' };
const state = (test_id, value) => ({ action:'assert_control_state', test_id, value });
const link = path => ({ action:'assert_link_path', path });
const unavailable = (test_id, value) => ({ action:'assert_option_unavailable', test_id, value });

test('setup actions accept only one target, exact messages and bounded same-origin requests', () => {
  for (const step of [
    { ...print, value: 'Print' }, { ...print, path: '/' }, { ...print, test_id: 'print' },
    text(' '), { ...text('ok'), locator: print.locator },
    checkStatus('/data', '500'), checkStatus('//example.test', '200'), checkStatus('/foo?q=x', '404'),
    { ...checkStatus('/data', '200'), json_pointer: '/data' },
    fail('../data', 'network'), fail('/data', '200'), fail('https://example.test', 'network'),
    { ...fail('/data', '503'), secret_env: 'QA_TEST_ACCOUNT' },
    state('field', 'other'), { ...state('field', 'disabled'), path:'/' },
    unavailable('dest', ' '), unavailable('dest','a'.repeat(301)), { ...unavailable('dest','X'), value_ref:'record' },
    link('//example.org/'), link('/mine?x=1'), link('/orders/{{unknown}}'), { ...link('/'), test_id: 'extra' },
    { ...state('field', 'checked'), secret_env:'QA_TEST_ACCOUNT' },
    count('-1'),count('1.0'),count('01'),count('100000'),{...count('1'),value_ref:'run_id'}
  ]) assert.throws(() => parseScenario({ id: 'case', steps: [step, text('Done')] }));
  for(const steps of [
    [before, after], [before, save, before, after], [before, save, {...after,path:'/other'}],
    [before, save, {action:'use_actor',value:'other'}, after],
    [{...before,save_as:'id'},save,after],[{...before,json_pointer:'/email'},save,{...after,json_pointer:'/email'}]
  ]) assert.throws(()=>parseScenario({id:'case',steps}));
});

test('visible switches and checkboxes distinguish on and off from enabled and locked', async t => {
  const app = createServer((_, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<button role="switch" aria-label="Updates" aria-checked="true"
      onclick="setTimeout(() => {localStorage.saved='false'; this.setAttribute('aria-checked','false')},250)">Updates</button>
    <button role="switch" data-testid="locked" disabled aria-checked="true">Required</button>
    <button role="switch" data-testid="unknown">Missing value</button>
    <fieldset disabled><input data-testid="native" type="checkbox" checked></fieldset>
    <input type="checkbox" data-testid="mixed">
    <input type="checkbox" hidden data-testid="hidden">
    <select data-testid="dest"><option value="A">Active</option><option disabled value="B">Disabled</option></select>
    <select data-testid="empty"><option value="">Loading</option></select>
    <script>
      if (localStorage.saved) document.querySelector('button').setAttribute('aria-checked', localStorage.saved);
      document.querySelector('[data-testid="mixed"]').indeterminate = true;
    </script>`);
  });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const base_url = 'http://127.0.0.1:' + app.address().port;
  const directory = await mkdtemp(join(tmpdir(), 'qa-controls-'));
  t.after(() => rm(directory, { recursive:true, force:true }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const start = { action:'navigate', path:'/' };
  const run = (id, ...steps) => executeScenario(
    browser, { id, base_url }, parseScenario({ id, steps:[start, ...steps] }),
    new Set([base_url]), directory, new AbortController().signal, []
  );
  const locator = { role:'switch', name:'Updates' };
  const updates = value => ({ action:'assert_control_state', locator, value });
  const good = await run('states', unavailable('dest','B'), unavailable('dest','C'), updates('enabled'), updates('checked'),
    { action:'click', locator }, updates('unchecked'), start, updates('unchecked'),
    state('locked','checked'), state('locked','disabled'), state('native','checked'), state('native','disabled'));
  assert.equal(good.status, 'passed', JSON.stringify(good.step_results));
  const failed = await Promise.all([run('present', unavailable('dest','A')), run('empty', unavailable('empty','B'))]);
  assert.ok(failed.every(result => result.status === 'failed' && result.message.includes('loaded select')));
  for (const invalid of [state('locked','enabled'), state('unknown','unchecked'), state('mixed','unchecked'), state('hidden','unchecked')]) {
    const result = await run(invalid.test_id, invalid);
    assert.equal(result.status, 'failed', invalid.test_id);
    assert.match(result.message, /Expected one visible control/);
  }
});

test('browser verifies printing, links, status, and simulated outages without sending unintended writes', async t => {
  let writes = 0, recordVisits = 0;
  const app = createServer((req, res) => {
    if (req.url === '/orders/123') recordVisits++;
    if (req.url === '/mine') {
      res.writeHead(200, {'Content-Type':'application/json'});
      return res.end(JSON.stringify({updated_at:'local-revision-'+writes,items:writes?[{id:'private-id'}]:[],scalar:'text'}));
    }
    if (req.url === '/record') {
      if (req.method === 'POST') writes++;
      res.writeHead(req.method === 'POST' ? 200 : 403, { 'Content-Type': 'text/plain' });
      return res.end('never surface response body');
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<button onclick="setTimeout(()=>window.print(),50)">Print</button>
    <button data-testid="save" onclick="save()">Save</button>
    <button data-testid="exit" onclick="leave()">Exit</button>
    <a href="/orders/123">See order</a>
    <a href="/orders/456" hidden>Inactive</a>
    <a href="https://example.org/orders/456">Other app</a>
    <a href="/orders/456?mode=details">Other query</a>
    <a href="/orders/456#status">Other fragment</a>
    <p hidden>Hidden response</p><p id="response">Ready</p>
    <script>
      window.print=()=>{document.querySelector('#response').textContent='Unexpected print'};
      async function leave() {
        const result = await fetch('/record', {method:'POST'});
        if (!result.ok) setTimeout(() => {
          history.pushState(null, '', '/login');
          history.replaceState(null, '', '/');
        }, 250);
      }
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
  const linked = await run('found', {action:'navigate',path:'/orders/123'},
    {action:'capture_id',path:'/orders/',save_as:'order_id'}, {action:'navigate',path:'/'}, link('/orders/{{order_id}}'));
  assert.equal(linked.status, 'passed', JSON.stringify(linked.step_results));
  assert.equal(recordVisits, 1, 'a link assertion should not navigate to the record');
  const wrongLink = await run('no-link', link('/orders/456'));
  assert.equal(wrongLink.status, 'failed');
  assert.match(wrongLink.message, /one visible link/);
  const ok = await run('proof', count('0'),before,print,after, text('Ready'), checkStatus('/record','403'),
    fail('/record','network'), text('Offline'), fail('/record','503'), text('Unavailable'),
    save, text('Saved'),count('1'));
  assert.equal(ok.status, 'passed', JSON.stringify(ok.step_results));
  assert.equal(writes, 1, 'only deliberate retry should reach the app');
  const stay = {action: 'assert_path', path: '/'};
  const outage = await run('stay', fail('/record', 'network'), stay, text('Offline'));
  assert.equal(outage.status, 'passed', JSON.stringify(outage.step_results));
  const bounce = await run('bounce', {...fail('/record', '503'), test_id:'exit'}, stay);
  assert.equal(bounce.status, 'failed', 'a brief detour returned to the expected page and hid the failure');
  assert.match(bounce.message, /left the expected page/);
  assert.equal(writes, 1);
  const mismatch = await run('unrelated', fail('/other','503'), text('Saved'));
  assert.equal(mismatch.status, 'error');
  assert.equal(writes, 1, 'a mismatched simulation leaked a write');
  const wrongStatus = await run('unexpected', checkStatus('/record', '200'));
  assert.equal(wrongStatus.status, 'failed');
  assert.doesNotMatch(JSON.stringify(wrongStatus), /never surface/);
  const hidden = await run('hidden', text('Hidden response'));
  assert.equal(hidden.status, 'failed');
  assert.equal((await run('wrong-count',count('0'))).status,'failed');
  assert.equal((await run('wrong-type',{...count('4'),json_pointer:'/scalar'})).status,'failed');
  const changed = await run('revision',before,save,text('Saved'),after);
  assert.equal(changed.status,'failed');
  assert.match(JSON.stringify(changed),/record version changed/);
  assert.doesNotMatch(JSON.stringify([ok,changed]),/local-revision|private-id/);
});
