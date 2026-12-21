import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseClaim, parseAllowedOrigins } from '../src/contract.ts';

const claim = steps => ({ run: { id: 'run', base_url: 'http://127.0.0.1:4174', scenarios: [{ id: 'scenario', steps }] }, lease_token: 'lease', lease_expires_at: new Date().toISOString() });

test('worker rejects claims without a fixed approved assertion', () => {
  assert.throws(() => parseClaim(claim([{ action: 'navigate', path: '/' }])), /assertion/);
});

test('worker rejects unsafe navigation and extraneous step fields', () => {
  assert.throws(() => parseClaim(claim([{ action: 'navigate', path: '//evil.test' }, { action: 'assert_visible', test_id: 'ok' }])), /navigation/);
  assert.throws(() => parseClaim(claim([{ action: 'navigate', path: '/x?secret=1' }, { action: 'assert_visible', test_id: 'ok' }])), /navigation/);
  assert.throws(() => parseClaim(claim([{ action: 'click', test_id: 'ok', value: 'extra' }, { action: 'assert_visible', test_id: 'ok' }])), /fields/);
});

test('form checks distinguish an exact alert message from an invalid control', () => {
  const alert = { action: 'assert_alert', value: 'Check this field.' };
  const invalid = { action: 'assert_invalid', locator: { label: 'Email' } };
  assert.deepEqual(parseClaim(claim([invalid, alert])).run.scenarios[0].steps, [invalid, alert]);
  for (const step of [
    { ...alert, value: '   ' }, { ...alert, value: 'x'.repeat(4001) },
    { ...alert, test_id: 'error' }, { ...alert, locator: invalid.locator },
    { ...alert, secret_env: 'QA_TEST_PASSWORD' }, { ...alert, path: '/any' },
    { action: 'assert_invalid' }, { ...invalid, value: 'true' }, { ...invalid, test_id: 'other' },
    { action: 'assert_path', path: '/login?returnTo=/app' }
  ]) assert.throws(() => parseClaim(claim([step])));
});

test('allowed origins must be exact HTTP(S) origins', () => {
  assert.deepEqual([...parseAllowedOrigins('http://127.0.0.1:4174,https://sample.test')], ['http://127.0.0.1:4174', 'https://sample.test']);
  assert.throws(() => parseAllowedOrigins('http://127.0.0.1:4174/path'));
  assert.throws(() => parseAllowedOrigins('https://user:password@sample.test'));
});

test('accessible targets accept exact roles or labels and reject selectors or mixed targets', () => {
  for (const locator of [{ label: 'Password' }, { role: 'button', name: 'Sign in' }]) {
    const parsed = parseClaim(claim([{ action: 'assert_visible', locator }]));
    assert.deepEqual(parsed.run.scenarios[0].steps[0].locator, locator);
  }
  for (const locator of [{}, { role: 'css', name: '#submit' }, { role: 'button', name: '' }, { label: 'Email', role: 'textbox', name: 'Email' }, { label: 'Email', selector: '#email' }]) {
    assert.throws(() => parseClaim(claim([{ action: 'assert_visible', locator }])));
  }
  assert.throws(() => parseClaim(claim([{ action: 'assert_visible', test_id: 'ok', locator: { label: 'Email' } }])));
});
