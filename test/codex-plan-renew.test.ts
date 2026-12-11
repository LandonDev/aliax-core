import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as accounts from '../src/accounts'
import { codex, CODEX_PLANS, codexPlanOf, forgetCodexRenewals, planFromAuth, RENEW_FLOOR_MS } from '../src/adapters/codex'
import { codexSnapshotPlan } from '../src/gateway/limits'
import * as vault from '../src/vault'
import { jsonResponse, tempCore } from './helpers'

/**
 * A Codex account after a change of plan (2026-12-11): the stored access
 * token is refused with `token_expired` days before its own expiry, the
 * id_token's subscription claim is weeks stale, and the plan type is one the
 * table did not know. No fixture here carries an email, a real token or an id.
 */

let cleanup = (): void => {}
beforeEach(() => forgetCodexRenewals())
afterEach(() => {
  cleanup()
  cleanup = () => {}
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url')
/** An unsigned token whose payload carries the subscription claim. */
const idToken = (claim: Record<string, string>): string => `h.${b64({ 'https://api.openai.com/auth': claim })}.s`
/** An access token with an expiry of its own. */
const access = (label: string, expSeconds: number): string => `h.${b64({ exp: expSeconds, n: label })}.s`
const auth = (accessToken: string, claim?: Record<string, string>, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ tokens: { access_token: accessToken, account_id: 'acct', ...(claim ? { id_token: idToken(claim) } : {}), ...extra } })

const NOW = Date.UTC(2026, 11, 11, 22, 0)
/** The claim as OpenAI minted it today: the period ended Nov 29, last looked up Nov 4. */
const STALE = { chatgpt_plan_type: 'promax', chatgpt_subscription_active_until: '2026-11-29T18:06:59Z', chatgpt_subscription_last_checked: '2026-11-04T09:00:00Z' }
const EXPIRED_401 = (): Response =>
  new Response(JSON.stringify({ error: { message: 'Your authentication token has expired. Please try refreshing it.', type: 'invalid_request_error', code: 'token_expired' } }), { status: 401, headers: { 'content-type': 'application/json' } })
const WEEK_FRESH = { plan_type: 'promax', rate_limit: { primary_window: { used_percent: 0, limit_window_seconds: 604800, reset_at: 1797631200 }, secondary_window: null } }
const bearer = (init?: RequestInit): string => (init!.headers as Record<string, string>).Authorization

describe('every plan Codex knows has a name', () => {
  // The app-server's PlanType enum, Codex 0.177.1 (0.170.0's twenty and the three it adds).
  const PLAN_TYPES = ['free', 'go', 'plus', 'pro', 'prolite', 'promax', 'team', 'self_serve_business_prolite', 'self_serve_business_usage_based', 'business', 'ent26', 'enterprise_cbp_automation', 'enterprise_cbp_usage_based', 'enterprise', 'edu', 'edu_plus', 'edu_pro', 'sci', 'sci_plus', 'finserv', 'hc_consumption', 'law']

  it('names each type, and prices only what OpenAI publishes for that very type', () => {
    for (const type of PLAN_TYPES) expect(CODEX_PLANS[type]?.name, type).toBeTruthy()
    expect(Object.keys(CODEX_PLANS).sort()).toEqual([...PLAN_TYPES].sort())
    expect(codexPlanOf('promax')).toEqual({ name: 'Pro 500', monthlyUsd: 500 })
    expect(codexPlanOf('pro')).toEqual({ name: 'Pro 200', monthlyUsd: 200 })
    expect(codexPlanOf('prolite')).toEqual({ name: 'Pro 100' })
    expect(Object.entries(CODEX_PLANS).filter(([, p]) => p.monthlyUsd !== undefined).map(([k, p]) => [k, p.monthlyUsd])).toEqual([['free', 0], ['go', 8], ['plus', 20], ['pro', 200], ['promax', 500]])
  })

  it('a type the table lacks reads as its own words; none and Codex\'s `unknown` are no plan', () => {
    expect(codexPlanOf('gov_cloud')).toEqual({ name: 'Gov Cloud' })
    expect(codexPlanOf('PROMAX')).toEqual({ name: 'Pro 500', monthlyUsd: 500 })
    for (const none of ['unknown', '', null, undefined]) expect(codexPlanOf(none)).toBeUndefined()
  })
})

describe('"ended" only when true', () => {
  it('a claim last checked before its period ended is stale: the plan reads active, with no renewal date', () => {
    expect(planFromAuth(auth('t', STALE), null, NOW)).toEqual({ name: 'Pro 500', monthlyUsd: 500, status: 'active' })
    // No check on file at all is no better.
    const { chatgpt_subscription_last_checked: _checked, ...unchecked } = STALE
    expect(planFromAuth(auth('t', unchecked), null, NOW)).toEqual({ name: 'Pro 500', monthlyUsd: 500, status: 'active' })
  })

  it('a claim checked at or after the period\'s end says it lapsed', () => {
    const until = Date.parse(STALE.chatgpt_subscription_active_until)
    for (const checked of [STALE.chatgpt_subscription_active_until, '2026-12-01T00:00:00Z']) {
      expect(planFromAuth(auth('t', { ...STALE, chatgpt_subscription_last_checked: checked }), null, NOW)).toEqual({ name: 'Pro 500', monthlyUsd: 500, status: 'lapsed', renewsAt: until, anchorDay: 29 })
    }
  })

  it('a period still running renews on its date', () => {
    const until = Date.parse('2027-01-11T18:00:00Z')
    expect(planFromAuth(auth('t', { ...STALE, chatgpt_subscription_active_until: '2027-01-11T18:00:00Z' }), null, NOW)).toEqual({ name: 'Pro 500', monthlyUsd: 500, status: 'active', renewsAt: until, anchorDay: 11 })
  })

  it('the plan a live read names wins over the claim\'s, and another plan\'s dates go with it', () => {
    // The claim still says pro, lapsed and checked; the live read says promax.
    const claim = { chatgpt_plan_type: 'pro', chatgpt_subscription_active_until: '2026-11-29T18:06:59Z', chatgpt_subscription_last_checked: '2026-12-01T00:00:00Z' }
    expect(planFromAuth(auth('t', claim), null, NOW)).toMatchObject({ name: 'Pro 200', status: 'lapsed' })
    expect(planFromAuth(auth('t', claim), 'promax', NOW)).toEqual({ name: 'Pro 500', monthlyUsd: 500, status: 'active' })
    // The same type: the claim's own rule still decides its dates.
    expect(planFromAuth(auth('t', claim), 'pro', NOW)).toMatchObject({ name: 'Pro 200', status: 'lapsed' })
    // No id_token at all (an access-only copy): the live read alone names it. `unknown` names nothing.
    expect(planFromAuth(auth('t'), 'plus', NOW)).toEqual({ name: 'Plus', monthlyUsd: 20, status: 'active' })
    expect(planFromAuth(auth('t'), 'unknown', NOW)).toBeUndefined()
    expect(planFromAuth(auth('t', STALE), 'unknown', NOW)).toMatchObject({ name: 'Pro 500' })
  })

  it('the usage answer\'s plan_type reaches the report over a stale claim of another plan', async () => {
    ;({ cleanup } = tempCore({ fetch: vi.fn(async () => jsonResponse(WEEK_FRESH)) }))
    const result = await codex.usage(auth('t', { ...STALE, chatgpt_plan_type: 'pro' }), false)
    expect(result.plan).toEqual({ name: 'Pro 500', monthlyUsd: 500, status: 'active' })
    expect(result.windows.map((w) => [w.label, w.usedPercent])).toEqual([['week', 0]])
  })

  it('an app-server payload names the plan on the account\'s own bucket, and the report takes it', () => {
    expect(codexSnapshotPlan({ rateLimits: { limitId: 'codex', planType: 'promax', primary: { usedPercent: 0, windowDurationMins: 10080 } } })).toBe('promax')
    expect(codexSnapshotPlan({ rateLimits: { limitId: 'codex', planType: 'pro' }, rateLimitsByLimitId: { codex: { planType: 'pro' } } })).toBe('pro')
    // A model's bucket, a sparse update and `unknown` name none.
    expect(codexSnapshotPlan({ rateLimits: { limitId: 'premium', planType: null, primary: null } })).toBeNull()
    expect(codexSnapshotPlan({ rateLimits: { limitId: 'gpt_6_3_astra', planType: 'promax' } })).toBeNull()
    expect(codexSnapshotPlan({ rateLimits: { limitId: 'codex', planType: 'unknown' } })).toBeNull()
    expect(codexSnapshotPlan(null)).toBeNull()

    ;({ cleanup } = tempCore())
    expect(accounts.observeCodexPlan('p', 'promax')).toBeNull() // no report on file yet
    accounts.observeWindows('codex', 'p', [{ label: 'week', usedPercent: 3 }])
    expect(accounts.observeCodexPlan('p', 'promax')!.plan).toEqual({ name: 'Pro 500', monthlyUsd: 500, status: 'active' })
    // The same plan again moves nothing; `unknown` and none never do.
    expect(accounts.observeCodexPlan('p', 'promax')).toBeNull()
    expect(accounts.observeCodexPlan('p', 'unknown')).toBeNull()
    expect(accounts.cachedReport('codex', 'p')!.windows).toEqual([{ label: 'week', usedPercent: 3 }])
  })
})

describe('the active account\'s refused sign-in is renewed by the host\'s CLI before it is called expired', () => {
  const OLD = access('old', NOW / 1000 + 8 * 86400) // its own expiry is Dec 19: days away
  const NEW = access('new', NOW / 1000 + 10 * 86400)

  /** The provider: the old token is refused as expired, the renewed one answers. */
  const provider = () => vi.fn(async (_url: string, init?: RequestInit) => (bearer(init) === `Bearer ${NEW}` ? jsonResponse(WEEK_FRESH) : EXPIRED_401()))

  function home(dataDir: string, live: string): string {
    const dir = join(dataDir, 'codex-home')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'auth.json'), live)
    vi.stubEnv('CODEX_HOME', dir)
    return join(dir, 'auth.json')
  }

  it('asks the host once, reads the renewed live token, and never presents a refresh token of its own', async () => {
    const fetch = provider()
    let path = ''
    const renewLive = vi.fn(async () => {
      // The CLI rewrites its own auth.json: `account/read {refreshToken: true}`.
      writeFileSync(path, auth(NEW, STALE, { refresh_token: 'rotated' }))
      return true
    })
    let dataDir: string
    ;({ dataDir, cleanup } = tempCore({ fetch, hooks: { renewLive } }))
    path = home(dataDir, auth(OLD, STALE, { refresh_token: 'first' }))
    const refresh = vi.fn(async () => null)
    const result = await codex.usage(auth(OLD, STALE, { refresh_token: 'first' }), true, false, refresh)
    expect(renewLive).toHaveBeenCalledTimes(1)
    expect(renewLive).toHaveBeenCalledWith('codex')
    expect(result.expired).toBeUndefined()
    expect(result.liveChanged).toBe(true)
    expect(result.updatedBlob).toBeUndefined()
    expect(result.windows.map((w) => [w.label, w.usedPercent])).toEqual([['week', 0]])
    expect(result.plan).toEqual({ name: 'Pro 500', monthlyUsd: 500, status: 'active' })
    // The active account's rotation is the CLI's: the poll's own refresher is never used, and only the usage endpoint was asked.
    expect(refresh).not.toHaveBeenCalled()
    expect(fetch.mock.calls.map((c) => c[0])).toEqual(Array(2).fill('https://chatgpt.com/backend-api/codex/usage'))
  })

  it('a live file already past the stored copy needs no renewal', async () => {
    const renewLive = vi.fn(async () => true)
    let dataDir: string
    ;({ dataDir, cleanup } = tempCore({ fetch: provider(), hooks: { renewLive } }))
    home(dataDir, auth(NEW, STALE))
    const result = await codex.usage(auth(OLD, STALE), true)
    expect(result).toMatchObject({ liveChanged: true })
    expect(result.expired).toBeUndefined()
    expect(renewLive).not.toHaveBeenCalled()
  })

  it('only when the renewal fails is it expired, and it is not asked again inside the floor', async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
    const renewLive = vi.fn(async () => false)
    let dataDir: string
    ;({ dataDir, cleanup } = tempCore({ fetch: provider(), hooks: { renewLive } }))
    home(dataDir, auth(OLD, STALE))
    expect(await codex.usage(auth(OLD, STALE), true)).toMatchObject({ windows: [], expired: true, note: 'session expired' })
    expect(await codex.usage(auth(OLD, STALE), true)).toMatchObject({ expired: true })
    expect(renewLive).toHaveBeenCalledTimes(1)
    vi.setSystemTime(NOW + RENEW_FLOOR_MS)
    await codex.usage(auth(OLD, STALE), true)
    expect(renewLive).toHaveBeenCalledTimes(2)
  })

  it('a renewal that throws, one that changes nothing, and a host with no CLI to ask all read expired', async () => {
    let dataDir: string
    ;({ dataDir, cleanup } = tempCore({ fetch: provider(), hooks: { renewLive: vi.fn(async () => { throw new Error('codex is not installed') }) } }))
    home(dataDir, auth(OLD, STALE))
    expect(await codex.usage(auth(OLD, STALE), true)).toMatchObject({ expired: true })
    cleanup()
    forgetCodexRenewals()
    // It says it renewed, but the live token is the same one.
    ;({ dataDir, cleanup } = tempCore({ fetch: provider(), hooks: { renewLive: vi.fn(async () => true) } }))
    home(dataDir, auth(OLD, STALE))
    expect(await codex.usage(auth(OLD, STALE), true)).toMatchObject({ expired: true })
    cleanup()
    forgetCodexRenewals()
    ;({ dataDir, cleanup } = tempCore({ fetch: provider() }))
    home(dataDir, auth(OLD, STALE))
    expect(await codex.usage(auth(OLD, STALE), true)).toMatchObject({ expired: true })
  })

  it('two reads at once share one renewal', async () => {
    let path = ''
    let release = (): void => {}
    const renewLive = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          release = () => {
            writeFileSync(path, auth(NEW, STALE))
            resolve(true)
          }
        })
    )
    let dataDir: string
    ;({ dataDir, cleanup } = tempCore({ fetch: provider(), hooks: { renewLive } }))
    path = home(dataDir, auth(OLD, STALE))
    const both = Promise.all([codex.usage(auth(OLD, STALE), true), codex.usage(auth(OLD, STALE), true)])
    await vi.waitFor(() => expect(renewLive).toHaveBeenCalled())
    release()
    const results = await both
    expect(renewLive).toHaveBeenCalledTimes(1)
    expect(results.map((r) => r.expired)).toEqual([undefined, undefined])
  })

  it('through the poll, the stored copy follows the renewed live sign-in and the report is whole', async () => {
    let path = ''
    const renewed = auth(NEW, { ...STALE, chatgpt_plan_type: 'pro' })
    const renewLive = vi.fn(async () => (writeFileSync(path, renewed), true))
    let dataDir: string
    ;({ dataDir, cleanup } = tempCore({ fetch: provider(), hooks: { renewLive } }))
    const stored = auth(OLD, { ...STALE, chatgpt_plan_type: 'pro' })
    path = home(dataDir, stored)
    vault.upsertProfile('codex', { name: 'p', accountId: 'acct', createdAt: 1 })
    vault.saveSecret('codex', 'p', stored)
    const report = await accounts.usageOf('codex', 'p', true)
    expect(report).toMatchObject({ profileName: 'p', windows: [{ label: 'week', usedPercent: 0 }], plan: { name: 'Pro 500', monthlyUsd: 500, status: 'active' } })
    expect(report!.expired).toBeUndefined()
    expect(vault.readSecret('codex', 'p')).toBe(readFileSync(path, 'utf8'))
  })
})

