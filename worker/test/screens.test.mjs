import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { ReviewScreens } from '../src/screens.ts';

test('review captures hide field values, private regions and echoed credentials while preserving the error', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'qa-screens-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: {width:1280,height:720} });
  const steps = [{ action: 'fill', secret_env: 'QA_TEST_ACCOUNT' }, { action: 'assert_invalid' },
    { action: 'assert_alert' }, {action:'navigate'}, { action:'assert_visible' }];
  const review = new ReviewScreens(dir);
  const capture = (index, account) => review.observe(page, steps, {index, action: steps[index].action, status: 'passed'}, {QA_TEST_ACCOUNT: account});
  const show = async (value, message) => page.setContent(`<input value="${value}"><textarea>${value}</textarea>
    <div data-qa-private>Personal ${value}</div><div>${value}</div><div role="alert">${message}</div>
    <iframe srcdoc="embedded ${value}"></iframe><div role="combobox">${value}</div>`);
  await show('account1', 'Try again');
  const original = await page.screenshot();
  await capture(1, 'account1');
  assert.deepEqual(review.snapshot(), {});
  await capture(2, 'account1');
  const bytes = await readFile(join(dir, 'screen-3.png'));
  assert.notDeepEqual(bytes, original);
  assert.deepEqual(review.snapshot(), { review_screens: [{step:3, sha256:createHash('sha256').update(bytes).digest('hex')}] });
  assert.deepEqual(await page.screenshot(), original, 'local evidence is unchanged');
  await show('account2', 'Try again');
  await capture(4, 'account2');
  assert.equal(review.snapshot().review_screens.length, 1, 'changing only protected details leaves identical pixels');
  await show('account2', 'The address is invalid');
  await capture(4, 'account2');
  assert.deepEqual(review.snapshot().review_screens.map(s=>s.step), [3,5]);
  await page.close();
  const unavailable = new ReviewScreens(dir);
  await unavailable.observe(page, steps, {index:4,action:'assert_visible',status:'failed'}, {});
  assert.deepEqual(unavailable.snapshot(), {screen_capture_incomplete:true});
});

test('capture the settled notification, including any real clipping, without changing the page', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'qa-notice-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: {width:640, height:360} });
  const steps = [{action:'assert_visible'}];
  for (const top of [20, -12]) {
    await page.setContent(`<style>
      #notice {position:fixed; right:20px; top:${top}px; background:navy; color:white; padding:12px;
        transform:translateY(-100%); opacity:0; transition:transform 400ms, opacity 400ms}
      #notice.show {transform:translateY(0); opacity:1}
      @keyframes count {to {transform:scaleX(0)}}
      .timer {animation:count 30s linear}
      .loop {animation:count 1s infinite}
    </style><section aria-live="polite"><div id="notice">Account updated</div>
      <div class="timer"></div><div class="loop"></div></section>`);
    await page.evaluate(() => {
      const el = document.querySelector('#notice');
      el.getBoundingClientRect();
      requestAnimationFrame(() => el.classList.add('show'));
    });
    const review = new ReviewScreens(dir);
    await review.observe(page, steps, {index:0, action:'assert_visible', status:'passed'}, {});
    assert.equal(review.snapshot().review_screens?.length, 1, 'the timer and spinner must not block capture');
    const saved = await readFile(join(dir, 'screen-1.png'));
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#notice')).opacity === '1');
    const rect = await page.locator('#notice').boundingBox();
    assert.equal(rect.y, top, 'preserve the real layout');
    assert.ok(saved.equals(await page.screenshot()), 'the evidence must show the resting position');
    assert.equal(await page.evaluate(() => document.getAnimations().filter(a => a.playState === 'running').length), 2);
  }
});

test('review masks also hide the part of a long account ID painted outside its heading', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'qa-overflow-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const steps = [{ action: 'assert_visible' }];
  const capture = async (suffix, message) => {
    await page.setContent(`<h1 style="width:320px; white-space:nowrap; font:24px monospace">
      Welcome, 59fc3544a904e50bda25f9cb75af${suffix}</h1><p>${message}</p>`);
    assert.ok(await page.locator('h1').evaluate(el => el.scrollWidth > el.clientWidth));
    const markup = await page.content();
    const before = await page.screenshot();
    const review = new ReviewScreens(dir);
    await review.observe(page, steps, { index: 0, action: 'assert_visible', status: 'passed' }, {});
    assert.equal(await page.content(), markup, 'temporary masks are removed');
    const after = await page.screenshot();
    assert.ok(before.equals(after), 'the live page stays unchanged');
    return review.snapshot().review_screens[0].sha256;
  };
  const first = await capture('1111', 'No requests yet');
  assert.equal(await capture('9999', 'No requests yet'), first, 'the suffix cannot affect shared pixels');
  assert.notEqual(await capture('9999', 'New request'), first, 'nearby content stays visible');
});

test('mask independent account text, cap intermediate images and reserve space for the last assertion', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'qa-screen-limit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const captures = new ReviewScreens(dir);
  const steps = Array.from({ length: 6 }, () => [{ action: 'click' }, { action: 'assert_visible' }]).flat();
  for (let i = 0; i < 6; i++) {
    const index = 2 * i + 1;
    await page.setContent(`<main><p>Account ${i}@example.test</p>
      <p>Welcome, requester ${i}59fc3544a904e50bda25f9cb75af613</p>
      <p>Reference ${i}811595f-73d0-48d0-9e6d-f46c7646dd86</p>
      <b>Section ${Math.max(1,i)}</b></main>`);
    await captures.observe(page, steps, { index, action: 'assert_visible', status: 'passed' }, {});
  }
  assert.deepEqual(captures.snapshot().review_screens.map(screen => screen.step), [2, 6, 8, 12]);
  assert.equal(captures.snapshot().screen_capture_incomplete, true);
});

test('a recheck reserves late steps, including adjacent assertions, and still saves the outcome', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'qa-recheck-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const steps = Array.from({ length: 6 }, () => [{ action: 'click' }, { action: 'assert_visible' }]).flat();
  steps[8] = { action: 'assert_text' };
  steps.push({ action: 'cleanup_fixture' });
  const capture = async (targets, failure) => {
    const review = new ReviewScreens(dir, targets);
    for (const [index, { action }] of steps.entries()) {
      if (action === 'cleanup_fixture') break;
      await page.setContent('<b>Section ' + (index + 1) + '</b>');
      const status = index + 1 === failure ? 'failed' : 'passed';
      await review.observe(page, steps, { index, action, status }, {});
      if (status === 'failed') break;
    }
    const result = review.snapshot();
    assert.equal(result.screen_capture_incomplete, true);
    return result.review_screens.map(s => s.step);
  };
  assert.deepEqual(await capture([9, 8]), [2, 8, 9, 12]);
  assert.deepEqual(await capture([8, 9, 10, 12]), [8, 9, 10, 12]);
  assert.deepEqual(await capture([12, 10, 9, 8, 2]), [8, 9, 10, 12], 'highest priorities win');
  assert.deepEqual(await capture([9, 10, 12], 6), [2, 6], 'an early failure releases future reservations');
});
