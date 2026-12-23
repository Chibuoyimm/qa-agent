import { createHash, randomBytes } from 'node:crypto';
import { bindingName, bindingToken, type Step } from './contract.js';
import type { FixtureProfile } from './fixtures.js';

export type TemporaryAccount = {
  alias: string;
  role: string;
  verification: string;
  status: string;
  country?: string;
};

function validToken(value: unknown): value is string {
  return typeof value === 'string' && bindingName.test(value);
}

export function accountRef(alias: string) {
  return 'QA_TEST_' + alias.toUpperCase();
}

// Kept in sync with internal/qa/fixtures.go. Changes to the installed roster
// produce a different approval ID even when an operator reuses the same name.
export function configureAccounts(p: FixtureProfile): void {
  const origin = new URL(p.origins[0]);
  if (
    !Array.isArray(p.accounts) ||
    !p.accounts.length ||
    p.accounts.length > 10 ||
    typeof p.project_id !== 'string' ||
    !/^[a-f0-9]{32}$/.test(p.project_id) ||
    (p.sample_accounts !== undefined &&
      (!Number.isSafeInteger(p.sample_accounts) ||
        p.sample_accounts < 0 ||
        p.sample_accounts > 1000)) ||
    p.origins.length !== 1 ||
    p.id.length > 23 ||
    p.secret_refs.length ||
    (origin.protocol !== 'https:' &&
      !['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)) ||
    (p.record_ids !== undefined && (!Array.isArray(p.record_ids) || p.record_ids.length > 20))
  ) {
    throw new Error('Invalid temporary account profile');
  }
  const parts = [p.id, p.project_id, p.origins[0]];
  const seen = new Set<string>();
  for (const a of p.accounts) {
    if (
      !a ||
      Object.keys(a).some(
        (k) => !['alias', 'role', 'verification', 'status', 'country'].includes(k)
      ) ||
      !validToken(a.alias) ||
      a.alias.length > 24 ||
      seen.has(a.alias) ||
      !validToken(a.role) ||
      !validToken(a.verification) ||
      !validToken(a.status) ||
      (a.country !== undefined && (typeof a.country !== 'string' || !/^[A-Z]{2}$/.test(a.country)))
    ) {
      throw new Error('Invalid temporary account');
    }
    seen.add(a.alias);
    parts.push([a.alias, a.role, a.verification, a.status, a.country ?? ''].join(':'));
    const ref = accountRef(a.alias);
    p.secret_refs.push(ref + '_EMAIL', ref + '_PASSWORD');
  }
  if (p.sample_accounts) parts.push('sample_accounts:' + p.sample_accounts);
  for (const key of p.record_ids ?? []) {
    if (
      !validToken(key) ||
      !key.startsWith('fixture_') ||
      key.length <= 8 ||
      parts.slice(3).includes(key)
    )
      throw new Error('Invalid temporary record identifier');
    parts.push(key);
  }
  if (p.counts !== undefined && (!Array.isArray(p.counts) || p.counts.length > 20))
    throw new Error('Invalid temporary account counts');
  for (const [i, path] of (p.counts ?? []).entries()) {
    if (
      typeof path !== 'string' ||
      !path.startsWith('/') ||
      !validToken(path.slice(1)) ||
      p.counts!.indexOf(path) !== i
    )
      throw new Error('Invalid temporary account count');
  }
  if (p.transition !== undefined) {
    if (!validToken(p.transition)) throw new Error('Invalid temporary account transition');
    parts.push('transition:' + p.transition);
  }
  p.id += '_' + createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 16);
}

export function validFixtureReferences(profile: FixtureProfile, steps: Step[]): boolean {
  const allowed = (key: string) => !key.startsWith('fixture_') || profile.record_ids?.includes(key);
  for (const step of steps) {
    if (
      step.action === 'advance_fixture' &&
      (!profile.transition || step.value !== profile.transition)
    )
      return false;
    if (step.action === 'assert_fixture_count' && !profile.counts?.includes(step.path!))
      return false;
    if (step.secret_env && profile.accounts && !profile.secret_refs.includes(step.secret_env))
      return false;
    if (
      step.locator?.within_account &&
      !profile.accounts?.some((a) => a.alias === step.locator!.within_account)
    )
      return false;
    if (step.value_ref && !allowed(step.value_ref)) return false;
    for (const match of (step.path ?? (step.action === 'fill' ? step.value : '') ?? '').matchAll(
      bindingToken
    ))
      if (!allowed(match[1])) return false;
  }
  return true;
}

// Credentials are unique per check, including retries and two checks in the
// same run. Send them only to the trusted installer over its private stdin.
export function generateAccounts(templates: TemporaryAccount[]) {
  const env: Record<string, string> = {};
  const accounts = templates.map((template) => {
    const email =
      'qa-' +
      template.alias.replaceAll('_', '-') +
      '-' +
      randomBytes(12).toString('hex') +
      '@example.com';
    const password = randomBytes(24).toString('base64url') + 'Aa3!';
    const ref = accountRef(template.alias);
    env[ref + '_EMAIL'] = email;
    env[ref + '_PASSWORD'] = password;
    return { ...template, email, password };
  });
  return { env, input: JSON.stringify({ accounts }) };
}

export function readAccountRecords(output: unknown, keys: string[]): Map<string, string> {
  if (
    !output ||
    typeof output !== 'object' ||
    Array.isArray(output) ||
    Object.keys(output).length !== 1 ||
    !('ids' in output) ||
    !output.ids ||
    typeof output.ids !== 'object' ||
    Array.isArray(output.ids) ||
    Object.keys(output.ids).length !== keys.length
  )
    throw new Error('Invalid temporary account receipt');
  const ids = new Map<string, string>();
  for (const name of keys) {
    const value = (output.ids as Record<string, unknown>)[name];
    // Never expose arbitrary strings, tokens, email addresses or passwords as
    // URL bindings. The adapter may return only public record UUIDs.
    if (typeof value !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value))
      throw new Error('Invalid temporary record identifier');
    ids.set(name, value);
  }
  return ids;
}
