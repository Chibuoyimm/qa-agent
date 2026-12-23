import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { loadFixtures, RunFixture } from '../src/fixtures.ts';
import { parseClaim, parseScenario } from '../src/contract.ts';
import { executeScenario } from '../src/execute.ts';

const template = {
  id: 'local_staff',
  name: 'Local staff',
  description: 'Only test records',
  project_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  origins: ['http://127.0.0.1:3000'],
  accounts: [
    {
      alias: 'staff',
      role: 'operations',
      verification: 'verified',
      status: 'active',
      country: 'NG'
    },
    {
      alias: 'member',
      role: 'customer',
      verification: 'requires_review',
      status: 'active',
      country: 'NG'
    }
  ],
  secret_refs: [],
  record_ids: ['fixture_attempt']
};
const attempt = '774c565f-1de3-43af-b93d-b97210ab3378';

async function install(t, changes = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'qa-temporary-accounts-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const adapter = join(directory, 'routine.mjs');
  const path = join(directory, 'profiles.json');
  const events = join(directory, 'events');
  await writeFile(
    adapter,
    `
    import { appendFileSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
    import assert from 'node:assert/strict';
    const dir=process.env.QA_FIXTURE_STATE_DIR;
    const events=process.argv[3];
    assert.equal(process.env.QA_FIXTURE_PROJECT_ID,'${template.project_id}');
    assert.equal(process.env.QA_FIXTURE_PROFILE_ID,'local_staff');
    if(process.argv[2]==='prepare') {
      const {accounts}=JSON.parse(readFileSync(0,'utf8'));
      assert.deepEqual(accounts.map(a=>a.role),['operations','customer']);
      for(const {email,password} of accounts){
        assert(!Object.values(process.env).includes(password));
        assert(!process.argv.includes(password));
        assert(!process.argv.includes(email));
      }
      writeFileSync(dir+'/owner',accounts[1].email);
      writeFileSync(events+'.email',accounts[1].email);
      appendFileSync(events,'prepare\\n');
      if(process.argv[4]==='bad') console.log(JSON.stringify({ids:{fixture_attempt:accounts[0].password}}));
      else if(process.argv[4]==='extra') console.log(JSON.stringify({ids:{fixture_attempt:'${attempt}'},env:{}}));
      else if(process.argv[4]==='stop') setTimeout(()=>{},15000);
      else console.log(JSON.stringify({ids:{fixture_attempt:'${attempt}'}}));
    } else if(process.argv[2]==='advance') {
      assert.equal(readFileSync(0,'utf8'),'');
      assert(!process.argv.includes('finish_review'));
      appendFileSync(events,'advance\\n');
      console.log('{}');
    } else if(process.argv[2]==='inspect') {
      assert.equal(readFileSync(0,'utf8'),'');
      const key='/member_attempts';
      console.log(JSON.stringify({[key]: process.argv[4]==='invalid'? 0.5 : 2}));
    } else {
      assert.equal(readFileSync(0,'utf8'),'');
      if (process.argv[4]==='retry' && !existsSync(dir+'/retry')) {
        writeFileSync(dir+'/retry','1');process.exit(1);
      }
      appendFileSync(events,'cleanup\\n');
    }
  `
  );
  const profile = {
    ...template,
    prepare: [process.execPath, adapter, 'prepare', events],
    cleanup: [process.execPath, adapter, 'cleanup', events],
    ...changes
  };
  await writeFile(path, JSON.stringify([profile]));
  return { directory, events, path, profile, read: async () => (await loadFixtures(path))[0] };
}

