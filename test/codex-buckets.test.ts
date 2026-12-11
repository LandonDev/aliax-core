import { createServer, type Server } from 'node:http'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as accounts from '../src/accounts'
import { codex, codexUsageWindows } from '../src/adapters/codex'
import { hasRoom, pickFromCache, tiersFor } from '../src/gateway/failover'
import { clearRoutes, forward, routeOf, type ForwardHooks, type LimitInfo } from '../src/gateway/forward'
import { classify429, codexEntitlementCode, codexSnapshotToWindows } from '../src/gateway/limits'
import { codexBucketOfLabel, codexScopedLabels, forgetCodexBuckets, windowLabel } from '../src/limits/codexBuckets'
import { classifyLimitText } from '../src/limits/text'
import { pinProfile, pinnedProfile } from '../src/settings'
import type { UsageReport } from '../src/shared/types'
import * as vault from '../src/vault'
import { jsonResponse, tempCore } from './helpers'

/**
 * A Codex model's own usage bucket beside the account's (the tests G1, G2, G3,
 * G8, G9, G10 of the GPT-6.3 Astra audit), and a 400 that refuses the model.
 * The read below is the one a live 0.177.1 app-server answered on 2026-12-11.
 */

let cleanup = (): void => {}
let server: Server | null = null
beforeEach(() => forgetCodexBuckets())
afterEach(async () => {
  cleanup()
  cleanup = () => {}
  clearRoutes()
  vi.unstubAllEnvs()
  if (server) await new Promise((r) => server!.close(r))
  server = null
})

const WEEK = 10080
const RESET = 1797307464
const h = (init: Record<string, string>): Headers => new Headers(init)

/** `account/rateLimits/read` as recorded: the account's week spent, one bucket, no 5-hour window. */
const RECORDED_READ = {
  ordinaryUsageAllowed: false,
  rateLimits: { limitId: 'codex', limitName: null, normalModelSlug: null, primary: { usedPercent: 100, windowDurationMins: WEEK, resetsAt: RESET }, secondary: null, planType: 'pro', rateLimitReachedType: 'rate_limit_reached' },
  rateLimitsByLimitId: {
    codex: { limitId: 'codex', limitName: null, normalModelSlug: null, primary: { usedPercent: 100, windowDurationMins: WEEK, resetsAt: RESET }, secondary: null, planType: 'pro', rateLimitReachedType: 'rate_limit_reached' }
  }
}
/** The rolling update that came with the refused GPT-6.3 Astra turn: a bucket with credits and no window. */
const RECORDED_UPDATE = { rateLimits: { limitId: 'premium', limitName: null, normalModelSlug: null, primary: null, secondary: null, credits: { hasCredits: false, unlimited: false, balance: '0' }, planType: null, rateLimitReachedType: null } }

