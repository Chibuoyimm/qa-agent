import { createHash } from 'node:crypto';

export const locatorRoles = ['button', 'link', 'textbox', 'heading', 'checkbox', 'radio', 'combobox', 'option', 'tab', 'menuitem', 'alert', 'status', 'dialog', 'region', 'switch', 'spinbutton', 'searchbox'] as const;
export type ElementLocator = { within_account?: string; within_navigation?: string; within_dialog?: string; role?: typeof locatorRoles[number]; name?: string; label?: string };

export type Step = {
  action: 'navigate' | 'fill' | 'click' | 'assert_text' | 'assert_visible' | 'assert_absent' | 'assert_invalid' | 'assert_control_state' | 'assert_input_limit' | 'assert_text_count' | 'assert_metric' | 'assert_option_unavailable' | 'assert_alert' | 'assert_page_text' | 'assert_page_text_absent' | 'assert_print' | 'assert_http_status' | 'click_with_failure' | 'assert_path' | 'assert_link_path' | 'select_option' | 'phase' | 'use_actor' | 'prepare_fixture' | 'advance_fixture' | 'cleanup_fixture' | 'capture_id' | 'capture_json' | 'assert_json' | 'assert_json_number' | 'assert_fixture_count' | 'assert_json_count' | 'remember_revision' | 'assert_revision_unchanged';
  save_as?: string;
  json_pointer?: string;
  value_ref?: string;
  path?: string;
  test_id?: string;
  locator?: ElementLocator;
  value?: string;
  secret_env?: string;
};
export const browserAssertions = new Set<Step['action']>([
  'assert_visible', 'assert_text', 'assert_invalid', 'assert_control_state', 'assert_input_limit', 'assert_text_count','assert_metric', 'assert_option_unavailable', 'assert_alert', 'assert_page_text', 'assert_page_text_absent', 'assert_print', 'assert_path', 'assert_link_path', 'assert_absent'
]);
export type Scenario = { id: string; steps: Step[]; priorityScreenSteps?: number[] };
export type Run = { id: string; project_id?: string; base_url: string; scenarios: Scenario[] };
export type Artifact = { kind: 'screenshot' | 'video'; path: string; actor?: string };
export type ExecutionStepResult = {
  index: number; action: Step['action']; status: 'passed' | 'failed' | 'blocked' | 'error' | 'not_run';
  duration_ms: number; message?: string; observed?: string;
};
// One-based step number, plus only facts safe to keep from the rendered message.
export type UXNote = { step: number } & (
  | { kind: 'technical_max_length' | 'technical_min_length'; limit: number }
  | { kind: 'technical_type' | 'exception' | 'raw_error'; limit?: never }
);
export type ScenarioResult = {
  step_results?: ExecutionStepResult[];
  ux_notes?: UXNote[];
  review_screens?: ReviewScreen[];
  screen_capture_incomplete?: boolean;
  scenario_id: string;
  status: 'passed' | 'failed' | 'blocked' | 'error' | 'running';
  message: string;
  duration_ms: number;
  artifacts: Artifact[];
};
export type ReviewScreen = { step: number; sha256: string };
export type Claim = { run: Run; lease_token: string; lease_expires_at: string };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function onlyFields(value: Record<string, unknown>, fields: string[]): boolean {
  return Object.keys(value).every(key => fields.includes(key));
}

const validControlText = (name: unknown): name is string => typeof name === 'string' && name.trim().length > 0 && Buffer.byteLength(name) <= 300 && !/[\x00-\x08\x0a-\x1f]/.test(name);

export function parseLocator(value: unknown): ElementLocator {
  if (!record(value) || !onlyFields(value, ['role', 'name', 'label', 'within_dialog', 'within_account', 'within_navigation'])) throw new Error('Invalid accessible locator');
  if (value.within_dialog != null && !validControlText(value.within_dialog)) throw new Error('Invalid dialog name');
  if (value.within_account != null && (value.within_dialog != null || typeof value.within_account !== 'string' || !bindingName.test(value.within_account))) throw new Error('Invalid account scope');
  if (value.within_navigation != null && (value.role !== 'link' || value.within_dialog != null ||
      value.within_account != null || !validControlText(value.within_navigation))) throw new Error('Invalid navigation scope');
  const scope = typeof value.within_navigation === 'string' ? {within_navigation:value.within_navigation} : typeof value.within_account === 'string' ? {within_account:value.within_account} : typeof value.within_dialog === 'string' ? {within_dialog:value.within_dialog} : {};
  // Structured model output represents unused fields as null.
  if (value.label != null) {
    if (!validControlText(value.label) || value.role != null || value.name != null) throw new Error('Invalid label locator');
    return { ...scope, label: value.label };
  }
  if (!locatorRoles.includes(value.role as typeof locatorRoles[number]) || !validControlText(value.name)) throw new Error('Invalid role locator');
  return { ...scope, role: value.role as typeof locatorRoles[number], name: value.name };
}