describe('a stored account the API tells to refresh', () => {
  const OLD = access('old', NOW / 1000 + 8 * 86400)
  const NEW = access('new', NOW / 1000 + 10 * 86400)
  const provider = (good = NEW) => vi.fn(async (_url: string, init?: RequestInit) => (bearer(init) === `Bearer ${good}` ? jsonResponse(WEEK_FRESH) : EXPIRED_401()))

  it('`token_expired` before the token\'s own expiry is refreshed once and read again: not "login revoked"', async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
    ;({ cleanup } = tempCore({ fetch: provider() }))
    const refresh = vi.fn(async () => auth(NEW, STALE))
    const result = await codex.usage(auth(OLD, STALE), false, false, refresh)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(result.expired).toBeUndefined()
    expect(result.updatedBlob).toBe(auth(NEW, STALE))
    expect(result.windows.map((w) => w.label)).toEqual(['week'])
  })

  it('a refusal that names no such code is still a revoked login, and no refresh token is presented', async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
    ;({ cleanup } = tempCore({ fetch: vi.fn(async () => new Response('{"detail":"Unauthorized"}', { status: 401, headers: { 'content-type': 'application/json' } })) }))
    const refresh = vi.fn(async () => auth(NEW, STALE))
    expect(await codex.usage(auth(OLD, STALE), false, false, refresh)).toMatchObject({ expired: true, note: 'login revoked. Add the account again' })
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a refresh that does not help is expired, and is not made again inside the floor', async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
    // The refreshed token is refused too.
    ;({ cleanup } = tempCore({ fetch: provider('never') }))
    const refresh = vi.fn(async () => auth(NEW, STALE))
    expect(await codex.usage(auth(OLD, STALE), false, false, refresh)).toMatchObject({ expired: true, updatedBlob: auth(NEW, STALE) })
    expect(await codex.usage(auth(NEW, STALE), false, false, refresh)).toMatchObject({ expired: true })
    expect(refresh).toHaveBeenCalledTimes(1)
    vi.setSystemTime(NOW + RENEW_FLOOR_MS)
    await codex.usage(auth(NEW, STALE), false, false, refresh)
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it('a standby with no refresher waits for the owner; it is not called dead', async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
    ;({ cleanup } = tempCore({ fetch: provider() }))
    const result = await codex.usage(auth(OLD, STALE), false)
    expect(result).toMatchObject({ windows: [], note: 'waiting for the gateway owner to refresh' })
    expect(result.expired).toBeUndefined()
  })
})