test('installed roster is project-specific, versioned and validated independently by the worker', async (t) => {
  const f = await install(t);
  const p = await f.read();
  assert.equal(p.id, 'local_staff_757b3a739fba6031'); // Shared contract with fixtures_test.go.
  assert.deepEqual(p.secret_refs, [
    'QA_TEST_STAFF_EMAIL',
    'QA_TEST_STAFF_PASSWORD',
    'QA_TEST_MEMBER_EMAIL',
    'QA_TEST_MEMBER_PASSWORD'
  ]);
  const configure = async (patch) => {
    await writeFile(f.path, JSON.stringify([{ ...f.profile, ...patch }]));
    return f.read();
  };
  for (const change of [
    { project_id: '' },
    { accounts: [] },
    { accounts: [template.accounts[0], template.accounts[0]] },
    { accounts: [{ ...template.accounts[0], password: 'no' }] },
    { origins: ['http://remote.example.org'] },
    { origins: [...template.origins, 'http://localhost:1234'] },
    { secret_refs: ['QA_TEST_SIGNIN'] },
    { environment: ['QA_FIXTURE_STATE_DIR'] },
    { record_ids: ['run_id'] },
    { record_ids: ['fixture_a', 'fixture_a'] }
  ])
    await assert.rejects(configure(change));
  const changed = await configure({
    accounts: [{ ...template.accounts[0], role: 'admin' }, template.accounts[1]]
  });
  assert.notEqual(changed.id, p.id);
  assert.notEqual((await configure({ sample_accounts: 1 })).id, p.id);
  await assert.rejects(configure({ sample_accounts: -1 }));
  await assert.rejects(configure({ sample_accounts: 1001 }));
  const signal = new AbortController().signal;
  for (const [project, origin] of [
    [undefined, p.origins[0]],
    ['b'.repeat(32), p.origins[0]],
    [p.project_id, 'http://localhost:3000']
  ])
    await assert.rejects(new RunFixture(p, 'run', origin, project).prepare(signal));
  await assert.rejects(readFile(f.events), { code: 'ENOENT' });
});

test('fresh credentials per invocation, strict receipt and cleanup independent of cancellation', async (t) => {
  const f = await install(t);
  const p = await f.read();
  const newFixture = (profile = p) =>
    new RunFixture(profile, 'same-run', p.origins[0], p.project_id);
  const signal = new AbortController().signal;
  const first = newFixture(),
    second = newFixture();
  const [one, two] = await Promise.all([first.prepare(signal), second.prepare(signal)]);
  assert.equal(first.ids.get('fixture_attempt'), attempt);
  for (const key of p.secret_refs) {
    assert.ok(one[key] && two[key] && one[key] !== two[key]);
    if (key.endsWith('_EMAIL')) assert.match(one[key], /^qa-.*@example\.com$/);
  }
  await first.cleanup();
  await second.cleanup();
  await second.cleanup();
  for (const kind of ['bad', 'extra', 'stop']) {
    const fixture = newFixture({
      ...p,
      prepare: [...p.prepare, kind],
      timeout_ms: kind === 'stop' ? 1200 : 5000
    });
    await assert.rejects(fixture.prepare(signal), /identifier|receipt|timed out/);
    await fixture.cleanup();
  }
  const retry = newFixture({ ...p, cleanup: [...p.cleanup, 'retry'] });
  await retry.prepare(signal);
  await assert.rejects(retry.cleanup(), /failed/);
  await retry.cleanup();
  const events = await readFile(f.events, 'utf8');
  assert.equal(events.match(/cleanup/g).length, 6);
});

