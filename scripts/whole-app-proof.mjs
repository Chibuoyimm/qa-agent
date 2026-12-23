// Invoked by TestWholeApp with an isolated database, Git and model fixtures, and a real worker.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from '../worker/node_modules/playwright/index.mjs';

const [base, target, artifactDir] = process.argv.slice(2);
const workerDir = fileURLToPath(new URL('../worker/', import.meta.url));
const browser = await chromium.launch();
const worker = spawn(process.execPath, ['--import','tsx','src/index.ts'], {cwd:workerDir,
  env:{...process.env, QA_API_BASE_URL:base, QA_WORKER_TOKEN:'worker', QA_TEST_EMAIL:'buyer@example.test', QA_TEST_PASSWORD:'sample-only', QA_ALLOWED_ORIGINS:target, QA_ARTIFACT_DIR:artifactDir, QA_FIXTURE_CONFIG:''},
  stdio:['ignore','inherit','inherit'],
});
const exited = once(worker,'exit');
const page = await browser.newPage();
page.setDefaultTimeout(15000);
async function checkLayout(name) {
  await page.evaluate(() => document.fonts.ready);
  const original = page.viewportSize();
  for (const size of [original,{width:390,height:844},...(name.startsWith('automatic-') || name.startsWith('discovered-') || ['menu','history','repositories','settings','sign-in','access','repo-form','sign-in-source','sign-in-review','sign-in-question','sign-in-verified'].includes(name) ? [{width:320,height:640}] : [])]) {
    await page.setViewportSize(size);
    if (name.startsWith('discovered-') || ['history','repositories','settings','sign-in','access','repo-form','sign-in-source','sign-in-review','sign-in-question','sign-in-verified'].includes(name)) {
      await page.evaluate(()=>window.scrollTo(0,0));
    } else if (name === 'automatic-open' || name === 'automatic-fixed') {
      await page.locator('.tracked-findings').evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
    } else if (name.startsWith('automatic-')) {
      await page.getByRole('region',{name:'Automatic UX reviews'}).evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
    } else if (name==='answer') {
      await page.getByText(/Only the recorded checks are covered/).evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
    } else if (name==='prepare') {
      await page.getByLabel(/Share relevant code and setup details/).evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
    } else if (name==='options' || name==='request') {
      await page.locator('.chat-message-field').evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));
    } else if (name==='menu') {
      await page.locator('.setup-actions').first().evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
      const box = await page.locator('.setup-menu:visible').boundingBox();
      assert.ok(box.x >= 0 && box.x+box.width <= size.width, 'Journey menu fits the viewport');
    } else if (name==='setup') {
      await page.locator('.setup-journeys h3').evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));
    } else if (name==='plan') {
      await page.getByRole('region',{name:'Current request'}).evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));
    }
    const width = await page.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(width <= size.width + 1, name+' overflows at '+size.width+'px ('+width+'px)');
    if (process.env.QA_UX_EVIDENCE) {
      await page.screenshot({animations:'disabled',fullPage:['repositories','history','sign-in','access','settings','repo-form'].includes(name),path:process.env.QA_UX_EVIDENCE+'/'+name+'-'+size.width+'.png'});
    }
  }
  await page.setViewportSize(original);
}
const errors = [];
page.on('pageerror', err=>errors.push(err.message));
try {
  const response = await fetch(`${base}/api/projects`,{method:'POST',headers:{authorization:'Bearer operator','content-type':'application/json'},body:JSON.stringify({name:'Browser checkout review',base_url:target})});
  assert.ok(response.ok);
  const {id:project} = await response.json();
  await page.goto(`${base}/#/test?project=${project}`);
  await page.getByLabel('Workspace access token',{exact:true}).fill('operator');
  await page.getByRole('button',{name:'Open workspace',exact:true}).click();
  const prompt = 'test the whole app end to end';
  const message = page.getByRole('textbox',{name:'Your message',exact:true});
  const consent = page.getByRole('checkbox',{name:/I agree to send this request, project repository file lists/});
  const draft = page.getByRole('button',{name:'Draft plan',exact:true});
  await message.waitFor();
  await checkLayout('start');
  await page.getByRole('button',{name:'Coverage',exact:true}).click();
  await page.getByRole('heading',{name:'Track your first journey'}).waitFor();
  assert.equal(await page.getByRole('button',{name:'Untested',exact:true}).count(),0);
  await page.getByRole('button',{name:'Test',exact:true}).click();
  await message.fill('run a full check');
  await page.getByText('What should the full check include?').waitFor();
  await checkLayout('scope-choice');
  assert.ok(await page.getByRole('button',{name:'Use approved checks (0)'}).isDisabled());
  assert.ok(await draft.isDisabled());
  await message.fill(prompt);
  const options = page.locator('.plan-options > summary');
  const scope = page.getByRole('combobox',{name:'Test scope'});
  const data = page.getByRole('combobox',{name:'Test data'});
  await options.filter({hasText:'Whole app'}).waitFor();
  assert.equal(await scope.count(),0);
  const connectFirst = page.getByRole('button',{name:'Connect a repository',exact:true});
  await connectFirst.waitFor();
  assert.equal(await consent.count(),0,'Missing repositories surface before consent');
  assert.ok(await draft.isDisabled());
  await connectFirst.click();
  const connect = page.getByRole('button',{name:'Connect repository',exact:true});
  await page.getByLabel('GitHub repository').waitFor();
  await checkLayout('repo-form');
  await page.getByLabel('GitHub repository').fill('shop/backend');
  await page.getByLabel('Role',{exact:false}).selectOption('backend');
  await connect.click();
  await page.getByText(/Connected shop\/backend/).waitFor();
  assert.equal(await page.getByLabel('GitHub repository').count(),0);
  await page.getByRole('button',{name:'Add repository',exact:true}).click();
  await page.getByLabel('GitHub repository').fill('shop/frontend');
  await page.getByLabel('Role',{exact:false}).selectOption('frontend');
  await page.getByLabel('GitHub token').fill('test-private-read-credential');
  await page.getByLabel('Save read access for future scans').check();
  await connect.click();
  const repos = page.getByRole('region',{name:'Connected repositories'});
  const frontend = repos.getByRole('listitem').filter({hasText:'shop/frontend'});
  await frontend.getByText('GitHub · Saved access').waitFor();
  assert.equal(await repos.getByRole('listitem').count(),2);
  await checkLayout('settings');
  await frontend.getByText('More actions').click();
  await frontend.getByRole('button',{name:'Forget saved access for shop/frontend'}).waitFor();
  await frontend.getByRole('button',{name:'Pin commit'}).click();
  await frontend.getByRole('button',{name:'Verify & save'}).click();
  await frontend.getByText('Pinned commit',{exact:true}).waitFor();
  await frontend.getByRole('button',{name:'Change revision'}).click();
  await frontend.getByLabel('Branch, tag or full commit').fill('main');
  await frontend.getByRole('button',{name:'Verify & save'}).click();
  await frontend.getByText('Following',{exact:true}).waitFor();
  await page.getByRole('button',{name:'Return to test request'}).click();
  assert.equal(await message.inputValue(),prompt);
  await consent.waitFor();
  await page.locator('.action-preview').scrollIntoViewIfNeeded();
  await checkLayout('request');
  await consent.check();
  await options.click();
  assert.equal(await scope.inputValue(),'Whole app');
  assert.equal(await data.inputValue(),'');
  assert.equal(await data.locator('option:checked').innerText(),'Automatic setup');
  await checkLayout('options');
  await scope.selectOption({label:'Focused checks'});
  assert.equal(await data.count(),0);
  assert.equal(await page.locator('.ai-consent input').count(),0,'Focused checks send on submit without a checkbox');
  assert.ok(await draft.isEnabled());
  await scope.selectOption({label:'Complete journey'});
  await data.waitFor();
  assert.equal(await data.locator('option:checked').innerText(),'Use existing app data');
  await scope.selectOption({label:'Whole app'});
  await options.click();
  await consent.waitFor();
  assert.equal(await consent.isChecked(),false);
  assert.ok(await draft.isDisabled(), 'Returning to whole-app discovery needs a new source confirmation');
  await consent.check();
  await draft.click();
  const review = page.getByRole('region',{name:'Whole-app coverage'});
  await review.getByText(/2 project repositories · 2 ready for review/).waitFor();
  await checkLayout('plan');
  await review.getByRole('button', {name:'1 needs setup'}).click();
  const setup = page.getByRole('region', {name:'Needs setup (1)'});
  await setup.getByText('Cancel a guest order', {exact:true}).waitFor();
  await setup.getByText('Provide a pending guest order and its cancellation reference.').waitFor();
  assert.equal(await setup.getByRole('checkbox').count(),0);
  await setup.getByRole('button',{name:'Save & prepare'}).waitFor();
  await checkLayout('setup');
  const more = setup.getByRole('button',{name:'More actions for Cancel a guest order'});
  const saveLater = setup.getByRole('button',{name:'Save for later'});
  const runOption = setup.getByRole('button',{name:'Prepare & run…'});
  assert.equal(await runOption.count(),0);
  await more.press('Enter');
  await page.keyboard.press('Tab');
  assert.ok(await runOption.evaluate(el=>el===document.activeElement));
  await page.keyboard.press('Escape');
  assert.ok(await more.evaluate(el=>el===document.activeElement));
  assert.equal(await more.getAttribute('aria-expanded'),'false');
  await more.click();
  await saveLater.waitFor();
  await checkLayout('menu');
  await setup.getByRole('heading').click();
  assert.equal(await more.getAttribute('aria-expanded'),'false');
  await page.context().grantPermissions(['clipboard-read','clipboard-write'],{origin:new URL(base).origin});
  await more.click();
  await setup.getByRole('button',{name:'Copy setup request'}).click();
  await setup.getByText('Setup request copied.').waitFor();
  const handoff = await page.evaluate(()=>navigator.clipboard.readText());
  assert.ok(handoff.includes('Provide a pending guest order and its cancellation reference.'));
  const params = new URLSearchParams(handoff.split('?').at(-1));
  assert.equal(params.get('project'),project);
  assert.equal(params.get('item'),'setup:0');
  assert.ok(params.get('plan') && params.get('task'));
  await setup.getByText('Source evidence',{exact:true}).click();
  assert.ok(await setup.getByRole('link',{name:'checkout.tsx'}).isVisible());
  const planURL=page.url();
  await btnCoverage();
  await page.goto(planURL);
  await setup.waitFor();
  async function btnCoverage(){
    await page.getByRole('button',{name:'Coverage',exact:true}).click();
    await page.getByRole('region',{name:'From this plan'}).getByText(/Cancel a guest order/).waitFor();
  }
  await message.fill('save the order journey');
  await page.getByRole('button',{name:'Save journey',exact:true}).click();
  await page.getByRole('combobox',{name:/Which journey did you mean/}).selectOption({label:'Cancel a guest order'});
  await page.getByRole('button',{name:'Save selected journey',exact:true}).click();
  await page.getByRole('link',{name:'View saved journey in Coverage'}).click();
  const tracked = page.locator('.journey-card').filter({has:page.getByText('Cancel a guest order',{exact:true})});
  await tracked.getByText('Provide a pending guest order and its cancellation reference.').waitFor();
  assert.equal(await page.locator('.journey-card').count(),1,'Request title is not a tracked journey');
  await page.getByRole('region',{name:'Defined checks'}).getByText('No checks defined').waitFor();
  await checkLayout('coverage');
  await tracked.getByRole('link',{name:'Open source plan'}).click();
  await review.getByText('Repository evidence',{exact:true}).click();
  assert.ok((await review.innerText()).includes('shop/frontend · Order confirmation · checkout.tsx'));
  assert.ok((await review.innerText()).includes('shop/backend · Order confirmation · orders.ts'));
  assert.equal(await review.getByRole('link',{name:'checkout.tsx',exact:true}).first().getAttribute('href'), `https://github.com/shop/frontend/blob/${'a'.repeat(40)}/checkout.tsx`);
  await review.getByText(/Additional source findings/).click();
  assert.ok((await review.innerText()).includes('Guest cancellation'));
  const conversationURL = page.url();
  async function requestJourney(text, button) {
    await message.fill(text);
    await page.getByRole('button',{name:button,exact:true}).click();
    return page.locator('.chat-exchange').filter({has:page.getByText(text,{exact:true})}).last();
  }
  const blocked = await requestJourney('run the guest cancellation journey','Run saved journey');
  // The source calls it "Cancel a guest order"; an unmatched description asks for a choice.
  const picker = page.getByRole('combobox',{name:/Which journey did you mean/});
  await picker.selectOption({label:'Cancel a guest order'});
  await page.getByRole('button',{name:'Run selected journey',exact:true}).click();
  await blocked.getByRole('region',{name:'Required setup'}).getByText('Provide a pending guest order and its cancellation reference.').waitFor();
  await requestJourney('save the track delivery journey','Save journey');
  await page.getByText('Saved “Track delivery” as a separate journey in Coverage.',{exact:true}).waitFor();
  const named = await requestJourney('run the track delivery journey','Run saved journey');
  await named.getByRole('button',{name:'Approve & run 1 check',exact:true}).click();
  await page.getByText('1 passed · 0 failed · 0 unverified · 0 unfinished',{exact:true}).waitFor({timeout:60000});
  const replay = await requestJourney('rerun the track delivery journey','Run saved journey');
  await replay.getByText('1 passed · 0 failed · 0 unverified · 0 unfinished',{exact:true}).waitFor({timeout:60000});
  await replay.getByRole('button',{name:'Open results and evidence'}).click();
  const replayID = new URLSearchParams(page.url().split('?')[1]).get('run');
  const replayRun = await (await fetch(`${base}/api/runs/${replayID}`,{headers:{authorization:'Bearer operator'}})).json();
  assert.deepEqual(replayRun.scenarios.map(s=>s.name), ['Track delivery']);
  assert.equal(replayRun.results[0].step_results.length,3);
  assert.deepEqual(replayRun.plan_scopes[0].needs_setup,['Cancel a guest order']);
  assert.equal(replayRun.plan_scopes[0].omitted.length,1);
  await page.goBack();
  assert.equal(page.url(),conversationURL);
  await page.getByRole('button',{name:'Approve & run 2 checks',exact:true}).click();
  await page.getByText('2 passed · 0 failed · 0 unverified · 0 unfinished',{exact:true}).waitFor({timeout:60000});
  await page.locator('.run-summary').filter({hasText:'2 passed'}).getByRole('button',{name:'Open results and evidence',exact:true}).click();
  await page.getByRole('button',{name:'Discuss these results in Test'}).waitFor();
  const runID = new URLSearchParams(page.url().split('?')[1]).get('run');
  const run = await (await fetch(`${base}/api/runs/${runID}`,{headers:{authorization:'Bearer operator'}})).json();
  assert.equal(run.status,'passed');
  assert.deepEqual(run.plan_scopes[0].needs_setup,['Cancel a guest order']);
  await page.getByRole('region',{name:'Outside this run'}).getByText(/Cancel a guest order/).waitFor();
  await checkLayout('results');
  const visual = page.getByRole('region',{name:'Visual UX review'});
  assert.equal(run.screen_reviews,undefined);
  const receipt = run.results[0].review_screens.find(item=>item.step===3);
  await visual.getByRole('button',{name:'Choose screens'}).click();
  await visual.getByRole('button',{name:'Clear selection'}).click();
  assert.ok(await visual.getByRole('button',{name:'Send 0 screens for review'}).isDisabled());
  await visual.getByRole('checkbox',{name:'Check 1 · Step 3',exact:true}).check();
  await checkLayout('screen-selection');
  await visual.getByRole('button',{name:'Send 1 screen for review'}).click();
  await visual.getByText('The receipt lacks a next step').waitFor();
  await checkLayout('screen-review');
  await visual.getByRole('button',{name:'View Check 1 · Step 3'}).click();
  const viewer = page.getByRole('dialog',{name:'Masked screenshot'});
  await viewer.getByText('Order confirmation',{exact:true}).waitFor();
  assert.equal(await viewer.locator('img').evaluate(async img=>{await img.decode();return img.naturalWidth}),1280);
  await page.keyboard.press('Escape');
  await viewer.waitFor({state:'hidden'});
  const reviewed = await (await fetch(`${base}/api/runs/${runID}`,{headers:{authorization:'Bearer operator'}})).json();
  assert.deepEqual(reviewed.screen_reviews[0].screen_ids,[receipt.sha256]);
  assert.deepEqual(reviewed.results,run.results);
  assert.equal(reviewed.gate,run.gate);
  await page.getByRole('button',{name:'Discuss these results in Test'}).click();
  await message.fill('What did we test?');
  await page.getByRole('button',{name:'Explain result'}).click();
  const answer=page.getByText(/Only the recorded checks are covered/);
  await answer.waitFor();
  assert.match(await answer.innerText(),/WAT/);
  assert.match(await answer.innerText(),/Screen 1 · The receipt lacks a next step/);
  await checkLayout('answer');
  assert.equal((await (await fetch(base+'/api/projects/'+project+'/runs',{headers:{authorization:'Bearer operator'}})).json()).length,3);
  assert.equal(run.results.length,2);
  for (const result of run.results) {
    assert.equal(result.step_results.length,3);
    assert.ok(result.step_results.every(step=>step.status==='passed'));
  }
  // Preparing a saved journey must stop for approval, even if the model has everything.
  await more.click();
  assert.equal(await saveLater.count(),0);
  await runOption.click();
  await page.locator('form').getByRole('button',{name:'Resolve setup & run',exact:true}).waitFor();
  await more.click();
  await setup.getByRole('button',{name:'Prepare journey',exact:true}).click();
  assert.equal(await more.getAttribute('aria-expanded'),'false');
  const prepare = page.getByRole('button',{name:'Prepare for review',exact:true});
  await prepare.waitFor();
  assert.equal(await page.locator('form').getByRole('button',{name:'Resolve setup & run',exact:true}).count(),0);
  await page.getByLabel(/Share relevant code and setup details/).check();
  await checkLayout('prepare');
  await prepare.click();
  await page.getByText(/Setup is ready for review. No checks have run./).waitFor();
  assert.equal((await (await fetch(base+'/api/projects/'+project+'/runs',{headers:{authorization:'Bearer operator'}})).json()).length,3);
  await page.getByRole('button',{name:'Coverage',exact:true}).click();
  await tracked.getByRole('button',{name:'Review checks'}).waitFor();
  await page.evaluate(()=>window.scrollTo(0,0));
  await page.getByRole('heading',{name:'2 of 3 journeys attempted'}).waitFor();
  await page.getByRole('heading',{name:'3 of 3 checks attempted'}).waitFor();
  await page.getByText('1 journey has no checks yet.').waitFor();
  assert.equal(await page.getByRole('button',{name:/Not run/}).count(),0);
  await checkLayout('tracked');
  await page.getByRole('button',{name:'Untested',exact:true}).click();
  assert.equal(await page.locator('.journey-card').count(),1);
  await tracked.getByText('No checks defined').waitFor();
  await page.getByRole('button',{name:'Attempted',exact:true}).click();
  assert.equal(await page.locator('.journey-card').count(),2);
  await page.getByRole('navigation').getByRole('button',{name:'Results',exact:true}).click();
  const all = page.getByRole('button',{name:'All results',exact:true});
  if (await all.isVisible()) await all.click();
  const delivery = page.locator('.history-group').filter({has:page.getByRole('heading',{name:'Track delivery',exact:true})});
  await delivery.getByText('2 runs',{exact:true}).waitFor();
  assert.equal(await page.locator('.history-group').count(),2,'The multi-journey plan stays separate');
  assert.equal(await delivery.locator('.history-attempt:visible').count(),1);
  await delivery.getByText('1 previous attempt').click();
  assert.equal(await delivery.locator('.history-attempt:visible').count(),2);
  await checkLayout('history');
  await delivery.locator('.history-attempt').first().click();
  await page.getByRole('button',{name:'Discuss these results in Test'}).waitFor();
  assert.equal(new URLSearchParams(page.url().split('?')[1]).get('run'), replayID, 'Latest attempt opens its own evidence');
  const getRun = async id => {
    const response = await fetch(`${base}/api/runs/${id}`,{headers:{authorization:'Bearer operator'}});
    assert.ok(response.ok);
    return response.json();
  };
  // The provider returns the original references and only the two additional
  // steps of a new journey. The receipt link requires the approved setup.
  await page.goto(`${base}/#/test?project=${project}`);
  await message.fill(prompt);
  await consent.check();
  await draft.click();
  await review.getByText(/2 reused from approved checks/).waitFor();
  await review.getByText(/1 new with approved setup/).waitFor();
  assert.equal(await page.getByText('From an approved check',{exact:true}).count(),2);
  await page.getByText(/Starts with 3 steps from/).waitFor();
  await checkLayout('reused-checks');
  await page.getByRole('button',{name:'Approve & run 3 checks',exact:true}).click();
  await page.getByText('3 passed · 0 failed · 0 unverified · 0 unfinished',{exact:true}).waitFor({timeout:60000});
  await page.locator('.run-summary').getByRole('button',{name:'Open results and evidence',exact:true}).click();
  const repeated = await getRun(new URLSearchParams(page.url().split('?')[1]).get('run'));
  assert.notEqual(repeated.id,run.id);
  assert.notEqual(repeated.task_id,run.task_id);
  assert.deepEqual(repeated.plan_scopes[0].needs_setup,['Cancel a guest order']);
  assert.equal(repeated.scenarios.length,3);
  for (const scenario of repeated.scenarios) {
    if(scenario.name==='Follow a shipment from a confirmed receipt'){
      const order=run.scenarios.find(s=>s.name==='Place an order and see its confirmation');
      assert.deepEqual(scenario.steps.slice(0,3),order.steps);
      assert.equal(scenario.steps.length,5);
      continue;
    }
    const original = run.scenarios.find(s=>s.name===scenario.name);
    assert.deepEqual(scenario.steps,original.steps);
    assert.equal(scenario.expected_outcome,original.expected_outcome);
  }
  await page.getByRole('navigation').getByRole('button',{name:'Settings'}).click();
  await page.getByRole('button',{name:'Repositories',exact:true}).click();
  await frontend.getByText('Following',{exact:true}).waitFor();
  assert.equal(await page.getByLabel('GitHub repository').count(),0);
  await frontend.getByText('Live read',{exact:false}).waitFor();
  await checkLayout('repositories');
  await frontend.getByRole('button',{name:'Check for changes'}).click();
  await frontend.getByText('No changes since the last check.').waitFor();
  await frontend.getByRole('button',{name:'Find files'}).click();
  assert.equal(await page.getByLabel('GitHub repository').inputValue(),'shop/frontend');
  assert.equal(await page.getByLabel('GitHub token').inputValue(),'');
  assert.equal(await page.getByLabel('File selection').inputValue(),'agent');
  await page.getByRole('button',{name:'Close repository form'}).click();
  await page.getByRole('button',{name:'App & access',exact:true}).click();
  const privateMode = page.getByRole('radio',{name:/Sign-in required/});
  await privateMode.check();
  const findSignIn = page.getByRole('button',{name:'Share & find sign-in'});
  await findSignIn.waitFor();
  await checkLayout('sign-in-source');
  const approval = page.getByRole('button',{name:'Approve & verify sign-in'});
  const signInPath = '**/access/sign-in';
  let writes = 0;
  page.on('request', r=>{if (r.url().endsWith('/access/verify-sign-in')) writes++});
  // Exercise missing evidence independently of the provider fixture.
  await page.route(signInPath, async route => {
    const response=await route.fetch();
    const body=await response.json();
    body.options[0].success_role='';
    body.options[0].success_name='';
    await route.fulfill({response,json:body});
  },{times:1});
  await findSignIn.click();
  await page.getByText('1 detail is missing').waitFor();
  assert.equal(await page.locator('.access-fields input').count(),1);
  assert.equal(await approval.count(),0);
  await checkLayout('sign-in-question');
  await page.getByRole('textbox',{name:'Heading visible after sign-in'}).fill('My orders');
  await page.getByRole('button',{name:'Review sign-in check'}).click();
  await approval.waitFor();
  await page.getByRole('button',{name:'Start over',exact:true}).click();
  await findSignIn.click();
  await approval.waitFor();
  await page.getByText('Account email',{exact:true}).waitFor();
  assert.equal(await page.locator('.access-fields input').count(),0);
  assert.equal(writes,0);
  await checkLayout('sign-in-review');
  await approval.click();
  await page.getByRole('heading',{name:'Browser access verified'}).waitFor({timeout:30000});
  assert.equal(writes,1);
  await checkLayout('sign-in-verified');
  await page.getByRole('button',{name:'Repositories',exact:true}).click();
  await frontend.getByText('More actions').click();
  await frontend.getByRole('button',{name:'Forget saved access for shop/frontend'}).click();
  await frontend.getByText('GitHub · No saved token').waitFor();
  await frontend.getByRole('button',{name:'Disconnect shop/frontend'}).click();
  await frontend.waitFor({state:'detached'});
  assert.equal(await page.getByLabel('GitHub repository').count(),0,'Keep the remaining connection visible');
  await repos.getByText('More actions').click();
  await repos.getByRole('button',{name:'Disconnect shop/backend'}).click();
  await connect.waitFor();
  assert.equal(await page.getByLabel('GitHub repository').inputValue(),'','The empty project starts with a clean form');
  await page.getByRole('button',{name:'App & access',exact:true}).click();
  await privateMode.waitFor();
  await checkLayout('access');
  await page.getByRole('button',{name:'Find a new sign-in'}).click();
  await page.locator('.access-guide').getByRole('button',{name:'Connect a repository'}).waitFor();
  await page.getByRole('button',{name:'Set up manually'}).click();
  await page.getByRole('textbox',{name:'Heading visible after sign-in'}).waitFor();
  assert.equal(await page.getByRole('button',{name:/Verify .*save default/}).count(),0);
  await checkLayout('sign-in');

  // An approved assertion can pass while the error copy still needs attention.
  const create = async (path, body) => {
    const response = await fetch(`${base}/api/projects/${project}/${path}`, {
      method:'POST', headers:{ authorization:'Bearer operator', 'content-type':'application/json' }, body: JSON.stringify(body)
    });
    assert.ok(response.ok, path+' returned '+response.status);
    return response.json();
  };
  const address = await create('scenarios', {
    name:'Reject a short city name', expected_outcome:'City is marked invalid', approved:true,
    steps:[{action:'navigate',path:'/address'}, {action:'fill',locator:{label:'City'},value:'A'},
      {action:'click',locator:{role:'button',name:'Save'}}, {action:'assert_invalid',locator:{label:'City'}}]
  });
  const check = await create('runs', {scenario_ids:[address.id],mode:'blocking'});
  await page.goto(`${base}/#/results?project=${project}&run=${check.id}`);
  const notes = page.getByRole('region',{name:'UX notes'});
  await page.getByText(/Gate passed/).waitFor({timeout:30000});
  await notes.getByText('Too small: expected string to have >=3 characters',{exact:true}).waitFor();
  await notes.getByText('Use at least 3 characters.',{exact:true}).waitFor();
  await notes.getByRole('button',{name:'Open final screenshot'}).click();
  await notes.locator('img').evaluate(img=>img.decode());
  await checkLayout('ux-note');
  const automatic = page.getByRole('region',{name:'Automatic UX reviews'});
  const setUp = automatic.getByRole('button',{name:'Set up automatic reviews'});
  const enable = automatic.getByRole('button',{name:'Turn on automatic reviews'});
  const disable = automatic.getByRole('button',{name:'Turn off automatic reviews'});
  const finished = async id => {
    const until = Date.now()+30000;
    while (Date.now()<until) {
      const run = await getRun(id);
      if (!['queued','running'].includes(run.status) && run.screen_reviews?.[0]?.status !== 'pending') return run;
      await new Promise(resolve=>setTimeout(resolve,200));
    }
    assert.fail('Run did not finish');
  };
  await setUp.click();
  await automatic.getByText(/Names and other page text/).waitFor();
  await checkLayout('automatic-inline');
  await automatic.getByRole('button',{name:'Cancel'}).click();
  await page.getByRole('navigation').getByRole('button',{name:'Settings'}).click();
  await page.getByRole('button',{name:'AI connections',exact:true}).click();
  await setUp.click();
  await automatic.getByText(/up to 12 masked screenshots/).waitFor();
  assert.equal(await automatic.getByRole('combobox',{name:'Connection',exact:true}).locator('option').count(),1);
  assert.equal(await automatic.getByRole('combobox',{name:'Review model',exact:true}).inputValue(),'fixture');
  assert.ok(await enable.isEnabled());
  await checkLayout('automatic-setup');
  // Simulate losing the reply after saving. The UI should read the real
  // state back, without a second write or an incorrect "Off" indicator.
  let settingsWrites = 0;
  const policyURL = `**/api/projects/${project}/screen-review-settings`;
  await page.route(policyURL,async route=>{
    if (route.request().method()!=='PUT') return route.continue();
    settingsWrites++;
    const response = await route.fetch();
    assert.equal(response.status(),200);
    await route.abort('failed');
  });
  await enable.click();
  await disable.waitFor();
  await automatic.getByText(/All distinct screens on new runs/).waitFor();
  await page.unroute(policyURL);
  assert.equal(settingsWrites,1);
  await checkLayout('automatic-on');
  // The operator can leave before the next run even starts.
  await page.getByRole('navigation').getByRole('button',{name:'Test',exact:true}).click();
  const unattended = await create('runs',{scenario_ids:[address.id],mode:'blocking'});
  const withReview = await finished(unattended.id);
  assert.equal(withReview.gate,'pass');
  assert.equal(withReview.screen_reviews.length,1);
  const savedReview = withReview.screen_reviews[0];
  assert.ok(savedReview.automatic);
  assert.equal(savedReview.status,'completed');
  assert.deepEqual(savedReview.batch_sizes,[1]);
  assert.deepEqual(savedReview.screen_ids,withReview.results[0].review_screens.map(s=>s.sha256));
  const beforeReview = await getRun(check.id);
  assert.equal(beforeReview.screen_reviews,undefined,'no retroactive upload');
  await page.goto(`${base}/#/results?project=${project}&run=${check.id}`);
  await disable.waitFor();
  const reviewRun = automatic.getByRole('button',{name:'Review this screen'});
  await reviewRun.click();
  await checkLayout('automatic-confirm');
  await automatic.getByRole('button',{name:'Cancel'}).click();
  assert.equal((await getRun(check.id)).screen_reviews,undefined);
  await reviewRun.click();
  const reviewURL = `**/api/runs/${check.id}/screen-reviews`;
  await page.route(reviewURL,async route=>{
    const response = await route.fetch();
    assert.equal(response.status(),202);
    await route.abort('failed');
  });
  await automatic.getByRole('button',{name:'Start review'}).click();
  await visual.getByText(/Full review · 1 finding · 1 screen/).waitFor();
  await page.unroute(reviewURL);
  const requested = await getRun(check.id);
  assert.equal(requested.screen_reviews.length,1);
  assert.equal(requested.screen_reviews[0].requested,true);
  assert.deepEqual(requested.screen_reviews[0].batch_sizes,[1]);
  assert.deepEqual(requested.results,beforeReview.results);
  // Change only the test target's wording. Recheck the original frozen steps.
  assert.equal((await fetch(target+'/address',{method:'POST'})).status,204);
  await page.getByRole('button',{name:'Recheck a deployment'}).click();
  await page.getByRole('dialog').getByRole('button',{name:'Run 1 check'}).click();
  await page.getByRole('button',{name:'View original run'}).waitFor();
  await page.getByText(/Gate passed/).waitFor({timeout:30000});
  assert.equal(await notes.count(),0);
  await visual.getByText('The city error appears below Save').waitFor();
  await visual.getByText(/Automatic · 1 finding · 1 screen/).waitFor();
  await checkLayout('automatic-result');
  // A quiet review of the same capture leaves the issue in the working list.
  const summary = visual.locator('.issue-toolbar h3');
  await summary.filter({hasText:'1 open · Seen again'}).waitFor();
  const rechecked = page.url();
  await reviewRun.click();
  await automatic.getByRole('button',{name:'Start review'}).click();
  await visual.getByText(/Full review · 0 findings · 1 screen/).waitFor();
  await summary.filter({hasText:'1 open · Awaiting verification'}).waitFor();
  await visual.getByText('The city error appears below Save').waitFor();
  await checkLayout('automatic-open');
  // Move the same visible message above the button on the real test page.
  assert.equal((await fetch(target+'/address?inline=true',{method:'POST'})).status,204);
  const verify = visual.getByRole('button',{name:'Recheck for fixes'});
  await verify.click();
  await page.getByRole('dialog').getByText(/review of the new screenshots/).waitFor();
  await page.keyboard.press('Escape');
  assert(await verify.evaluate(el=>el===document.activeElement));
  await verify.click();
  await page.getByRole('dialog').getByRole('button',{name:'Run 1 check'}).click();
  await summary.filter({hasText:'1 verified fixed'}).waitFor({timeout:30000});
  await visual.getByText('Captured the previously flagged step.').waitFor();
  assert.equal(await verify.count(),0);
  await visual.getByText('The error appears directly below City, before the Save button.').waitFor();
  const pair = visual.locator('.verification-pair img');
  await pair.nth(1).waitFor();
  await pair.evaluateAll(images=>Promise.all(images.map(image=>image.decode())));
  await checkLayout('automatic-fixed');
  for (const name of ['View original · Check 1 · Step 4','View fix · Check 1 · Step 4']) {
    await visual.getByRole('button',{name}).click();
    await viewer.locator('img').evaluate(img=>img.decode());
    await page.keyboard.press('Escape');
    await viewer.waitFor({state:'hidden'});
  }
  await page.goto(rechecked);
  await summary.filter({hasText:'1 open · Awaiting verification'}).waitFor();
  await automatic.getByRole('button',{name:'Change model'}).click();
  await automatic.getByRole('button',{name:'Cancel'}).click();
  await disable.click();
  await setUp.waitFor();
  const afterOff = await create('runs',{scenario_ids:[address.id],mode:'blocking'});
  const manual = await finished(afterOff.id);
  assert.equal(manual.gate,'pass');
  assert.equal(manual.screen_reviews,undefined);
  assert.deepEqual((await getRun(unattended.id)).screen_reviews,[savedReview],'turning off keeps previous findings');
  await page.getByRole('button',{name:'View original run'}).click();
  await notes.getByRole('heading',{name:'1 UX note'}).waitFor();
  await setUp.waitFor();
  await verifyDiscoveredJourneys();
  assert.deepEqual(errors,[]);
} catch(err) {
  console.error((await page.locator('body').innerText()).slice(-4500));
  throw err;
} finally {
  await browser.close();
  worker.kill('SIGTERM');
  await exited;
}

