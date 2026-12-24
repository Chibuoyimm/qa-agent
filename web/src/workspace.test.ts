import test from 'node:test'
import assert from 'node:assert/strict'
import { shortTitle, requestsWholeApp, coverageGroups, coverageSummary, groupRuns, runJourneyID, runCounts, requiresPlanRevision, scenarioInput, journeyStages, planAnswerPrompt, stepLabel, assertionKey } from './workspace.ts'
import { editJourneyRequest, continuesJourneyEdit, runJourneyReference, saveJourneyReference, validateScenario } from './api.ts'
import type { CoverageData, JourneyDiscovery, Run, Scenario, ScreenIssue, SourceSurvey, Step } from './api.ts'
import { discoveryItems, isTracked, preparationActivity, preparationTitle } from './journeyDiscovery.ts'
import { uxCopy, uxLabel, uxCount, uxSummary } from './uxNotes.ts'
import { initialSelection, issueGroups, lastSuccessfulReview, orderedFindings, recheckCoverage, reviewCaptures, reviewedImages, reviewSummary, reviewConnections, sourceLabel } from './screenReview.ts'

test('explicit edits draft changes while independent run, copy and plan messages keep their own actions', () => {
  assert.deepEqual(editJourneyRequest('Edit the offer acceptance journey to test a notification.'), {reference:'offer acceptance'})
  assert.deepEqual(editJourneyRequest('Could you please update our saved “Checkout” flow and run it?'), {reference:'Checkout'})
  assert.deepEqual(editJourneyRequest('Remove the withdrawal step from the cancellation journey'), {})
  assert.deepEqual(editJourneyRequest('Change the expected error message for an invalid password.'), {})
  assert.deepEqual(editJourneyRequest('In the checkout journey, also verify the success receipt.'), {reference:'checkout'})
  assert.deepEqual(editJourneyRequest('I’d like to edit the signup flow'), {reference:'signup'})
  for (const message of ['Add a new journey for checkout', 'Run the payment journey', 'Save this journey', 'Add payment as a new journey', 'Can we test sign in?', 'Revise the check “Sign in”. The required outcome is now happy.', 'How do I edit this journey?']) {
    assert.equal(editJourneyRequest(message), undefined)
  }
})

test('open drafts and clarification replies keep scope without hijacking unrelated commands', () => {
  assert(continuesJourneyEdit('Also check for a receipt.'))
  assert(continuesJourneyEdit('Can we also check for a receipt?'))
  assert(continuesJourneyEdit('Change the expected error message to “An account is required.”'))
  assert(!continuesJourneyEdit('Change the expected error message for an invalid password.'))
  assert(!continuesJourneyEdit('Could you edit the checkout journey?'))
  assert(continuesJourneyEdit('Instead use the current account.'))
  assert(continuesJourneyEdit('The new message is “This offer expired”.', true))
  assert(!continuesJourneyEdit('The new message is “This offer expired”.'))
  for (const message of ['Run the checkout journey', 'Save the refund journey', 'Edit the checkout journey', 'Test sign in', 'Run all approved checks', 'Why did it fail?']) {
    assert(!continuesJourneyEdit(message, true), message)
  }
})

test('preparation explains long requests and stops reporting elapsed time while paused', () => {
  const current = {status:'working' as const, activity:'Reviewing steps', total:3, finished:1, ready:1, partial:0}
  assert.equal(preparationActivity(current), 'Reviewing steps')
  assert.equal(preparationActivity({...current,activity_seconds:59}), 'Reviewing steps')
  assert.equal(preparationActivity({...current,activity_seconds:129}), 'Reviewing steps · 2 min elapsed')
  assert.equal(preparationActivity({...current,status:'paused',activity_seconds:185}), '')
  assert.equal(preparationTitle({...current,status:'queued',resume_at:'2026-12-23T12:00:00Z'}), 'Waiting for repository access')
  assert.equal(preparationTitle({...current,status:'queued'}), 'Setup queued')
})

test('recheck previews put flagged steps first and show gaps even on identical visits', () => {
  const run: Run = {
    id:'retry', project_id:'app', base_url:'https://example.test', mode:'advisory', status:'passed', gate:'pass',
    created_at:'2026-12-22', scenarios:[scenario('a'),scenario('b')], priority_screen_steps:{a:[5], b:[3,7]},
    results:[
      {scenario_id:'b',status:'passed',message:'OK',duration_ms:10,artifacts:[],review_screens:[{step:3,sha256:'home'}]},
      {scenario_id:'a',status:'passed',message:'OK',duration_ms:12,artifacts:[],review_screens:[{step:1,sha256:'start'},{step:3,sha256:'home'},{step:5,sha256:'home'}]},
    ],
  }
  const captures = reviewCaptures(run)
  assert.deepEqual(captures.map(c=>c.id),['home','start'])
  assert.equal(sourceLabel(captures[0]),'Check 1 · Step 5 · +2 more')
  assert.deepEqual(recheckCoverage(run),{total:3,saved:2,missing:['Check 2 · Step 7']})
  assert.equal(recheckCoverage({...run,status:'cancelled'}),undefined)
  assert.equal(recheckCoverage({...run,priority_screen_steps:undefined}),undefined)
})

