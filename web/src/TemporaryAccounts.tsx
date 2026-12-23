import { useEffect, useState } from 'react'
import { UsersRound } from 'lucide-react'
import { api, type FixtureProfile, type Step } from './api'

export function useTestProfiles(token: string, project: string, enabled = true, revision?: number) {
  const [loaded, setLoaded] = useState<{
    project: string
    profiles: FixtureProfile[]
    error?: string
  }>()
  useEffect(() => {
    if (!enabled || !project) return
    const controller = new AbortController()
    void api<FixtureProfile[]>(
      token,
      '/api/fixture-profiles?project=' + encodeURIComponent(project),
      { signal: controller.signal }
    )
      .then((profiles) => {
        if (!controller.signal.aborted) setLoaded({ project, profiles })
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setLoaded({ project, profiles: [], error: 'Test account details could not be loaded.' })
      })
    return () => controller.abort()
  }, [token, project, enabled, revision])
  return enabled && loaded?.project === project ? loaded : undefined
}

export function profileID(steps: Step[]) {
  return steps[0]?.action === 'prepare_fixture' ? steps[0].value : undefined
}

const words = (text: string) => text.replaceAll('_', ' ')
const countries = new Intl.DisplayNames(['en'], { type: 'region' })
const states: Record<string, string> = {
  not_started: 'Verification not started',
  pending: 'Verification pending',
  requires_review: 'Awaiting review',
  rejected: 'Verification rejected',
  verified: 'Verified'
}
const roles: Record<string, string> = {
  admin: 'Administrator',
  operations: 'Operations',
  customer: 'Customer'
}

export function accountSummary(profile: FixtureProfile) {
  const total = (profile.accounts?.length ?? 0) + (profile.sample_accounts ?? 0)
  return total + (total === 1 ? ' temporary account' : ' temporary accounts')
}

export function TemporaryAccounts({
  profile,
  steps
}: {
  profile?: FixtureProfile
  steps?: Step[]
}) {
  const accounts = profile?.accounts
  if (!profile || !accounts?.length) return null
  const roleName = (role: string) => (Object.hasOwn(roles, role) ? roles[role] : words(role))
  const participants = [...new Set(accounts.map((a) => roleName(a.role)))]
  const event = steps?.find((step) => step.action === 'advance_fixture')?.value
  return (
    <details className="temporary-accounts">
      <summary>
        <UsersRound aria-hidden="true" size={15} />
        <strong>{accountSummary(profile)}</strong>
        <span>{participants.join(' · ')}</span>
      </summary>
      <div>
        <p>
          QA Agent creates{' '}
          {accounts.length === 1 ? 'this sign-in account' : 'these sign-in accounts'} when the check
          starts. Cleanup runs even if the check fails and has its own result.
        </p>
        {!!profile.sample_accounts && (
          <p>
            The total includes {profile.sample_accounts} sample accounts to populate the lists.
            They’re never used to sign in.
          </p>
        )}
        {event && <p>Local simulation · {words(event)}</p>}
        <ul>
          {accounts.map((a) => (
            <li key={a.alias}>
              <strong>{words(a.alias)}</strong>
              <span>
                {[
                  roleName(a.role),
                  a.country && countries.of(a.country),
                  Object.hasOwn(states, a.verification)
                    ? states[a.verification]
                    : words(a.verification),
                  a.status === 'active' ? '' : words(a.status)
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </details>
  )
}
