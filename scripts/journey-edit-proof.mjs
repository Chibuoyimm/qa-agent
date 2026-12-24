import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

// Start with an approved, unversioned journey like the ones in existing workspaces.
// No model is needed to exercise the shared review, approval and restore paths.
export async function verifyJourneyEdits(page, api, template, url, waitRun, token) {
  const project = await api('/api/projects', { name: 'Versioned journey proof', base_url: url });
  const root = '/api/projects/' + project.id;
  const journey = await api(root + '/journeys', { name: 'Daily revenue' });
  const original = structuredClone(template);
  original.steps.at(-1).value = '149999';
  original.expected_outcome = 'Revenue is 149999.';
  const scenario = await api(root + '/scenarios', original);
  await api(root + '/scenarios/' + scenario.id + '/journey', { journey_id: journey.id });
  const versions = () => api(root + '/journeys/' + journey.id + '/versions');
  const coverage = '#/coverage?project=' + project.id + '&journey=' + journey.id;
  const button = (name, within = page) => within.getByRole('button', { name, exact: true });
  const card = page.locator('#journey-' + journey.id).locator('..');
  await page.goto(new URL(coverage, page.url()).href);
  await page.getByLabel('Workspace access token', { exact: true }).fill(token);
  await button('Open workspace').click();
  await button('Edit journey', card).click();
  await page.locator('.je-attached').getByText(journey.name, { exact: false }).waitFor();
  assert.equal(await page.locator('.chat-message-field textarea').inputValue(), '');
  await page.goto(new URL(coverage, page.url()).href);
  await button('Edit manually', card).click();
  await button('Edit').click();
  await page.locator('#scenario-expected').fill(template.expected_outcome);
  await page.getByLabel('Exact text for step ' + template.steps.length, { exact: true }).fill(template.steps.at(-1).value);
  await button('Save changes').click();
  await button('Review changes').click();
  const review = page.getByRole('region', { name: 'Review journey changes' });
  await review.waitFor();
  assert.match(await review.locator('.je-before').last().innerText(), /149999/);
  assert.match(await review.locator('.je-after').last().innerText(), /140000/);
  assert.equal((await versions()).current.number, 1);
  assert.equal(await button('Approve & run', review).isDisabled(), true);
  assert.equal(await button('Approve & save', review).isDisabled(), true);
  await review.getByRole('checkbox').check();
  const approved = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/approve'));
  await button('Approve & run', review).click();
  const saved = await (await approved).json();
  assert.equal(saved.version, 2);
  const run = await waitRun(saved.run_id);
  assert.equal(run.status, 'passed');
  assert.equal(run.scenarios[0].journey_version, 2);
  await page.getByText('Journey version 2', { exact: true }).waitFor();
  await page.goto(new URL(coverage, page.url()).href);
  await button('Version history', card).click();
  await button('Compare').click();
  await page.getByText('Version 1 → Version 2', { exact: true }).waitFor();
  await button('← Version history').click();
  await button('Review restore').click();
  await review.getByRole('checkbox').check();
  await button('Approve & save', review).click();
  await page.getByText('Version 3 saved', { exact: false }).waitFor();
  const history = await versions();
  assert.equal(history.current.restored_from, 1);
  assert.deepEqual(history.current.checks[0].steps, original.steps);
  assert.equal(history.drafts.length, 0);
  assert.deepEqual(history.versions.map(v => v.number), [3, 2, 1]);
  const recheck = await api('/api/runs/' + run.id + '/recheck', {
    request_id: randomBytes(16).toString('hex'), base_url: url, mode: 'advisory',
  });
  assert.deepEqual(recheck.scenarios, run.scenarios);
  assert.equal((await waitRun(recheck.id)).status, 'passed');
  return { name: 'Edit a saved journey, review assertions, run version 2, compare and restore as version 3, then recheck version 2', status: 'passed' };
}