test('visual findings follow the submitted screen order across shared and excluded captures', () => {
  const run: Run = {
    id:'run', project_id:'app', base_url:'https://example.test', mode:'blocking', status:'passed', gate:'pass',
    created_at:'2026-12-21', scenarios:[scenario('a'),scenario('b')],
    results:[
      {scenario_id:'b',status:'passed',message:'OK',duration_ms:10,artifacts:[],review_screens:[{step:2,sha256:'home'},{step:4,sha256:'done'}]},
      {scenario_id:'a',status:'passed',message:'OK',duration_ms:12,artifacts:[],review_screens:[{step:1,sha256:'home'},{step:3,sha256:'left-out'}]},
    ],
  }
  assert.equal(reviewSummary(run),'')
  const captures = reviewCaptures(run)
  assert.deepEqual(captures.map(c => c.id),['home','left-out','done'])
  assert.equal(sourceLabel(captures[0]),'Check 1 · Step 1 · +1 more')
  const completed = {
    id:'review',run_id:run.id,provider:'openai' as const, model:'vision',created_at:'2026-12-22',
    status:'completed' as const,screen_ids:['done','home'],screen_labels:['Confirmation','Start'],findings:[{
      screen:1,category:'layout' as const,priority:'medium' as const,title:'Clipped button',
      observation:'Only half the button appears.',impact:'Hard to read.',suggestion:'Allow wrapping.',
    }],
  }
  const reviewed = reviewedImages(completed,captures)
  assert.deepEqual(reviewed.map(image => [image.id,image.label]),[['done','Confirmation'],['home','Start']])
  assert.equal(sourceLabel(reviewed[0]),'Check 2 · Step 4')
  run.screen_reviews = [completed,completed]
  assert.deepEqual([...initialSelection(run,captures).selectedIDs],['left-out'])
  const many = Array.from({length:20}, (_, i) => ({id: String(i), sources:[]}))
  assert.equal(initialSelection(run,many).selectedIDs.size,12)
  run.screen_reviews.unshift({...completed,screen_ids:['left-out'],status:'failed'})
  assert.deepEqual([...initialSelection(run,captures).selectedIDs],['left-out'])
  const other = { ...run, project_id:'elsewhere', screen_reviews:[{...completed,model:'other',created_at:'2026-12-24'}] }
  const earlier = { ...run, screen_reviews:[{...completed,model:'prior',created_at:'2026-12-01'}] }
  assert.equal(lastSuccessfulReview([earlier, other, run], 'app'), completed)
  assert.equal(lastSuccessfulReview([other], 'app'), undefined)
  run.screen_reviews.shift()
  assert.equal(reviewSummary(run),'1 visual finding')
  assert.equal(uxCount(run),0)
  run.screen_reviews.unshift({...completed,findings:[],status:'pending'})
  assert.equal(reviewSummary(run),'Reviewing screens…')
  run.screen_reviews[0].status = 'failed'
  assert.equal(reviewSummary(run),'Screen review unavailable')
  run.screen_reviews[0].status = 'completed'
  assert.equal(reviewSummary(run),'No visual issues flagged')
  run.screen_reviews[0] = { ...completed, automatic:true, status:'pending', queued:true }
  assert.equal(reviewSummary(run),'Screen review queued')
  run.screen_reviews[0] = { ...completed, automatic:true, status:'skipped', reason:'No captures.' }
  assert.equal(reviewSummary(run),'Screen review skipped')
  run.screen_reviews = [{ ...completed, status:'pending', requested:true, screen_ids:['done','left-out','home'],
    screen_labels:['Confirmation'], batch_sizes:[1], queued:true }]
  assert.equal(reviewSummary(run),'1 of 3 screens reviewed…')
  assert.deepEqual([...initialSelection(run,captures).selectedIDs],['home','left-out'])
  run.screen_reviews[0] = { ...run.screen_reviews[0], status:'failed', screen_labels:['Confirmation','','Start'], batch_sizes:[1,1] }
  assert.equal(reviewSummary(run),'Partial UX review · 2 of 3 screens')
  assert.deepEqual(reviewedImages(run.screen_reviews[0], captures), reviewed.map((image,index) => ({...image, batch:index+1})))
  assert.deepEqual([...initialSelection(run,captures).selectedIDs],['left-out'])
  run.screen_reviews[0].findings = [...completed.findings, { ...completed.findings[0], screen:3, priority:'high' }]
  assert.deepEqual(orderedFindings(run.screen_reviews[0]).map(group=>group[0].screen),[3,1])
  assert.equal(run.screen_reviews[0].findings[0].screen,1)
  run.screen_reviews[0].finding_groups = [[2,1]]
  assert.deepEqual(orderedFindings(run.screen_reviews[0]).map(group=>group.map(f=>f.screen)),[[3,1]])
  assert.equal(reviewSummary(run),'Partial UX review · 2 of 3 screens')
  run.screen_reviews[0] = {...completed, batch_sizes:[1,1], findings:[...completed.findings,
    {...completed.findings[0], screen:2, same_as:1, title:'Submit action below fold'}], finding_groups:[[1,2]]}
  assert.equal(reviewSummary(run),'1 visual finding')
  assert.equal(orderedFindings(run.screen_reviews[0])[0][1].title,'Submit action below fold')
})

test('an empty or failed latest review cannot clear unresolved visual findings from run summaries', () => {
  const earlier: ScreenIssue = {
    id:'a',status:'unverified',first_seen:'2026-12-20',last_seen:'2026-12-20',priority:'high',evidence:[],
  }
  const run: Run = {
    id:'check', source_run_id:'original', project_id:'app', base_url:'https://example.test', mode:'blocking',
    status:'passed', gate:'pass', created_at:'2026-12-22', scenarios:[], results:[], screen_issues:[earlier],
  }
  assert.equal(reviewSummary(run), '1 open visual finding · 1 awaiting verification')
  run.screen_reviews = [{id:'later',run_id:run.id,model:'vision',provider:'openai',status:'completed',
    screen_ids:['new'],screen_labels:['New screen'],created_at:run.created_at,findings:[]}]
  assert.equal(reviewSummary(run), '1 open visual finding · 1 awaiting verification')
  run.screen_reviews[0].status = 'failed'
  assert.equal(reviewSummary(run), 'Screen review unavailable · 1 open visual finding · 1 awaiting verification')
  run.screen_reviews[0].status = 'completed'
  const fixed: ScreenIssue = {...earlier,id:'f',status:'fixed'}
  const fresh: ScreenIssue = {...earlier,id:'b',status:'new',priority:'low'}
  const back: ScreenIssue = {...earlier,id:'c',status:'reopened',priority:'medium'}
  run.screen_issues = [fresh,fixed,earlier,back]
  assert.deepEqual(issueGroups(run.screen_issues),{open:[earlier,back,fresh],fixed:[fixed],fresh:1,waiting:1,repeated:1})
  assert.equal(reviewSummary(run), '3 open visual findings · 1 awaiting verification · 1 verified fixed')
  run.screen_issues = [fixed]
  assert.equal(reviewSummary(run), '1 verified fixed')
})