describe('a snapshot is read by its bucket (G1)', () => {
  it('the recorded read is the account\'s week alone, and the recorded update files nothing', () => {
    expect(codexSnapshotToWindows(RECORDED_READ)).toEqual([{ label: 'week', usedPercent: 100, periodMs: WEEK * 60_000, resetsAt: RESET * 1000 }])
    expect(codexSnapshotToWindows(RECORDED_UPDATE)).toEqual([])
  })

  it('a 6.3-only snapshot leaves the account\'s 5h as it was and files the bucket under its own label', () => {
    ;({ cleanup } = tempCore())
    accounts.observeWindows('codex', 'p', codexSnapshotToWindows({ rateLimits: { limitId: 'codex', primary: { usedPercent: 12, windowDurationMins: 300 }, secondary: { usedPercent: 40, windowDurationMins: WEEK } } }))
    const windows = codexSnapshotToWindows({ limitId: 'gpt_6_3_astra', primary: { usedPercent: 100, windowDurationMins: 300 } })
    expect(windows).toEqual([{ label: 'gpt-6-3-astra:5h', usedPercent: 100, periodMs: 300 * 60_000, resetsAt: undefined }])
    const report = accounts.observeWindows('codex', 'p', windows)!
    expect(report.windows.find((w) => w.label === '5h')!.usedPercent).toBe(12)
    expect(report.windows.find((w) => w.label === 'week')!.usedPercent).toBe(40)
    expect(report.windows.find((w) => w.label === 'gpt-6-3-astra:5h')!.usedPercent).toBe(100)
  })

  it('a read lists every bucket: the account\'s by length, a model\'s under its name', () => {
    const windows = codexSnapshotToWindows({
      rateLimits: { limitId: 'codex', primary: { usedPercent: 5, windowDurationMins: WEEK } },
      rateLimitsByLimitId: {
        codex: { primary: { usedPercent: 5, windowDurationMins: WEEK } },
        codex_bengalfox: { limitName: 'GPT-5.3-Codex-Spark', primary: { usedPercent: 60, windowDurationMins: 300 }, secondary: { usedPercent: 20, windowDurationMins: WEEK } }
      }
    })
    expect(windows.map((w) => [w.label, w.usedPercent])).toEqual([['week', 5], ['gpt-5-3-codex-spark:5h', 60], ['gpt-5-3-codex-spark:week', 20]])
    // A later sparse update names the id alone: the same rows.
    expect(codexSnapshotToWindows({ rateLimits: { limitId: 'codex_bengalfox', limitName: null, primary: { usedPercent: 61, windowDurationMins: 300 } } })[0].label).toBe('gpt-5-3-codex-spark:5h')
  })
})

describe('a model spends its own bucket and no other model sees it (G2)', () => {
  const report = (name: string, windows: UsageReport['windows']): UsageReport => ({ profileName: name, windows })

  it('tiersFor adds the model\'s labels; Sol\'s hold nothing of Astra\'s', () => {
    expect(tiersFor('codex', 'gpt-6.2-sol').slice(0, 2)).toEqual(['5h', 'week'])
    expect(tiersFor('codex', null)).toEqual(['5h', 'week'])
    expect(tiersFor('codex', 'gpt-6.3-astra')).toEqual(['5h', 'week', 'gpt-6-3-astra:5h', 'gpt-6-3-astra:week', 'gpt-6-3-astra:gate'])
    expect(tiersFor('codex', 'gpt-6.2-sol').some((l) => l.startsWith('gpt-6-3-astra'))).toBe(false)
    expect(codexBucketOfLabel('gpt-6-3-astra:week')).toEqual({ key: 'gpt-6-3-astra', span: 'week' })
    expect(codexBucketOfLabel('week')).toBeNull()
  })

  it('over two accounts, one with the 6.3 bucket full: a 6.3 thread picks the other, a Sol thread is unaffected', () => {
    const now = 1_000
    const reports = [
      report('A', [{ label: 'week', usedPercent: 10 }, { label: 'gpt-6-3-astra:week', usedPercent: 100, resetsAt: now + 60_000 }]),
      report('B', [{ label: 'week', usedPercent: 50 }, { label: 'gpt-6-3-astra:week', usedPercent: 20 }])
    ]
    const profiles = [{ name: 'A' }, { name: 'B' }]
    expect(hasRoom('codex', reports[0], tiersFor('codex', 'gpt-6.3-astra'), now)).toBe(false)
    expect(hasRoom('codex', reports[0], tiersFor('codex', 'gpt-6.2-sol'), now)).toBe(true)
    expect(pickFromCache({ serviceId: 'codex', model: 'gpt-6.3-astra', scoped: true, profiles, reports, tried: [], now })).toBe('B')
    expect(pickFromCache({ serviceId: 'codex', model: 'gpt-6.2-sol', scoped: true, profiles: [{ name: 'A' }], reports, tried: [], now })).toBe('A')
    // Past its reset the bucket is room again.
    expect(hasRoom('codex', reports[0], tiersFor('codex', 'gpt-6.3-astra'), now + 60_001)).toBe(true)
  })

  it('a bucket under another name is learned from the model it meters, and a span beyond the usual two from its sighting', () => {
    codexSnapshotToWindows({ limitId: 'astra_family', limitName: 'GPT-6-Astra', normalModelSlug: 'gpt-6.3-astra', primary: { usedPercent: 100, windowDurationMins: 1440 } })
    expect(codexScopedLabels('gpt-6.3-astra')).toContain('gpt-6-astra:1d')
    expect(codexScopedLabels('gpt-6.2-sol')).not.toContain('gpt-6-astra:1d')
  })
})