export function parseClaim(value: unknown): Claim {
  if (!record(value) || !record(value.run) || typeof value.lease_token !== 'string' || !value.lease_token) {
    throw new Error('Invalid claim payload');
  }
  const run = value.run;
  if (typeof run.id !== 'string' || !run.id || typeof run.base_url !== 'string' || !Array.isArray(run.scenarios) || run.scenarios.length === 0 || run.scenarios.length > 50) {
    throw new Error('Invalid run snapshot');
  }
  const scenarios: Scenario[] = run.scenarios.map(parseScenario);
  const byID = new Map(scenarios.map(s => [s.id, s]));
  if (byID.size !== scenarios.length) throw new Error('Duplicate scenario ID');
  if (run.priority_screen_steps !== undefined) {
    if (!record(run.priority_screen_steps)) throw new Error('Invalid screenshot priorities');
    for (const [id, numbers] of Object.entries(run.priority_screen_steps)) {
      const scenario = byID.get(id);
      if (!scenario || !Array.isArray(numbers) || !numbers.length || numbers.length > scenario.steps.length ||
          new Set(numbers).size !== numbers.length) throw new Error('Invalid screenshot priorities');
      for (const step of numbers) {
        if (!Number.isInteger(step) || step < 1 || step > scenario.steps.length) throw new Error('Invalid screenshot step');
        const action = scenario.steps[step - 1].action;
        if (action !== 'navigate' && !browserAssertions.has(action)) throw new Error('Unsupported screenshot step');
      }
      scenario.priorityScreenSteps = numbers;
    }
  }
  return { run: { id: run.id, ...(typeof run.project_id==='string' ? {project_id:run.project_id} : {}), base_url: run.base_url, scenarios }, lease_token: value.lease_token, lease_expires_at: String(value.lease_expires_at ?? '') };
}