test('screen reviews offer only active sharing connections or explicitly configured API models', () => {
  const account = {id:'active',email:'',label:'Work',connected:true,sharing:true}
  const config = {
    provider:'openai' as const,models:[],managed_available:false,byok_available:false,
    chatgpt:{enabled:true,active_profile_id:account.id,profiles:[account,{...account,id:'other'}]},
    opencode_enabled:true, providers:[
      {provider:'opencode-go' as const,models:['text'],managed_available:true,byok_available:false},
      {provider:'google' as const,models:['vision'],managed_available:true,byok_available:true},
      {provider:'anthropic' as const,models:[],managed_available:false,byok_available:true},
    ],
  }
  assert.deepEqual(reviewConnections(config).map(c=>[c.mode,c.provider]),[['chatgpt','openai'],['managed','google'],['byok','google']])
  assert.deepEqual(reviewConnections(config,true).map(c=>[c.mode,c.provider]),[['chatgpt','openai'],['managed','google']])
  account.sharing = false
  assert.ok(reviewConnections(config).every(c=>c.provider==='google'))
  config.providers[1].managed_available = false
  assert.deepEqual(reviewConnections(config,true),[])
})

test('UX notes keep the observed limit separate from suggestions, status and coverage', () => {
  const note = { step: 5, kind: 'technical_max_length', limit: 128 } as const
  const original: Run = {
    id: 'run', project_id: 'app', base_url: 'https://example.test', mode: 'blocking', status: 'passed', gate: 'pass',
    created_at: '2026-12-21', scenarios: [scenario('a')],
    results: [{ scenario_id: 'a', status: 'passed', message: 'OK', duration_ms: 5, artifacts: [] }],
  }
  const recheck = { ...original, results: [{ ...original.results[0], ux_notes: [note] }] }
  assert.equal(uxCount(original), 0)
  assert.equal(uxSummary(original), '')
  assert.equal(uxSummary(recheck), '1 UX note · Explain the character limit in plain language')
  assert.equal(uxLabel(uxCount(recheck)), '1 UX note')
  assert.equal(uxLabel(3), '3 UX notes')
  assert.deepEqual(runCounts(original), runCounts(recheck))
  assert.equal(uxCopy(note).observed, 'Too big: expected string to have <=128 characters')
  assert.equal(uxCopy(note).suggestion, 'Use 128 characters or fewer.')
  assert.equal(uxCopy({ step: 2, kind: 'technical_min_length', limit: 1 }).suggestion, 'Use at least 1 character.')
  for (const kind of ['exception', 'raw_error', 'technical_type'] as const) {
    assert.equal(uxCopy({ step: 3, kind }).observed, undefined)
    assert.ok(uxCopy({ step: 3, kind }).suggestion)
  }
})
test('form assertions keep the actual field and alert when reviewed or edited', async () => {
  const { validateScenario, defaultStep } = await import('./api.ts')
  const email = { action: 'assert_invalid', locator: { label: 'Email address' } } as const
  const message = { ...defaultStep('assert_alert'), value: 'Enter an email address.' }
  const check = { name: 'Empty email', description: '', expected_outcome: 'Show the email error', approved: true, steps: [email, message] }
  const saved = validateScenario(check)
  assert.deepEqual(saved.steps, check.steps)
  assert.match(stepLabel(saved.steps[0]), /Email address.*invalid/)
  assert.match(stepLabel(saved.steps[1]), /Enter an email address\./)
  assert.notEqual(assertionKey(saved.steps), assertionKey([email, { ...message, value: 'Something else' }]))
  for (const step of [
    { ...message, value: ' ' }, { ...message, value: '😀'.repeat(1001) }, { ...message, locator: email.locator },
    { ...message, secret_env: 'QA_TEST_USER' }, { ...email, value: 'x' }, defaultStep('assert_invalid'),
    { action: 'assert_path', path: '/login?returnTo=/app' }
  ]) assert.throws(() => validateScenario({ ...check, steps: [step] }))
})
test('partial answers preserve their question numbers and ignore empty responses', () => {
  assert.equal(planAnswerPrompt(['', '  ', '\n']), '')
  assert.deepEqual(planAnswerPrompt([' /dashboard ', '', 'Check the heading\nand the balance.']).split('\n').slice(1), [
    '1. /dashboard', '3. Check the heading', 'and the balance.',
  ])
})
test('request titles keep the outcome, including text past the seventh word', () => {
  assert.equal(
    shortTitle('Check that a signed-in user can see the “Recent requests” heading on their dashboard. Keep this read-only.'),
    'A signed-in user can see the “Recent requests” heading on their dashboard',
  )
  assert.equal(shortTitle('Please test invoices at shop.example.com on v1.2!'), 'Invoices at shop.example.com on v1.2')
  assert.equal(shortTitle('Test the whole app end to end'), 'The whole app end to end')
  const long = shortTitle('Verify that ' + '📦'.repeat(100))
  assert.ok(long.endsWith('…'))
  assert.ok(new TextEncoder().encode(long).length <= 200)
  assert.equal(new TextDecoder().decode(new TextEncoder().encode(long)), long)
})
const scenario = (id: string, journey_id = ''): Scenario => ({ id, journey_id, project_id: 'app', name: id, description: '', expected_outcome: 'Independent expected outcome', approved: true, steps: [], created_at: '' })