describe('a Codex 429 names the bucket it charged (G3)', () => {
  const body = (minutes: number): string => JSON.stringify({ error: { type: 'usage_limit_reached', message: 'The usage limit has been reached', plan_type: 'pro', resets_at: RESET, limit_window_minutes: minutes } })

  it('x-codex-active-limit with a named bucket charges that bucket, not the account', () => {
    const headers = h({ 'x-codex-active-limit': 'gpt_6_3_astra', 'x-gpt-6-3-astra-limit-name': 'GPT-6.3-Astra', 'x-gpt-6-3-astra-primary-used-percent': '100', 'x-gpt-6-3-astra-primary-window-minutes': '300' })
    expect(classify429('codex', headers, body(300), 'gpt-6.3-astra')).toEqual({ window: { model: 'gpt-6-3-astra:5h' }, resetsAt: RESET * 1000, claim: 'gpt_6_3_astra' })
    // The body names no length: the bucket's own spent window does.
    expect(classify429('codex', headers, JSON.stringify({ error: { type: 'usage_limit_reached' } }), 'gpt-6.3-astra').window).toEqual({ model: 'gpt-6-3-astra:5h' })
  })

  it('the account\'s bucket, no header, and a nameless bucket are the account\'s window by its length', () => {
    expect(classify429('codex', h({ 'x-codex-active-limit': 'codex' }), body(WEEK), 'gpt-6.3-astra').window).toBe('weekly')
    expect(classify429('codex', h({}), body(300), 'gpt-6.3-astra').window).toBe('5h')
    // Seen live: `premium` rode beside a spent weekly window, with credits and no name.
    expect(classify429('codex', h({ 'x-codex-active-limit': 'premium' }), body(WEEK), 'gpt-6.3-astra').window).toBe('weekly')
  })

  it('a refusal on a bucket of another name teaches the model its labels', () => {
    const headers = h({ 'x-codex-active-limit': 'astra_family', 'x-astra-family-limit-name': 'GPT-6-Astra' })
    expect(classify429('codex', headers, body(WEEK), 'gpt-6.3-astra').window).toEqual({ model: 'gpt-6-astra:week' })
    expect(tiersFor('codex', 'gpt-6.3-astra')).toContain('gpt-6-astra:week')
    expect(tiersFor('codex', 'gpt-6.2-sol')).not.toContain('gpt-6-astra:week')
  })

  it('the text "usage limit for <name>" names the model; the plain text and "for the week" do not', () => {
    expect(classifyLimitText('codex', "You've hit your usage limit for GPT-6.3-Astra. Switch to another model now, or try again at 4:10 PM.")).toEqual({ window: { model: 'gpt-6-3-astra' } })
    expect(classifyLimitText('codex', "You've hit your usage limit for the week")).toEqual({ window: 'weekly' })
    expect(classifyLimitText('codex', 'You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 14th, 2026 11:04 PM.')).toEqual({ window: '5h' })
  })
})