export function parseScenario(candidate: unknown): Scenario {
  if (!record(candidate) || typeof candidate.id !== 'string' || !candidate.id || !Array.isArray(candidate.steps) || candidate.steps.length === 0 || candidate.steps.length > 200) {
    throw new Error('Invalid scenario snapshot');
  }
  const steps: Step[] = candidate.steps.map((step) => {
    if (!record(step) || !['navigate', 'fill', 'click', 'assert_text', 'assert_visible', 'assert_absent', 'assert_invalid', 'assert_control_state', 'assert_input_limit', 'assert_text_count','assert_metric', 'assert_option_unavailable', 'assert_alert', 'assert_page_text', 'assert_page_text_absent', 'assert_print', 'assert_http_status', 'click_with_failure', 'assert_path', 'assert_link_path', 'select_option', 'phase', 'use_actor', 'prepare_fixture', 'advance_fixture', 'cleanup_fixture', 'capture_id', 'capture_json', 'assert_json', 'assert_json_number','assert_fixture_count','assert_json_count','remember_revision','assert_revision_unchanged'].includes(String(step.action))) {
      throw new Error('Invalid step snapshot');
    }
    const action = step.action as Step['action'];
    if (['phase','use_actor','prepare_fixture','advance_fixture','cleanup_fixture','capture_id','capture_json','assert_json','assert_json_number','assert_fixture_count','assert_json_count','remember_revision','assert_revision_unchanged','assert_path','assert_link_path'].includes(action)) return parseJourneyStep(step);
    if (action === 'navigate') {
      if (!onlyFields(step, ['action', 'path']) || typeof step.path !== 'string' || step.path.length > 2048 || !step.path.startsWith('/') || step.path.startsWith('//') || /[?#\\]/.test(step.path) || step.path.includes('..') || new URL(step.path, 'http://example.test').origin !== 'http://example.test') throw new Error('Invalid navigation path');
      return { action, path: step.path };
    }
    if (action === 'assert_http_status') {
      if (!onlyFields(step, ['action', 'path', 'value']) || !safeStepPath(step.path) ||
          typeof step.value !== 'string' || !['200', '401', '403', '404', '410', '422'].includes(step.value)) {
        throw new Error('Expected an approved status and same-origin path');
      }
      return { action, path: step.path, value: step.value };
    }
    if (action === 'assert_alert' || action === 'assert_page_text' || action === 'assert_page_text_absent') {
      if (!onlyFields(step, ['action', 'value']) || typeof step.value !== 'string' || !step.value.trim() ||
          Buffer.byteLength(step.value) > 4000 || /[\x00-\x08\x0a-\x1f]/.test(step.value)) {
        throw new Error('A message check requires only the exact text');
      }
      return { action, value: step.value };
    }
    let target: Pick<Step, 'test_id' | 'locator'>;
    if (step.locator != null) {
      if (step.test_id != null && step.test_id !== '') throw new Error('Use exactly one target');
      target = { locator: parseLocator(step.locator) };
    } else {
      if (typeof step.test_id !== 'string' || !/^[\x21-\x7e]{1,200}$/.test(step.test_id) || /['"\\]/.test(step.test_id)) throw new Error('Invalid test ID');
      target = { test_id: step.test_id };
    }
    if (action === 'click_with_failure') {
      if (!onlyFields(step, ['action', 'test_id', 'locator', 'path', 'value']) || !safeStepPath(step.path) ||
          (step.value !== 'network' && step.value !== '503')) {
        throw new Error('Expected a control, same-origin path and simulated failure');
      }
      return { action, ...target, path: step.path, value: step.value };
    }
    if (action === 'fill') {
      const literal = typeof step.value === 'string';
      const secret = typeof step.secret_env === 'string' && step.secret_env.length <= 100 && /^QA_TEST_[A-Z0-9_]+$/.test(step.secret_env);
      if (!onlyFields(step, ['action', 'test_id', 'locator', 'value', 'secret_env']) || literal === secret || (literal && 'secret_env' in step) || (secret && 'value' in step) || (literal && (step.value as string).length > 4000)) throw new Error('Invalid fill value');
      return { action, ...target, ...(literal ? { value: step.value as string } : { secret_env: step.secret_env as string }) };
    }
    if (action === 'assert_metric' || action === 'assert_text_count') {
      if (action === 'assert_text_count' && (typeof step.value !== 'string' || !/^(0|[1-9][0-9]{0,4})$/.test(step.value)))
        throw new Error('Enter a count between 0 and 99999.')
      if (!onlyFields(step, ['action','locator','value']) || !target.locator?.label ||
          target.locator.within_account || target.locator.within_dialog || !validControlText(step.value))
        throw new Error('A metric needs its label and the displayed value');
      return { action, ...target, value:step.value };
    }
    if (action === 'assert_input_limit') {
      if (!onlyFields(step, ['action','test_id','locator','value']) || typeof step.value !== 'string' || !/^[1-9][0-9]{0,4}$/.test(step.value))
        throw new Error('Use a character limit between 1 and 99999.')
      return {action,...target,value:step.value}
    }
    if (action === 'assert_option_unavailable') {
      if (!onlyFields(step, ['action', 'test_id', 'locator', 'value']) || !validControlText(step.value)) {
        throw new Error('Expected a select control and an exact option value');
      }
      return { action, ...target, value: step.value };
    }
    if (action === 'assert_control_state') {
      if (!onlyFields(step, ['action', 'test_id', 'locator', 'value']) || typeof step.value !== 'string' ||
          !['checked', 'unchecked', 'enabled', 'disabled'].includes(step.value)) {
        throw new Error('Expected a control and checked, unchecked, enabled or disabled');
      }
      return { action, ...target, value: step.value };
    }
    if (action === 'assert_text' || action === 'select_option') {
      if (!onlyFields(step, ['action', 'test_id', 'locator', 'value']) || typeof step.value !== 'string' || step.value.length > 4000) throw new Error('Invalid expected text');
      return { action, ...target, value: step.value };
    }
    if (!onlyFields(step, ['action', 'test_id', 'locator'])) throw new Error('Invalid action fields');
    return { action, ...target };
  });
  validateBindings(steps);
  if (steps.length > 50 && !isJourney(steps)) throw new Error('Ordinary checks support up to fifty steps');
  if (!steps.some(step => step.action.startsWith('assert_'))) throw new Error('Scenario has no approved assertion');
  return { id: candidate.id, steps };
}

export const bindingName = /^[a-z][a-z0-9_]{0,39}$/;
export const bindingToken = /\{\{([a-z][a-z0-9_]{0,39})\}\}/g;
export const decimalLiteral = /^[+-]?[0-9]{1,100}(\.[0-9]{1,100})?$/;
export const isJourney = (steps: Step[]) => steps.some(s => ['phase','use_actor','prepare_fixture'].includes(s.action));
export const safeStepPath = (path: unknown): path is string => typeof path === 'string' && path.length > 0 && path.length <= 2048 && path.startsWith('/') && !path.startsWith('//') && !/[?#\\\s]/.test(path) && !path.includes('..');
const validPointer = (value: unknown): value is string => typeof value === 'string' && value.startsWith('/') && value.length <= 300 && !/[\x00-\x1f]/.test(value) && !/~(?![01])/.test(value);
const identifierPointer = (value: string) => /(?:^|\/)(?:id|[^/]+_id)$/.test(value);
function parseJourneyStep(step: Record<string, unknown>): Step {
 const action=step.action as Step['action'];
 if (['phase','use_actor','prepare_fixture','advance_fixture','cleanup_fixture'].includes(action)) {
  if (!onlyFields(step,['action','value']) || typeof step.value!=='string' || !step.value.trim() || step.value.length>200 || (action!=='phase'&&!bindingName.test(step.value))) throw new Error('Invalid journey control');
  return {action,value:step.value};
 }
 if (action==='assert_fixture_count') {
  if (!onlyFields(step,['action','path','value']) || typeof step.path!=='string' || !step.path.startsWith('/') ||
      !bindingName.test(step.path.slice(1)) || typeof step.value!=='string' || !/^(0|[1-9][0-9]{0,4})$/.test(step.value))
   throw new Error('Use a named temporary account count and a number from 0 to 99999.')
  return {action,path:step.path,value:step.value}
 }
 if (action==='assert_path'||action==='assert_link_path') {if (!onlyFields(step,['action','path']) || !safeStepPath(step.path)) throw new Error('Invalid asserted path');return {action,path:step.path};}
 if (action==='capture_id') {
  if (!onlyFields(step,['action','path','save_as']) || !safeStepPath(step.path) || !step.path.endsWith('/') || typeof step.save_as!=='string' || !bindingName.test(step.save_as)) throw new Error('Invalid record capture');
  return {action,path:step.path,save_as:step.save_as};
 }
 if (!onlyFields(step,['action','path','json_pointer','save_as','value','value_ref']) || !safeStepPath(step.path) || !validPointer(step.json_pointer)) throw new Error('Invalid JSON read');
 if (action === 'assert_json_count') {
  if (step.save_as !== undefined || step.value_ref !== undefined || typeof step.value !== 'string' || !/^(0|[1-9][0-9]{0,4})$/.test(step.value)) {
   throw new Error('Use a fixed list count between 0 and 99999.');
  }
  return {action, path: step.path, json_pointer: step.json_pointer, value: step.value};
 }
 if (action === 'remember_revision' || action === 'assert_revision_unchanged') {
  if (step.save_as !== undefined || step.value_ref !== undefined || step.value !== undefined || !/\/(updated_at|updatedAt|modified_at|modifiedAt|revision|version)$/.test(step.json_pointer)) {
   throw new Error('Use only a record path and version or last update field.');
  }
  return {action, path: step.path, json_pointer: step.json_pointer};
 }
 if (action==='capture_json') {
  if ('value' in step || 'value_ref' in step || typeof step.save_as!=='string' || !bindingName.test(step.save_as) || !identifierPointer(step.json_pointer)) throw new Error('Only identifier fields may be captured');
  return {action,path:step.path,json_pointer:step.json_pointer,save_as:step.save_as};
 }
 const literal=typeof step.value==='string',reference=typeof step.value_ref==='string';
 if ('save_as' in step || literal===reference || (literal&&('value_ref' in step || step.value!.toString().length>4000)) || (reference&&('value' in step || !bindingName.test(step.value_ref as string) || !identifierPointer(step.json_pointer))) || (action==='assert_json_number'&&(!literal||!decimalLiteral.test(step.value as string)))) throw new Error('Invalid fixed JSON expectation');
 return {action,path:step.path,json_pointer:step.json_pointer,...(literal?{value:step.value as string}:{value_ref:step.value_ref as string})};
}
function validateBindings(steps: Step[]) {
 const known=new Set(['run_id']),actors=new Set<string>();let fixture='', advanced=false;
 const revisions = new Map<string,number>();
 let actor = 'default', lastInteraction = -1;
 for (const [i,step] of steps.entries()) {
  if (step.action === 'use_actor') actor = step.value!;
  if (['click','click_with_failure','assert_print','select_option','fill','advance_fixture'].includes(step.action)) lastInteraction = i;
  if (step.action === 'remember_revision' || step.action === 'assert_revision_unchanged') {
   const key = JSON.stringify([actor,step.path,step.json_pointer]);
   const prior = revisions.get(key);
   if (step.action === 'remember_revision') {
    if (prior !== undefined) throw new Error('Compare the saved version before replacing it.');
    revisions.set(key,i);
   } else {
    if (prior === undefined || prior >= lastInteraction) throw new Error('Compare the same participant’s record version after an interaction.');
    revisions.delete(key);
   }
  }
  if (step.action==='advance_fixture') {
    if (!fixture || advanced) throw new Error('A temporary account can advance once after preparation.')
    if (!steps.slice(i + 1).some(s=>s.action.startsWith('assert_'))) throw new Error('Verify a result after advancing the accounts.')
    advanced=true
  }
  if (step.action==='assert_fixture_count' && !fixture) throw new Error('Record counts require a temporary account profile.')
  if (step.locator?.within_account && !fixture) throw new Error('Account rows require a fixture');
  if (fixture && step.save_as?.startsWith('fixture_')) throw new Error('Fixture identifiers are read-only');
  const defined = (key: string) => known.has(key) || (fixture && /^fixture_[a-z0-9_]+$/.test(key));
  for (const value of [step.path??'',step.action==='fill'?step.value??'':'']) {
   for (const match of value.matchAll(bindingToken)) if (!defined(match[1])) throw new Error('Unknown journey binding');
   if (/[{}]{2}/.test(value.replace(bindingToken,''))) throw new Error('Malformed journey binding');
  }
  if (step.value_ref&&!defined(step.value_ref)) throw new Error('Unknown identifier expectation');
  if (step.save_as) {if(known.has(step.save_as)) throw new Error('Bindings cannot be overwritten');known.add(step.save_as);}
  if (step.action==='use_actor') {actors.add(step.value!);if(actors.size>5) throw new Error('At most five actors');}
  if (step.action==='prepare_fixture') {if(i!==0) throw new Error('Fixture preparation must be first');fixture=step.value!;}
  if (step.action==='cleanup_fixture' && (i!==steps.length-1 || !fixture || step.value!==fixture)) throw new Error('Fixture cleanup must be last');
 }
 if (revisions.size) throw new Error('Add a comparison for the remembered record version.');
 if(fixture&&steps.at(-1)?.action!=='cleanup_fixture') throw new Error('Fixture cleanup is required');
}

export function parseAllowedOrigins(value: string): Set<string> {
  const origins = value.split(',').map(s => s.trim()).filter(Boolean);
  if (!origins.length) throw new Error('QA_ALLOWED_ORIGINS is required');
  return new Set(origins.map(origin => {
    let url: URL;
    try { url = new URL(origin); } catch { throw new Error('QA_ALLOWED_ORIGINS must contain exact HTTP(S) origins'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin || url.pathname !== '/' || url.username || url.password || url.search || url.hash) {
      throw new Error('QA_ALLOWED_ORIGINS must contain exact HTTP(S) origins');
    }
    return origin;
  }));
}

export function validateBaseUrl(value: string, allowedOrigins: Set<string>): URL {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || !allowedOrigins.has(url.origin) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Run base URL is outside allowed origins');
  }
  return url;
}

export function safePart(value: string): string {
  // Opaque IDs never enter a filesystem path or a browser-visible error verbatim.
  return createHash('sha256').update(value).digest('hex').slice(0, 24);
}