test('discovery separates suggestions from saved and approved journeys and cites only relevant files', () => {
  const source: SourceSurvey = {
    source_id:'ui', repository:'shop/ui', role:'frontend', provider:'github', ref:'main', commit_sha:'a', status:'live',
    paths:['cart.ts','list.ts'], gaps:[], journeys:[
      {name:'Checkout',evidence:'Cart',paths:['cart.ts']},
      {name:'Payment',evidence:'Receipt',paths:['cart.ts']},
      {name:'Search',evidence:'Results',paths:['list.ts']},
    ],
  }
  const check = {...scenario('checkout'),steps:[{action:'navigate',path:'/cart'}] as Step[]}
  const scan: JourneyDiscovery = {
    status:'ready', changes:{'setup:0':'new'}, proposal:{
      provider:'openai',model:'fixture',context_sha256:'',questions:[],assumptions:[],
      scenarios:[{...check,approved:false},{...check,name:'Results',approved:false,steps:[{action:'navigate',path:'/list'}]}],
      whole_app:{sources:[source,{...source,source_id:'api',role:'backend',repository:'shop/api',
        journeys:[{name:'Payment',evidence:'Payment response',paths:['pay.go']}]}],
        coverage:[['R1.J1','R1.J2','R2.J1'],['R1.J3']],
        needs_setup:[{name:'Refund',missing_setup:['Test order'],expected_outcome:'Refunded',source_refs:['R2.J1']}]},
    },
  }
  const data: CoverageData = {
    scenarios:[{...check,name:'Earlier checkout',steps:[{path:'/cart',action:'navigate'}]}],checks:[],
    journeys:[{id:'list',project_id:'app',name:'RESULTS',created_at:'',saved_plan:{
      task_id:'task',turn_id:'turn',item:'ready:0',expected_outcome:check.expected_outcome,steps:[{action:'navigate',path:'/old-list'}],
    }}],
  }
  const [refund, checkout, results] = discoveryItems(scan,data)
  assert.deepEqual([refund,checkout,results].map(isTracked),[false,true,true])
  assert.deepEqual(refund.missing,['Test order'])
  assert.equal(refund.change,'new')
  assert.equal(refund.steps.length,0)
  assert.equal(checkout.reused,true)
  assert.deepEqual(checkout.evidence.map(e=>e.paths),[['cart.ts'],['pay.go']])
  assert.deepEqual(checkout.evidence[0].aliases,['Checkout','Payment'])
  assert.equal(results.savedDiffers,true)
  assert.equal(results.tracked?.id,'list')
  assert.equal(results.reused,false)
  assert.deepEqual(results.evidence.map(e=>e.paths),[['list.ts']])
  assert.deepEqual(discoveryItems({status:'queued'},data),[])
  scan.proposal!.whole_app!.preparation = {
    completed_at: '2026-12-23', target: 'https://example.test', items: [
      {status:'partial', item:'setup:0', summary:'Can open the refund form.', check:{...check,name:'Refund form',approved:false},
        sources:[{repository:'shop/api',role:'backend',commit:'a',paths:['refund.go']},
          {repository:'shop/ui',role:'frontend',commit:'older',paths:['old.ts']}]},
      {status:'ready', item:'ready:1', summary:'Reused the customer profile.'},
    ],
  }
  const updated = discoveryItems(scan,data)
  assert.equal(updated[0].preparation?.check?.name, 'Refund form')
  assert.equal(updated[0].steps.length, 0, 'a partial must not count toward full coverage')
  assert.deepEqual(updated[0].evidence.map(e=>e.paths), [['pay.go','refund.go']])
  assert.equal(updated[1].preparation, undefined)
  assert.equal(updated[2].preparation?.status, 'ready')
})