describe('the usage poll (G8, G9, G10)', () => {
  const rl = (used: number, seconds: number) => ({ used_percent: used, limit_window_seconds: seconds, reset_at: RESET })

  it('two buckets of two names stay two, a bucket\'s two windows two labels, and no window reads 0h (G9)', () => {
    const windows = codexUsageWindows({
      rate_limit: { primary_window: rl(100, 604800), secondary_window: null },
      additional_rate_limits: [
        { limit_name: 'GPT-6.2-Astra', rate_limit: { primary_window: rl(10, 18000), secondary_window: rl(4, 604800) } },
        { limit_name: 'GPT-6.3-Astra', rate_limit: { primary_window: rl(30, 900), secondary_window: null } }
      ]
    })
    expect(windows.map((w) => w.label)).toEqual(['week', 'gpt-6-2-astra:5h', 'gpt-6-2-astra:week', 'gpt-6-3-astra:15m'])
    expect(windowLabel(15)).toBe('15m')
    expect(windowLabel(0)).toBe('usage')
    expect([300, 600, 1440, WEEK].map(windowLabel)).toEqual(['5h', '10h', '1d', 'week'])
    // The span seen is one the model routes by from now on.
    expect(tiersFor('codex', 'gpt-6.3-astra')).toContain('gpt-6-3-astra:15m')
  })

  it('model_usage blocks the model it calls unavailable, until its available_at, and no other (G10)', () => {
    // The live answer of 2026-12-11.
    const windows = codexUsageWindows({
      rate_limit: { primary_window: rl(40, 604800), secondary_window: null },
      additional_rate_limits: null,
      model_usage: { 'gpt-6-astra': { available: false, available_at: '2026-12-15T04:04:25.386880Z', credits_would_enable: true }, 'gpt-6.2-sol': { available: true } }
    })
    const at = Date.parse('2026-12-15T04:04:25.386880Z')
    expect(windows).toEqual([
      { label: 'week', usedPercent: 40, periodMs: 604800_000, resetsAt: RESET * 1000 },
      { label: 'gpt-6-astra:gate', usedPercent: 100, resetsAt: at }
    ])
    const report: UsageReport = { profileName: 'p', windows }
    expect(hasRoom('codex', report, tiersFor('codex', 'gpt-6-astra'), at - 1)).toBe(false)
    expect(hasRoom('codex', report, tiersFor('codex', 'gpt-6-astra'), at + 1)).toBe(true)
    expect(hasRoom('codex', report, tiersFor('codex', 'gpt-6.3-astra'), at - 1)).toBe(true)
    expect(hasRoom('codex', report, tiersFor('codex', 'gpt-6.2-sol'), at - 1)).toBe(true)
  })

  const auth = (token: string, extra: Record<string, unknown> = {}): string => JSON.stringify({ tokens: { access_token: token, account_id: 'acct', ...extra } })
  const jwt = (exp: number): string => `x.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.y`

  it('a 401 on the usage read is a dead sign-in: expired, whoever holds the account (G8)', async () => {
    const fetch = vi.fn(async () => new Response('{"detail":"Unauthorized"}', { status: 401, headers: { 'content-type': 'application/json' } }))
    let dataDir: string
    ;({ dataDir, cleanup } = tempCore({ fetch }))
    vi.stubEnv('CODEX_HOME', join(dataDir, 'codex-home'))
    // The active account, with no newer live file to try.
    expect(await codex.usage(auth('dead'), true)).toMatchObject({ windows: [], expired: true })
    // A stored copy whose token has not reached its expiry: revoked.
    expect(await codex.usage(auth(jwt(Date.now() / 1000 + 3600)), false)).toMatchObject({ expired: true, note: 'login revoked. Add the account again' })
    // One whose refresh is refused.
    expect(await codex.usage(auth('old'), false, false, async () => null)).toMatchObject({ expired: true })
    // One only its owner can refresh is not called dead here.
    expect((await codex.usage(auth('old'), false)).expired).toBeUndefined()
  })

  it('the active account\'s live token gets the last word before it is called dead', async () => {
    const fetch = vi.fn(async (_url: string, init?: RequestInit) =>
      (init!.headers as Record<string, string>).Authorization === 'Bearer live' ? jsonResponse({ rate_limit: { primary_window: rl(7, 604800) } }) : new Response('{}', { status: 401, headers: { 'content-type': 'application/json' } })
    )
    let dataDir: string
    ;({ dataDir, cleanup } = tempCore({ fetch }))
    const home = join(dataDir, 'codex-home')
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'auth.json'), auth('live'))
    vi.stubEnv('CODEX_HOME', home)
    const result = await codex.usage(auth('stale'), true)
    expect(result.expired).toBeUndefined()
    expect(result.windows.map((w) => [w.label, w.usedPercent])).toEqual([['week', 7]])
    expect(result.updatedBlob).toBeUndefined()
  })

  it('a 403 from the edge is no word on the sign-in; a 403 the API wrote is', async () => {
    const answers = [
      new Response('<html>Just a moment...</html>', { status: 403, headers: { 'content-type': 'text/html; charset=UTF-8', 'cf-mitigated': 'challenge' } }),
      new Response('{"detail":"Forbidden"}', { status: 403, headers: { 'content-type': 'application/json' } })
    ]
    const fetch = vi.fn(async () => answers.shift()!)
    let dataDir: string
    ;({ dataDir, cleanup } = tempCore({ fetch }))
    vi.stubEnv('CODEX_HOME', join(dataDir, 'codex-home'))
    expect(await codex.usage(auth('t'), true)).toMatchObject({ windows: [], note: 'usage unavailable (403)' })
    expect(await codex.usage(auth('t'), true)).toMatchObject({ expired: true })
  })
})