// Start from a fresh project. Only the Git host and model are fixtures.
// Discovery, approvals, browser execution and persisted results are real.
async function verifyDiscoveredJourneys() {
  const headers = {authorization:'Bearer operator','content-type':'application/json'};
  const created = await fetch(base+'/api/projects',{method:'POST',headers,
    body:JSON.stringify({name:'Discover shopping journeys',base_url:target})});
  assert.ok(created.ok);
  const project = (await created.json()).id;
  const root = base+'/api/projects/'+project;
  const read = async endpoint=>{
    const response = await fetch(root+'/'+endpoint,{headers});
    assert.ok(response.ok);
    return response.json();
  };
  await page.goto(base+'/#/settings?project='+project+'&tab=Repositories');
  await page.reload();
  await page.getByLabel('Workspace access token',{exact:true}).fill('operator');
  await page.getByRole('button',{name:'Open workspace',exact:true}).click();
  const area = page.getByRole('region',{name:'Automatic journey discovery'});
  await area.getByRole('button',{name:'Set up discovery'}).click();
  assert.equal(await area.getByRole('checkbox',{name:/Prepare missing setup/}).isChecked(),false);
  await area.getByRole('button',{name:'Turn on discovery'}).click();
  await area.getByText('On',{exact:true}).waitFor();
  for (const role of ['backend','frontend']) {
    if(role==='frontend') await page.getByRole('button',{name:'Add repository',exact:true}).click();
    await page.getByLabel('GitHub repository').fill('shop/'+role);
    await page.getByLabel('Role',{exact:false}).selectOption(role);
    if(role==='frontend') {
      await page.getByLabel('GitHub token').fill('test-private-read-credential');
      await page.getByLabel('Save read access for future scans').check();
    }
    await page.getByRole('button',{name:'Connect repository',exact:true}).click();
    await page.getByText('Connected shop/'+role+'.',{exact:false}).waitFor();
  }
  await area.getByRole('link',{name:'View journeys'}).click({timeout:30000});
  const library = page.getByRole('region',{name:'Journeys from repositories'});
  await library.getByRole('heading',{name:'3 journeys found'}).waitFor();
  const scan = await read('journey-discovery');
  assert.equal(scan.proposal.whole_app.sources.length,2);
  assert.equal((await read('tasks')).length,0);
  assert.equal((await read('coverage')).journeys.length,0);
  assert.equal((await read('runs')).length,0);
  const shipment = library.getByRole('article',{name:'Track delivery'});
  const gap = library.getByRole('article',{name:'Cancel a guest order'});
  await library.getByRole('button',{name:'Needs setup',exact:true}).click();
  assert.equal(await library.getByRole('article').count(),1);
  await gap.getByText('Cancel a guest order',{exact:true}).click();
  await gap.getByText('Provide a pending guest order and its cancellation reference.').waitFor();
  assert.equal(await gap.getByRole('button',{name:'Review & run'}).count(),0);
  await gap.getByRole('button',{name:'Save',exact:true}).click();
  await gap.getByRole('link',{name:'Finish setup'}).waitFor();
  await library.getByRole('button',{name:'All',exact:true}).click();
  const search = library.getByRole('searchbox');
  await search.fill('delivery');
  assert.equal(await library.getByRole('article').count(),1);
  await search.clear();
  await shipment.getByText('Track delivery',{exact:true}).click();
  await shipment.getByText('Source evidence',{exact:true}).click();
  await shipment.getByRole('link',{name:'checkout.tsx'}).waitFor();
  await shipment.getByRole('link',{name:'orders.ts'}).waitFor();
  await checkLayout('discovered-journeys');
  await shipment.getByRole('button',{name:'Review & run'}).click();
  await page.getByRole('region',{name:'Journey evidence'}).waitFor();
  const approval = page.getByRole('button',{name:'Approve & run 1 check',exact:true});
  await approval.waitFor();
  assert.equal(await page.locator('.plan-check').count(),1);
  assert.equal((await read('runs')).length,0);
  await approval.click();
  await page.getByText('1 passed · 0 failed · 0 unverified · 0 unfinished',{exact:true}).waitFor({timeout:60000});
  const runs = await read('runs');
  assert.equal(runs.length,1);
  assert.deepEqual(runs[0].scenarios.map(s=>s.name),['Track delivery']);
  await page.goto(base+'/#/coverage?project='+project+'&view=discovered');
  const checkout = library.getByRole('article',{name:'Place an order and see its confirmation'});
  await checkout.getByRole('button',{name:'Save',exact:true}).click();
  await checkout.getByRole('link',{name:'Review checks'}).waitFor();
  await page.getByRole('link',{name:'Tracked journeys',exact:true}).click();
  await page.getByRole('button',{name:'Finish setup',exact:true}).waitFor();
  await page.getByRole('button',{name:'Review checks',exact:true}).click();
  await page.getByRole('button',{name:'Review checks',exact:true}).click();
  await approval.click();
  await page.getByText('1 passed · 0 failed · 0 unverified · 0 unfinished',{exact:true}).waitFor({timeout:60000});
  const saved = await read('journeys');
  assert.ok(saved.some(j=>j.name==='Place an order and see its confirmation' && j.saved_state==='approved'));
  await page.goto(base+'/#/coverage?project='+project+'&view=discovered');
  await library.getByRole('button',{name:'Review full plan'}).click();
  await page.getByRole('button',{name:'Approve & run 2 checks',exact:true}).waitFor();
  await page.locator('.plan-check').filter({hasText:'Place an order and see its confirmation'})
    .getByRole('button',{name:'View saved journey',exact:true}).waitFor();
  assert.equal((await read('runs')).length,2);
  await page.goto(base+'/#/coverage?project='+project);
  await page.getByRole('button',{name:'Finish setup',exact:true}).waitFor();
  const flags = page.getByRole('region',{name:'From this plan'});
  assert.equal(await flags.getByText(/journeys? needed setup/).count(),0);
  await page.goto(base+'/#/settings?project='+project+'&tab=Repositories');
  const front = page.getByRole('listitem').filter({hasText:'shop/frontend'});
  await front.getByRole('button',{name:'Check for changes'}).click();
  await front.getByText('No changes since the last check.').waitFor();
  assert.equal((await read('journey-discovery')).version,scan.version);
  await front.getByRole('button',{name:'Change revision'}).click();
  await front.getByLabel('Branch, tag or full commit').fill('release');
  await front.getByRole('button',{name:'Verify & save'}).click();
  await area.getByRole('link',{name:'View progress'}).waitFor();
  await area.getByRole('link',{name:'View journeys'}).click({timeout:30000});
  await library.getByRole('heading',{name:'4 journeys found'}).waitFor();
  const updated = await read('journey-discovery');
  assert.equal(updated.proposal.whole_app.reused_checks,2);
  assert.equal(updated.proposal.whole_app.sources[1].ref,'release');
  assert.ok(updated.changes['ready:2']==='new');
  await library.getByRole('article',{name:'Follow a shipment from a confirmed receipt'}).getByText('New',{exact:true}).waitFor();
  await checkout.getByRole('link',{name:'Run saved journey'}).waitFor();
  await checkLayout('discovered-updated');
  const prepare = library.getByRole('region',{name:'Journey preparation'});
  const beforeSetup = await read('tasks');
  // Drop the reply after the server has queued the job. The page must
  // recover using status reads without issuing a second paid request.
  let starts = 0;
  const preparationRoute = root+'/journey-discovery/prepare';
  await page.route(preparationRoute, async route=>{
    starts++;
    assert.equal(route.request().postDataJSON().action,'start');
    const accepted = await route.fetch();
    assert.ok(accepted.ok());
    await route.abort('connectionreset');
  });
  await prepare.getByRole('button',{name:'Prepare missing setup'}).click();
  await prepare.getByRole('button',{name:'1 newly ready'}).click({timeout:25000});
  await page.unroute(preparationRoute);
  assert.equal(starts,1);
  assert.equal(await library.getByRole('alert').count(),0);
  assert.equal(await library.getByRole('article').count(),1);
  await gap.getByText('Cancel a guest order',{exact:true}).click();
  await gap.getByText('Place a fresh guest order and cancel it from its receipt.').waitFor();
  await gap.getByText('5 test steps',{exact:true}).click();
  await gap.getByText('Check that the page shows “Order cancelled”').waitFor();
  await checkLayout('discovered-prepared');
  const prepared = await read('journey-discovery');
  assert.equal(prepared.ready_count,4);
  assert.notEqual(prepared.version,updated.version);
  assert.equal(prepared.proposal.whole_app.preparation.items[0].status,'ready');
  assert.deepEqual(await read('tasks'),beforeSetup);
  assert.deepEqual(await read('journeys'),saved);
  assert.equal((await read('runs')).length,2);
  await gap.getByRole('button',{name:'Review & run'}).click();
  await approval.waitFor();
  assert.equal(await page.locator('.plan-check').count(),1);
  const preparedReview = page.url();
  await page.goto(base+'/#/coverage?project='+project+'&view=discovered');
  await library.getByRole('link',{name:'Settings',exact:true}).click();
  await area.getByRole('button',{name:'Manage',exact:true}).click();
  await area.getByRole('button',{name:'Turn off discovery'}).click();
  await area.getByRole('button',{name:'Turn off discovery'}).click();
  await area.getByRole('button',{name:'Set up discovery'}).waitFor();
  assert.equal((await read('journey-discovery')).status,'off');
  assert.deepEqual(await read('journeys'),saved);
  assert.equal((await read('runs')).length,2);
  await page.goto(preparedReview);
  await approval.click();
  await page.getByText('1 passed · 0 failed · 0 unverified · 0 unfinished',{exact:true}).waitFor({timeout:60000});
  assert.equal((await read('runs')).length,3);
}