test('prepared steps round-trip, describe simulated behavior and reject unsafe fields', () => {
  const good: Step[] = [
    {action:'click_with_failure', locator:{role:'button',name:'Save'}, path:'/update', value:'503'},
    {action:'assert_page_text', value:'Try again'},
    {action:'assert_http_status', path:'/receipt', value:'404'},
    {action:'assert_print', test_id:'print'},
    {action:'assert_control_state', locator:{role:'switch', name:'Product email'}, value:'unchecked'},
    {action:'assert_control_state', test_id:'alerts', value:'disabled'},
    {action:'assert_link_path', path:'/orders/123'},
    {action:'assert_option_unavailable', locator:{label:'Destination'}, value:'B'},
  ]
  const draft = { name:'Ready', description:'', expected_outcome:'Status shown', approved:true, steps:good }
  assert.deepEqual(validateScenario(draft).steps, good)
  assert.match(stepLabel(good[0]), /simulate HTTP 503/)
  assert.match(stepLabel(good[1]), /Try again/)
  assert.match(stepLabel(good[2]), /404/)
  assert.match(stepLabel(good[3]), /without printing/)
  assert.match(stepLabel(good[4]), /is off/)
  assert.match(stepLabel(good[5]), /is disabled/)
  assert.match(stepLabel(good[6]), /visible link to \/orders\/123/)
  assert.match(stepLabel(good[7]), /cannot be selected/)
  for (const value of ['', 'a'.repeat(301), 'abc\n']) {
    assert.throws(() => validateScenario({...draft, steps:[{...good[7],value}]}))
  }
  for (const path of ['//other.test', '/other?q=1', '/orders/{{unknown}}']) {
    assert.throws(() => validateScenario({...draft, steps:[{action:'assert_link_path', path}]}))
  }
  for (const bad of [{...good[0], value:'200'}, {...good[0], path:'//other.test'}, {...good[1], test_id:'invalid'},
    {...good[2], path:'https://other.test'}, {...good[2], value:'500'}, {...good[3], value:'bad'},
    {...good[4], value:'mixed'}, {...good[5], path:'/'}]) {
    assert.throws(() => validateScenario({...draft, steps:[bad, good[1]]}))
  }
})
test('coverage includes untested journeys, drafts without runs, and older ungrouped checks', () => {
 const check = scenario('existing','checkout')
 const data: CoverageData = { journeys: [{id:'checkout',name:'Checkout',project_id:'app',created_at:''},{id:'login',name:'Sign in',project_id:'app',created_at:''}], scenarios: [check,scenario('draft','login'),scenario('legacy')], checks:[{scenario:check,result:{scenario_id:'existing',status:'passed',message:'',duration_ms:1,artifacts:[]},run_id:'latest',base_url:'https://preview.example',finished_at:''}] }
 const groups = coverageGroups(data)
 assert.equal(groups.find(group => group.id === 'checkout')?.executed,1)
 assert.equal(groups.find(group => group.id === 'login')?.executed,0)
 assert.equal(groups.find(group => group.id === '')?.checks[0].scenario.id,'legacy')
 // An inconclusive attempt is distinct from both an earlier verification and a never-attempted check.
 data.checks[0].result.status='blocked'
 assert.equal(coverageGroups(data).find(group => group.id === 'checkout')?.executed,0)
 assert.equal(coverageGroups(data)[0].attempted,1)
 data.checks[0].last_verified={run_id:'earlier',base_url:'https://staging.example',finished_at:'yesterday',status:'passed'}
 assert.equal(coverageGroups(data)[0].executed,1)
 assert.equal(coverageGroups(data)[0].checks[0].latest?.result.status,'blocked')
})
test('one check can support two journeys while a third still needs setup', () => {
  const check = scenario('buy', 'basket')
  const data: CoverageData = {
    journeys: ['basket','payment','returns'].map(id => ({ id, name:id, project_id:'app', created_at:'' })),
    scenarios: [check],
    checks: [{ scenario:check, saved_journey_ids:['payment'], run_id:'run', base_url:'https://app.example', finished_at:'',
      result:{ scenario_id:check.id, status:'passed', message:'', duration_ms:1, artifacts:[] } }],
  }
  const summary = coverageSummary(coverageGroups(data))
  assert.equal(summary.journeyCount, 3)
  assert.deepEqual(summary.untested.map(group => group.name), ['returns'])
  assert.equal(summary.checkCount, 1)
  assert.equal(summary.attempted, 1)
  assert.deepEqual(summary.outcomes, [{label:'Passed',count:1}])
  data.scenarios.push(scenario('other'))
  data.checks[0].result.status = 'blocked'
  const blocked = coverageSummary(coverageGroups(data))
  assert.equal(blocked.attempted, 1)
  assert.equal(blocked.checkCount, 2)
  assert.deepEqual(blocked.outcomes, [{label:'Inconclusive',count:1},{label:'Not run',count:1}])
})
test('history groups by the saved journey even when a check comes from another request', () => {
  const first = { id:'a', project_id:'shop', task_id:'old', created_at:'1', scenarios:[scenario('buy','orders')] } as Run
  const repeat = { ...first, id:'b', task_id:'new', created_at:'2', saved_journey_id:'orders', scenarios:[scenario('buy','elsewhere')] }
  const recheck = { ...first, id:'c', source_run_id:'b', created_at:'3', scenarios:repeat.scenarios }
  const unrelated = { ...repeat, id:'d', created_at:'4', saved_journey_id:'other' }
  const groups = groupRuns([first, recheck, unrelated, repeat])
  assert.deepEqual(groups.map(group => group.map(run => run.id)), [['d'], ['c','b','a']])
  assert.equal(runJourneyID(repeat), 'orders')
})

test('history keeps mixed plans, their partial retries and unassigned runs out of journey groups', () => {
  const single = { id:'a', project_id:'app', created_at:'1', scenarios:[scenario('check','one')] } as Run
  const mixed = { ...single, id:'b', created_at:'2', scenarios:[...single.scenarios,scenario('next','two')] }
  const retry = { ...single, id:'c', source_run_id:mixed.id, created_at:'3' }
  const orphan = { ...single, id:'d', source_run_id:'missing', created_at:'4' }
  const plain = { ...single, id:'e', created_at:'5', scenarios:[scenario('check')] }
  const another = { ...plain, id:'f', created_at:'6' }
  assert.deepEqual(groupRuns([single,mixed,retry,orphan,plain,another]).map(group => group.map(r=>r.id)),
    [['f'],['e'],['d'],['c','b'],['a']])
  assert.equal(runJourneyID(mixed), undefined)
})
test('cancelled/partial runs identify unfinished checks separately from assertion results', () => {
 const run={scenarios:[scenario('a'),scenario('b'),scenario('c')],results:[{scenario_id:'a',status:'passed'},{scenario_id:'b',status:'error'}]} as Run
 assert.deepEqual(runCounts(run),{passed:1,failed:0,blocked:0,error:1,incomplete:1})
})