test('account rows never click a neighboring account, even with duplicate action names', async (t) => {
  const server = createServer(async (req, res) => {
    if (req.url !== '/review/' + attempt) return res.writeHead(404).end();
    const email = await readFile(f.events + '.email', 'utf8');
    res.writeHead(200, { 'content-type': 'text/html' }).end(`<table>
      <tr><td>Different account</td><td><button onclick="document.title='wrong'">Approve</button></td></tr>
      <tr><td>${email}</td><td><button onclick="this.textContent='Approved'">Approve</button></td></tr>
      </table>
      <textarea aria-label="Reason" maxlength="500"></textarea>
      <nav aria-label="Global"><a href="/">Users</a></nav>
      <nav aria-label="Operations"><a href="/operations/users">Users</a></nav>
      <span hidden>51</span>
      <section><p>Users</p><p>51</p></section>
      <section><p>Requests</p><p>51</p></section>
      <div hidden>Blocked</div>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  const f = await install(t, { origins: [origin] });
  const p = await f.read();
  const row = { role: 'button', name: 'Approve', within_account: 'member' };
  const steps = [
    { action: 'prepare_fixture', value: p.id },
    { action: 'navigate', path: '/review/{{fixture_attempt}}' },
    { action: 'click', locator: row },
    { action: 'assert_visible', locator: { ...row, name: 'Approved' } },
    { action: 'assert_absent', locator: row },
    { action: 'cleanup_fixture', value: p.id }
  ];
  const claim = parseClaim({
    lease_token: 'lease',
    run: {
      id: 'run',
      project_id: p.project_id,
      base_url: origin,
      scenarios: [{ id: 'scenario', steps }]
    }
  });
  const run = claim.run;
  assert.equal(run.project_id, p.project_id);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const attemptRun = (
    steps,
    project = p.project_id,
    signal = new AbortController().signal,
    progress
  ) =>
    executeScenario(
      browser,
      { ...run, project_id: project },
      parseScenario({ id: 'scenario', steps }),
      new Set([origin]),
      f.directory,
      signal,
      [p],
      progress
    );
  assert.throws(() => parseScenario({ id: 'check', steps: [steps[2], steps[3]] }), /account/i);
  assert.throws(
    () =>
      parseScenario({
        id: 'check',
        steps: [
          steps[0],
          { ...steps[2], locator: { ...row, within_dialog: 'Dialog' } },
          steps[3],
          steps[5]
        ]
      }),
    /scope/
  );
  assert.equal((await attemptRun(steps, 'b'.repeat(32))).status, 'blocked');
  assert.equal(
    (
      await attemptRun([
        steps[0],
        { action: 'navigate', path: '/review/{{fixture_missing}}' },
        ...steps.slice(2)
      ])
    ).status,
    'blocked'
  );
  assert.equal(
    (
      await attemptRun([
        steps[0],
        steps[1],
        { action: 'assert_absent', locator: { ...row, within_account: 'owner' } },
        steps[5]
      ])
    ).status,
    'blocked'
  );
  await assert.rejects(readFile(f.events), { code: 'ENOENT' });
  const metric = { action: 'assert_metric', locator: { label: 'Users' }, value: '51' };
  const absent = { action: 'assert_page_text_absent', value: 'Blocked' };
  const twice = { action: 'assert_text_count', locator: { label: '51' }, value: '2' };
  const nav = {
    action: 'assert_visible',
    locator: { within_navigation: 'Operations', role: 'link', name: 'Users' }
  };
  const maximum = { action: 'assert_input_limit', locator: { label: 'Reason' }, value: '500' };
  for (const bad of [
    { ...metric, locator: { role: 'button', name: 'Other' } },
    { ...metric, locator: { label: 'Name', within_dialog: 'Other' } },
    { ...twice, value: '01' },
    { ...twice, value: '100000' },
    { ...twice, locator: { label: 'Users', within_account: 'member' } },
    { ...nav, locator: { ...nav.locator, role: 'button' } },
    { ...nav, locator: { ...nav.locator, within_dialog: 'Other' } },
    { ...absent, test_id: 'invalid' },
    { ...maximum, value: '0' },
    { ...maximum, value: '100000' }
  ]) {
    assert.throws(() => parseScenario({ id: 'bad', steps: [bad] }));
  }
  const result = await attemptRun([
    ...steps.slice(0, -1),
    metric,
    maximum,
    absent,
    twice,
    nav,
    steps[5]
  ]);
  assert.equal(result.status, 'passed', result.message);
  assert.equal(result.artifacts.length, 0);
  assert(!JSON.stringify(result).includes('@example.com'));
  assert.deepEqual((await readFile(f.events, 'utf8')).trim().split('\n'), ['prepare', 'cleanup']);
  const failed = await attemptRun([steps[0], steps[1], steps[4], steps[5]]);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.step_results.at(-1).status, 'passed');
  const stop = new AbortController();
  const interrupted = await attemptRun(steps, p.project_id, stop.signal, async () => stop.abort());
  assert.equal(interrupted.status, 'error');
  assert.equal(interrupted.step_results.at(-1).status, 'passed');
  assert.equal((await readFile(f.events, 'utf8')).match(/cleanup/g).length, 3);
});

test('only installed, bounded counts are accepted and stale account receipts recover on restart', async (t) => {
  const f = await install(t);
  // A distinct profile avoids other active fixtures even in concurrent test runs.
  const config = {
    ...f.profile,
    origins: ['http://127.0.0.1:4567'],
    counts: ['/member_attempts'],
    inspect: [...f.profile.prepare.slice(0, 2), 'inspect', f.events]
  };
  await writeFile(f.path, JSON.stringify([config]));
  const p = await f.read(),
    signal = new AbortController().signal;
  const fixture = new RunFixture(p, 'abandoned_test', p.origins[0], p.project_id);
  await fixture.prepare(signal);
  assert.equal(await fixture.count('/member_attempts', signal), 2);
  await assert.rejects(fixture.count('/unexpected', signal));
  p.inspect.push('invalid');
  await assert.rejects(fixture.count('/member_attempts', signal), /Invalid account counts/);
  assert.equal(await RunFixture.recover([p]), 0);
  assert.equal(
    await RunFixture.recover([{ ...p, id: 'another_profile' }], Date.now() + 20 * 60_000),
    0
  );
  assert.equal(await RunFixture.recover([p], Date.now() + 20 * 60_000), 1);
  assert.equal(await RunFixture.recover([p], Date.now() + 20 * 60_000), 0);
  assert.equal(await readFile(f.events, 'utf8'), 'prepare\ncleanup\n');
});

test('a registered transition runs once per check and its results are measured independently', async (t) => {
  const f = await install(t);
  const config = {
    ...f.profile,
    counts: ['/member_attempts'],
    inspect: [...f.profile.prepare.slice(0, 2), 'inspect', f.events],
    transition: 'finish_review',
    advance: [...f.profile.prepare.slice(0, 2), 'advance', f.events]
  };
  await writeFile(f.path, JSON.stringify([config]));
  const p = await f.read();
  assert.notEqual(p.id, 'local_staff_757b3a739fba6031');
  const fixture = new RunFixture(p, 'check', p.origins[0], p.project_id),
    signal = new AbortController().signal;
  await assert.rejects(fixture.advance(p.transition, signal));
  await fixture.prepare(signal);
  await assert.rejects(fixture.advance('different_action', signal));
  await fixture.advance(p.transition, signal);
  await assert.rejects(fixture.advance(p.transition, signal));
  await fixture.cleanup();
  const start = { action: 'prepare_fixture', value: p.id },
    end = { action: 'cleanup_fixture', value: p.id };
  const transition = { action: 'advance_fixture', value: p.transition };
  const count = { action: 'assert_fixture_count', path: '/member_attempts', value: '2' };
  const scenario = (steps) => parseScenario({ id: 'count', steps });
  for (const steps of [
    [start, transition, transition, count, end],
    [start, count, transition, end],
    [transition, count],
    [count],
    [start, { ...transition, path: '/command' }, count, end],
    [start, { ...count, path: '/path/other' }, end],
    [start, { ...count, value: '2.4' }, end],
    [start, { ...count, save_as: 'result' }, end]
  ]) {
    assert.throws(() => scenario(steps));
  }
  // No interaction in these checks needs a page.
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const check = async (steps) => {
    const draft = scenario(steps);
    return executeScenario(
      browser,
      { id: 'transition', project_id: p.project_id, base_url: p.origins[0], scenarios: [draft] },
      draft,
      new Set(p.origins),
      f.directory,
      signal,
      [p]
    );
  };
  assert.equal(
    (await check([start, { ...transition, value: 'uninstalled' }, count, end])).status,
    'blocked'
  );
  assert.equal((await check([start, { ...count, path: '/unregistered' }, end])).status, 'blocked');
  assert.equal((await check([start, transition, count, end])).status, 'passed');
  const failed = await check([start, transition, { ...count, value: '1' }, end]);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.step_results.at(-1).status, 'passed');
  assert.equal(await readFile(f.events, 'utf8'), 'prepare\nadvance\ncleanup\n'.repeat(3));
  for (const patch of [
    { advance: undefined },
    { transition: 'wrong label' },
    { transition: undefined },
    { counts: ['/a', '/a'] },
    { inspect: undefined }
  ]) {
    await writeFile(f.path, JSON.stringify([{ ...config, ...patch }]));
    await assert.rejects(f.read());
  }
});