describe('entitlement is not quota', () => {
  const NOT_FOUND = JSON.stringify({ error: { message: 'The model `gpt-6.3-astra` does not exist or you do not have access to it.', type: 'invalid_request_error', code: 'model_not_found' } })
  const DETAIL = JSON.stringify({ detail: "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account." })

  it('reads the two codes and the bare detail of openai/codex #67287, on a 400 alone', () => {
    expect(codexEntitlementCode(400, NOT_FOUND)).toBe('model_not_found')
    expect(codexEntitlementCode(400, JSON.stringify({ error: { code: 'model_not_in_accessible_catalog', message: 'no' } }))).toBe('model_not_in_accessible_catalog')
    expect(codexEntitlementCode(400, DETAIL)).toBe('model_not_found')
    expect(codexEntitlementCode(400, JSON.stringify({ error: { code: 'context_length_exceeded', message: 'too long' } }))).toBeNull()
    expect(codexEntitlementCode(429, NOT_FOUND)).toBeNull()
    expect(codexEntitlementCode(400, undefined)).toBeNull()
  })

  const codexAuth = (token: string): string => JSON.stringify({ tokens: { access_token: token, account_id: `acct-${token}` } })
  const ok = (): Response => new Response('data: {"ok":1}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
  const refused = (): Response => new Response(NOT_FOUND, { status: 400, headers: { 'content-type': 'application/json' } })
  const scoped = (thread: string, account: string, pin = false): string => `/codex/~t=${thread};a=${account}${pin ? ';pin=1' : ''}/v1/responses`
  const REQUEST = { method: 'POST', body: '{"model":"gpt-6.3-astra","input":"hi"}' }

  async function serve(hooks: ForwardHooks): Promise<string> {
    server = createServer((req, res) => void forward(req, res, hooks).catch(() => res.end()))
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r))
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`
  }

  function seed(fetch: (auth: string) => Response): { calls: string[]; dataDir: string } {
    const calls: string[] = []
    const { dataDir, cleanup: c } = tempCore({
      fetch: vi.fn(async (_url: string, init?: RequestInit) => {
        const bearer = (init!.headers as Record<string, string>).authorization
        calls.push(bearer)
        return fetch(bearer)
      })
    })
    cleanup = c
    for (const name of ['A', 'B']) {
      vault.upsertProfile('codex', { name, accountId: `acct-${name}`, createdAt: 1 })
      vault.saveSecret('codex', name, codexAuth(name))
    }
    pinProfile('codex', 'A')
    return { calls, dataDir }
  }

  it('a 400 model_not_found charges no window, and the host hears it as entitlement', async () => {
    const { calls, dataDir } = seed(() => refused())
    const picks: LimitInfo[] = []
    const answers: { status: number; body?: string }[] = []
    const base = await serve({ pickNext: async (info) => (picks.push(info), null), onResponse: (i) => answers.push({ status: i.status, body: i.body }) })
    const res = await globalThis.fetch(`${base}${scoped('T', 'A')}`, REQUEST)
    expect(res.status).toBe(400)
    expect(await res.text()).toBe(NOT_FOUND)
    expect(calls).toEqual(['Bearer A'])
    expect(picks).toEqual([{ service: 'codex', serviceId: 'codex', model: 'gpt-6.3-astra', limit: { window: 'transient', claim: 'model_not_found' }, entitlement: 'model_not_found', tried: ['A'], account: 'A', thread: 'T' }])
    expect(answers).toEqual([{ status: 400, body: NOT_FOUND }])
    // Nothing on file says the account is full.
    const cache = join(dataDir, 'usage-cache.json')
    expect(existsSync(cache) ? (JSON.parse(readFileSync(cache, 'utf8'))['codex:A']?.report.windows ?? []) : []).toEqual([])
  })

  it('with an account the host knows serves the model, the thread moves there and the same bytes replay', async () => {
    const { calls } = seed((bearer) => (bearer === 'Bearer A' ? refused() : ok()))
    const routed: unknown[] = []
    const base = await serve({ pickNext: async (info) => (info.entitlement ? 'B' : null), onRouted: (i) => routed.push(i) })
    const res = await globalThis.fetch(`${base}${scoped('T', 'A')}`, REQUEST)
    expect(res.status).toBe(200)
    expect(calls).toEqual(['Bearer A', 'Bearer B'])
    expect(routed).toEqual([{ service: 'codex', serviceId: 'codex', thread: 'T', account: 'B' }])
    expect(routeOf('T')).toBe('B')
    expect(pinnedProfile('codex')).toBe('A')
  })

  it('a pinned thread stays on its pin, and unscoped traffic never moves the global pin', async () => {
    const { calls } = seed((bearer) => (bearer === 'Bearer A' ? refused() : ok()))
    const picks: LimitInfo[] = []
    const base = await serve({ pickNext: async (info) => (picks.push(info), 'B') })
    const pinned = await globalThis.fetch(`${base}${scoped('P', 'A', true)}`, REQUEST)
    expect(pinned.status).toBe(400)
    expect(routeOf('P')).toBeUndefined()
    // The host still heard of the pin's refusal.
    expect(picks.map((p) => [p.thread, p.entitlement])).toEqual([['P', 'model_not_found']])
    const plain = await globalThis.fetch(`${base}/codex/v1/responses`, REQUEST)
    expect(plain.status).toBe(400)
    expect(picks).toHaveLength(1)
    expect(pinnedProfile('codex')).toBe('A')
    expect(calls).toEqual(['Bearer A', 'Bearer A'])
  })

  it('any other Codex 400 goes through as it came, asking nobody', async () => {
    const other = JSON.stringify({ error: { code: 'context_length_exceeded', message: 'too long' } })
    seed(() => new Response(other, { status: 400, headers: { 'content-type': 'application/json' } }))
    const picks: unknown[] = []
    const base = await serve({ pickNext: async (info) => (picks.push(info), 'B') })
    const res = await globalThis.fetch(`${base}${scoped('T', 'A')}`, REQUEST)
    expect(res.status).toBe(400)
    expect(await res.text()).toBe(other)
    expect(picks).toEqual([])
  })
})