test('changed prose requires revised assertions, not just altered navigation', async () => {
 const {requiresPlanRevision}=await import('./workspace.ts')
 const original={...scenario('button'),expected_outcome:'Button says Sign in',steps:[{action:'navigate',path:'/'},{action:'assert_text',test_id:'submit',value:'Sign in'}]} as Scenario
 const draft={...original,expected_outcome:'Button says Continue'}
 assert.equal(requiresPlanRevision(original,draft),true)
 assert.equal(requiresPlanRevision(original,{...draft,steps:[{action:'navigate',path:'/login'},original.steps[1]]}),true)
 assert.equal(requiresPlanRevision(original,{...draft,steps:[original.steps[0],{...original.steps[1],value:'Continue'}]}),false)
})
test('comparison distinguishes fixed, new failures, still failing and missing proof', async () => {
 const {compareRuns}=await import('./workspace.ts')
 const before={id:'one',created_at:'1',scenarios:['a','b','c','d'].map(id=>scenario(id)),results:[{scenario_id:'a',status:'failed'},{scenario_id:'b',status:'passed'},{scenario_id:'c',status:'failed'},{scenario_id:'d',status:'failed'}]} as Run
 const after={...before,id:'two',source_run_id:'one',created_at:'2',results:[{scenario_id:'a',status:'passed'},{scenario_id:'b',status:'failed'},{scenario_id:'c',status:'failed'}]} as Run
 assert.deepEqual(compareRuns(before,after).map(r=>r.changed),['Now passing','New failure','Still failing','Unverified'])
 const third={...after,id:'three',source_run_id:'two',created_at:'3'}
 assert.equal(groupRuns([third,after,before]).length,1)
 assert.equal(groupRuns([third,after,before])[0].length,3)
})

test('accessible assertions retain their target through validation and revision review', async () => {
 const {validateScenario}=await import('./api.ts')
 const original={...scenario('accessible'),expected_outcome:'Denied',steps:[{action:'assert_visible',locator:{role:'heading',name:'Denied'}}]} as Scenario
 const changed={...original,expected_outcome:'Allowed',steps:[{action:'assert_visible',locator:{role:'heading',name:'Allowed'}}]} as Scenario
 assert.equal(requiresPlanRevision(original, {...original,expected_outcome:'Allowed'}),true)
 assert.equal(requiresPlanRevision(original, changed),false)
 const validated = validateScenario({...scenarioInput(changed),steps:[{action:'fill',locator:{label:'Password'},secret_env:'QA_TEST_PASSWORD'},...changed.steps]})
 assert.deepEqual(validated.steps[0].locator,{label:'Password'})
 assert.throws(()=>validateScenario({...scenarioInput(changed),steps:[{action:'assert_visible',locator:{role:'heading',name:'Allowed'},test_id:'other'}]}))
})

test('journey import preserves bindings and progress separates skipped stages from cleanup', async()=>{
 const {validateScenario}=await import('./api.ts')
 const {journeyStages}=await import('./workspace.ts')
 const draft=validateScenario({name:'A trade',description:'',expected_outcome:'Amount is exactly 1000',approved:true,steps:[{action:'prepare_fixture',value:'local_test'},{action:'phase',value:'Create'},{action:'use_actor',value:'buyer'},{action:'capture_id',path:'/requests/',save_as:'request_id'},{action:'assert_json_number',path:'/api/requests/{{request_id}}',json_pointer:'/amount',value:'1000'},{action:'phase',value:'Accept'},{action:'click',locator:{role:'button',name:'Accept'}},{action:'cleanup_fixture',value:'local_test'}]})
 assert.equal(draft.steps[4].path,'/api/requests/{{request_id}}')
 const result={scenario_id:'flow',status:'failed',step_results:draft.steps.map((s,i)=>({index:i,action:s.action,status:i<4||i===7?'passed':i===4?'failed':'not_run',duration_ms:1}))} as Run['results'][number]
 assert.deepEqual(journeyStages(draft.steps,result,false).map(s=>s.status),['passed','failed','not_run','passed'])
 assert.deepEqual(runCounts({scenarios:[scenario('flow')],results:[{...result,status:'running'}]} as Run),{passed:0,failed:0,blocked:0,error:0,incomplete:1})
 assert.throws(()=>validateScenario({...draft,steps:draft.steps.slice(0,-1)}),/cleanup/i)
 assert.throws(()=>validateScenario({...draft,steps:[{action:'navigate',path:'/requests/{{not_saved}}'},{action:'assert_path',path:'/'}]}),/identifier/i)
})

test('a recorded stage marker shows the active stage before its assertions finish', () => {
 const steps: Step[] = [{action:'phase',value:'Publish request'},{action:'assert_path',path:'/requests/new'},{action:'phase',value:'Offer'},{action:'assert_path',path:'/offers/new'}]
 const result = {scenario_id:'one',status:'running' as const,message:'Executing',duration_ms:1,artifacts:[],step_results:[{index:0,action:'phase' as const,status:'passed' as const,duration_ms:0}]}
 const stages=journeyStages(steps,result,true)
 assert.equal(stages[0].status,'running')
 assert.equal(stages[1].status,'pending')
})

test('a broad testing request automatically includes every repository', () => {
  for (const prompt of ['test the whole app end to end','Run end-to-end tests for the entire application','Check all user journeys']) assert.equal(requestsWholeApp(prompt), true)
  for (const prompt of ['Test checkout end to end','Run all approved checks',"Don't test the whole app; focus on checkout"]) assert.equal(requestsWholeApp(prompt), false)
})

test('saving a named journey is a local plan command', () => {
  assert.equal(saveJourneyReference('save the offer acceptance journey'), 'offer acceptance')
  assert.equal(saveJourneyReference('Please save the journey “Order confirmation”.'), 'Order confirmation')
  assert.equal(saveJourneyReference('track sign-in as a separate journey'), 'sign-in')
  assert.equal(saveJourneyReference('save this journey'), '')
  assert.equal(saveJourneyReference('test the save button in the offer journey'), null)
})

test('runs explicitly named saved journeys without taking over ordinary test requests', () => {
  assert.equal(runJourneyReference('run the offer acceptance journey'), 'offer acceptance')
  assert.equal(runJourneyReference('Please rerun the saved flow “Track delivery”.'), 'Track delivery')
  for (const text of ['test the whole app end to end', 'run all approved checks', 'what happened on the offer journey?', 'run the offer journey and change its steps', 'save the offer journey'])
    assert.equal(runJourneyReference(text), null)
})

test('setup and run distinguishes a named journey, a follow-up answer and a plain planning request', async () => {
  const {setupRunReference} = await import('./api.ts')
  assert.equal(setupRunReference('Figure out the missing setup from the repos, use what’s available, and run the offer acceptance journey.'), 'offer acceptance')
  assert.equal(setupRunReference('Resolve setup and run this journey. Additional detail: use the staging site'), '')
  for (const prompt of ['Plan the setup for checkout', 'Run the offer acceptance journey', 'Can it resolve setup and run this journey?', 'Resolve setup but don’t run the journey', 'Resolve setup for a dry run of this journey']) assert.equal(setupRunReference(prompt), null)
})

test('full checks ask for scope, explicit commands and evidence questions stay distinct', async () => {
  const { ambiguousScope, resultQuestion, chatRunCommand } = await import('./api.ts')
  for (const prompt of ['run a full check', 'Run  a   full check', 'Run a full regression test', 'Could you run all checks?']) {
    assert.equal(ambiguousScope(prompt), true)
  }
  assert.equal(ambiguousScope('Run all approved checks'), false)
  assert.equal(chatRunCommand('Can you run all approved checks?'), 'all_approved')
  assert.equal(runJourneyReference('Could you run the offer acceptance journey?'), 'offer acceptance')
  for (const prompt of ['Why did this fail?', 'What did we test?', 'What haven’t we tested?', 'Which journeys are untested?', 'Explain this result']) {
    assert.equal(resultQuestion(prompt), true, prompt)
    assert.equal(chatRunCommand(prompt), null)
  }
  for (const prompt of ['Why did this release include refunded orders?', 'What did we change in checkout?', 'Test login']) {
    assert.equal(resultQuestion(prompt), false)
  }
  for (const prompt of ['Don’t run the offer journey', 'Only run the offer journey if it’s safe', 'Run only if ready the offer journey']) {
    assert.equal(runJourneyReference(prompt), null)
  }
})

test('offer acceptance matches the journey description and source aliases, without unrelated offers', async () => {
  const { matchesJourney, setupAreas } = await import('./workspace.ts')
  assert.ok(matchesJourney('offer acceptance', ['Seller accepts a competing offer']))
  assert.ok(matchesJourney('offer acceptance', ['Trade', 'Accept offers']))
  assert.equal(matchesJourney('offer acceptance', ['Cancel a competing offer']), false)
  assert.deepEqual(setupAreas(['Sign in to both accounts with a fixture']), ['Accounts & access', 'Test data'])
  assert.deepEqual(setupAreas(['Seed fixture data']), ['Test data'])
})

test('tracking one setup item preserves other gaps, exclusions and earlier reports', async () => {
  const { scopeLabel, untrackedGaps } = await import('./workspace.ts')
  const plan = {task_id:'request', turn_id:'plan', title:'Shop', needs_setup:['Cancel order','Refund'], omitted:['Delivery']}
  const data:CoverageData = {plans:[plan], checks:[], scenarios:[], journeys:[{
    id:'refund', name:'Refund', project_id:'shop', created_at:'', saved_plan:{task_id:'request',turn_id:'plan',item:'setup:1',expected_outcome:'Refunded'},
  }]}
  const [remaining] = untrackedGaps(data)
  assert.deepEqual(remaining.needs_setup, ['Cancel order'])
  assert.deepEqual(remaining.omitted, ['Delivery'])
  assert.equal(scopeLabel({plan_scopes:[plan]} as Run), '2 journeys needed setup · 1 check left out · Cancel order')
})

test('separately approved journeys keep original plan gaps out of current results', async () => {
  const {scopeLabel, runTitle} = await import('./workspace.ts')
  const run = { historical_plan_scopes:true, plan_scopes:[{needs_setup:['Sign in'],omitted:['Withdraw']}],
    scenarios:[{journey_id:'a',name:'Sign in'}, {journey_id:'b',name:'Withdraw'}] } as Run
  assert.equal(scopeLabel(run), '')
  assert.equal(runTitle(run, [], []), 'Approved checks across 2 journeys')
})

test('individual reviews and the full scan share items without hiding other scans or hand-written plans', async () => {
  const { savedPlanItem, untrackedGaps } = await import('./workspace.ts')
  const full = {task_id:'all', turn_id:'all', title:'Shop', scan_origin:{version:'v1'},
    awaiting_review:['Buy','Track'], needs_setup:['Cancel','Return'], omitted:[]}
  const data: CoverageData = {checks:[], scenarios:[], plans:[
    {...full, turn_id:'one', scan_origin:{version:'v1',item:'ready:1'}, awaiting_review:['Track'], needs_setup:[]},
    full,
    {...full, turn_id:'next', scan_origin:{version:'v2'}},
    {...full, turn_id:'manual', scan_origin:undefined},
  ], journeys:[{
    id:'returned', name:'Return', project_id:'shop', created_at:'',
    saved_plan:{task_id:'single',turn_id:'single',item:'setup:0',expected_outcome:'Returned',
      scan_origin:{version:'v1',item:'setup:1'}},
  }]}
  const gaps = untrackedGaps(data)
  assert.deepEqual(gaps.map(p => [p.turn_id, p.awaiting_review, p.needs_setup]), [
    ['one',['Track'],[]], ['all',['Buy'],['Cancel']],
    ['next',['Buy','Track'],['Cancel','Return']], ['manual',['Buy','Track'],['Cancel','Return']],
  ])
  assert.equal(savedPlanItem(data.journeys, 'all', 'setup:1', full.scan_origin)?.id, 'returned')
  assert.equal(savedPlanItem(data.journeys, 'all', 'ready:1', full.scan_origin), undefined)
  assert.deepEqual(full.needs_setup, ['Cancel','Return'])
})

test('a saved partial check leaves its original journey untested', async () => {
  const { savedPlanItem, untrackedGaps } = await import('./workspace.ts')
  const origin = {version:'v1',item:'partial:2'}
  const scope = {task_id:'t',turn_id:'one',title:'Order',scan_origin:origin,awaiting_review:['Cancel locally'],needs_setup:['Cancel and refund'],omitted:[]}
  const data: CoverageData = {checks:[], scenarios:[], plans:[scope], journeys:[{
    id:'local', name:'Cancel locally', project_id:'shop',created_at:'',
    saved_plan:{task_id:'t',turn_id:'one',item:'ready:0',expected_outcome:'Cancelled',scan_origin:origin},
  }]}
  assert.equal(savedPlanItem(data.journeys,'one','setup:0',origin),undefined)
  const [gap]=untrackedGaps(data)
  assert.deepEqual(gap.needs_setup,['Cancel and refund'])
  assert.deepEqual(gap.awaiting_review,[])
})

test('record revisions cannot supply inputs or cross participants and list counts are fixed', () => {
  const before: Step = {action:'remember_revision',path:'/mine',json_pointer:'/updated_at'}
  const after: Step = {...before,action:'assert_revision_unchanged'}
  const count: Step = {action:'assert_json_count',path:'/mine',json_pointer:'/items',value:'0'}
  const click: Step = {action:'click',test_id:'save'}
  const validate = (steps: Step[]) => validateScenario({name:'Offer',description:'',expected_outcome:'No changes',approved:true,steps})
  assert.equal(validate([count,before,click,after]).steps.length,4)
  assert.match(stepLabel(count),/0 items/)
  assert.throws(()=>validate([{...count,value:'-1'}]))
  assert.throws(()=>validate([before,after]))
  assert.throws(()=>validate([before,click,{action:'use_actor',value:'other'},after]))
  assert.throws(()=>validate([{...before,save_as:'rev'},click,after]))
  assert.throws(()=>validate([before,click,{...after,json_pointer:'/other'}]))
})

test('a temporary user and the expected account state survive plan review and editing', () => {
  const start: Step = { action:'prepare_fixture',value:'test_accounts' }
  const end: Step = { action:'cleanup_fixture',value:start.value }
  const change: Step = { action:'advance_fixture',value:'finish_review' }
  const count:Step = {action:'assert_fixture_count', path:'/pending_attempts',value:'2'}
  const limit:Step = {action:'assert_input_limit', locator:{label:'Reason',within_dialog:'Reject'},value:'500'}
  const row:Step = {action:'assert_visible',locator:{role:'button',name:'Suspend',within_account:'applicant'}}
  const metric:Step={action:'assert_metric',locator:{label:'Users'},value:'51'}
  const repeated:Step = {action:'assert_text_count',locator:{label:'Accepted'},value:'50'}
  const nav:Step = {action:'assert_visible',locator:{role:'link',name:'Users',within_navigation:'Workspace'}}
  const excluded:Step={action:'assert_page_text_absent',value:'Pending'}
  const validate = (steps: Step[]) => validateScenario({name:'Identity check',description:'',expected_outcome:'A decision',approved:true,steps})
  const steps: Step[]=[start,{action:'navigate',path:'/review/{{fixture_attempt}}'},limit,row,change,count,metric,excluded,repeated,nav,end]
  assert.deepEqual(validate(steps).steps,steps)
  assert.match(stepLabel(count),/pending attempts.*2/)
  assert.match(stepLabel(limit),/Reason.*500/)
  assert.match(stepLabel(row),/row for applicant/)
  assert.match(stepLabel(change),/finish review/)
  assert.match(stepLabel(metric),/Users.*51/)
  assert.match(stepLabel(repeated),/Accepted.*50 times/)
  assert.match(stepLabel(nav),/Users.*Workspace/)
  assert.throws(()=>validate([{...repeated,value:'-1'}]))
  assert.throws(()=>validate([{...nav,locator:{...nav.locator,role:'button'}}]))
  assert.throws(()=>validate([{...nav,locator:{...nav.locator,within_dialog:'Dialog'}}]))
  assert.match(stepLabel(excluded),/Pending.*absent/)
  assert.notEqual(assertionKey([row]), assertionKey([{...row,locator:{...row.locator,within_account:'reviewer'}}]))
  assert.throws(()=>validate([row]))
  assert.throws(()=>validate([count]))
  assert.throws(()=>validate([change,count]))
  assert.throws(()=>validate([start,change,change,count,end]))
  assert.throws(()=>validate([start,count,change,end]))
  assert.throws(()=>validate([start,{...count,path:'/events/user_id'},end]))
  assert.throws(()=>validate([start,{...count,value:'2.5'},end]))
  assert.throws(()=>validate([start,{...row,locator:{...row.locator,within_dialog:'Dialog'}},end]))
  assert.throws(()=>validate([start,{action:'capture_id',path:'/review/',save_as:'fixture_attempt'},count,end]))
  assert.throws(()=>validate([{...metric,locator:limit.locator}]))
  assert.throws(()=>validate([{...limit,value:'0'}]))
})
