import { fetch, hooks } from '../config'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { OPENAI_CLIENT_ID, OPENAI_TOKEN_URL } from '../oauth'
import type { PlanInfo, UsageWindow } from '../shared/types'
import { isRunning, launchApp, quitApp } from '../apps'
import { cliProcesses, killAndWait, reopenSession, terminalOwns } from '../procs'
import type { Adapter, Captured, RefreshBlob, UsageResult } from './types'
import { decodeJwtPayload, retryAfterMs } from './types'
import { CODEX_GATE, codexBucketKey, codexBucketLabel, noteCodexBucket, windowLabel } from '../limits/codexBuckets'

/** The CLI's own directory, `$CODEX_HOME` else `~/.codex`, read at call time so a test can point it elsewhere. */
export const codexDir = (): string => process.env.CODEX_HOME || join(homedir(), '.codex')
const authPath = (): string => join(codexDir(), 'auth.json')
const DESKTOP_APP = 'Codex'
const DESKTOP_APP_PATH = '/Applications/Codex.app'

function identity(authJson: string): { accountId: string; email?: string } {
  const auth = JSON.parse(authJson)
  let email: string | undefined
  try {
    const payload = decodeJwtPayload(auth.tokens.id_token)
    if (typeof payload.email === 'string') email = payload.email
  } catch {
    // no id_token (e.g. API-key auth); fall through
  }
  const accountId = auth.tokens?.account_id ?? email
  if (!accountId) throw new Error('no account identity in auth.json')
  return { accountId, email }
}

export { windowLabel }

interface ApiWindow {
  used_percent?: number
  limit_window_seconds?: number
  reset_at?: number
}
interface ApiRateLimit {
  primary_window?: ApiWindow | null
  secondary_window?: ApiWindow | null
}

/** A rate limit's two windows; `bucket` is a model bucket's key, absent for the account's own. */
function pushApiWindows(windows: UsageWindow[], rl: ApiRateLimit | null | undefined, bucket?: { id?: string | null; name?: string | null; model?: string | null }): void {
  for (const w of [rl?.primary_window, rl?.secondary_window]) {
    if (!w || typeof w.used_percent !== 'number') continue
    const span = windowLabel(w.limit_window_seconds ? w.limit_window_seconds / 60 : undefined)
    const key = bucket ? noteCodexBucket({ ...bucket, span }) : null
    // Both windows of a bucket under one span would hide the second from every reader.
    const label = key ? codexBucketLabel(key, span) : span
    if (windows.some((x) => x.label === label)) continue
    windows.push({
      label,
      usedPercent: w.used_percent,
      periodMs: w.limit_window_seconds ? w.limit_window_seconds * 1000 : undefined,
      resetsAt: typeof w.reset_at === 'number' ? w.reset_at * 1000 : undefined
    })
  }
}

/** The usage endpoint's answer, as far as it is read. */
export interface CodexApiUsage {
  rate_limit?: ApiRateLimit | null
  /** A model's own bucket (Spark's; GPT-6.3 Astra's if it has one). The id's field name has moved between builds. */
  additional_rate_limits?: { limit_id?: string | null; metered_feature?: string | null; limit_name?: string | null; normal_model_slug?: string | null; rate_limit?: ApiRateLimit | null }[] | null
  /** Per model: whether a request would be taken now, and when it will be. Not in any Codex schema; read as found live on 2026-12-11. */
  model_usage?: Record<string, { available?: boolean; available_at?: string | null; credits_would_enable?: boolean } | null> | null
  /** The plan the account is on now (`promax`): the live word, ahead of the id_token's claim. */
  plan_type?: string | null
  rate_limit_reset_credits?: { available_count?: number } | null
}

/**
 * The windows of a usage answer. The account's bucket is `5h` and `week` by
 * length; a model's own bucket goes under `<key>:<span>` (codexBuckets.ts), so
 * "GPT-6.2-Astra" and "GPT-6.3-Astra" stay two rows and a bucket's two
 * windows two labels. A model `model_usage` says is unavailable is a full
 * `<model>:gate` window until its `available_at`; one it says is available
 * (or leaves out) gets none, and no window is room.
 */
export function codexUsageWindows(data: CodexApiUsage): UsageWindow[] {
  const windows: UsageWindow[] = []
  pushApiWindows(windows, data.rate_limit)
  for (const add of data.additional_rate_limits ?? []) {
    // A model-specific cap at zero stays in the data, as Claude's do:
    // whether an untouched cap earns a bar is the views' rule.
    pushApiWindows(windows, add.rate_limit, { id: add.limit_id ?? add.metered_feature, name: add.limit_name ?? add.limit_id ?? add.metered_feature ?? 'other', model: add.normal_model_slug })
  }
  for (const [slug, usage] of Object.entries(data.model_usage ?? {})) {
    const key = codexBucketKey(slug)
    if (!key || usage?.available !== false) continue
    const at = Date.parse(usage.available_at ?? '')
    windows.push({ label: codexBucketLabel(key, CODEX_GATE), usedPercent: 100, ...(Number.isFinite(at) ? { resetsAt: at } : {}) })
  }
  return windows
}

/** A usage read the provider refused: the sign-in, not the request. `code` is the body's own word for why. */
interface Refused {
  refused: true
  /** `token_expired` when the API says the access token is to be refreshed; null when the body named nothing. */
  code: string | null
}
interface UsageRead {
  refused?: undefined
  windows: UsageWindow[]
  banked?: number
  /** The plan the answer itself names (`plan_type`), when it does. */
  planType?: string
}

/**
 * A 401 is a refusal of the sign-in; so is a 403 the API itself wrote. A 403
 * from the edge in front of it (a challenge page) says nothing of the sign-in
 * and throws with the other failures. Uses Chromium's stack to pass Cloudflare.
 */
async function fetchApiUsage(auth: { tokens?: { access_token?: string; account_id?: string } }): Promise<UsageRead | Refused> {
  const { access_token, account_id } = auth.tokens ?? {}
  if (!access_token) throw new Error('no token')
  const headers: Record<string, string> = { Authorization: `Bearer ${access_token}` }
  if (account_id) headers['chatgpt-account-id'] = account_id
  const res = await fetch('https://chatgpt.com/backend-api/codex/usage', { headers })
  if (res.status === 401 || (res.status === 403 && !edgeRefusal(res))) return { refused: true, code: await refusalCode(res) }
  if (!res.ok) {
    const err = new Error(`${res.status}`) as Error & { retryAfterMs?: number }
    if (res.status === 429) err.retryAfterMs = retryAfterMs(res)
    throw err
  }
  const data = (await res.json()) as CodexApiUsage
  const banked = data.rate_limit_reset_credits?.available_count
  return {
    windows: codexUsageWindows(data),
    banked: typeof banked === 'number' ? banked : undefined,
    ...(typeof data.plan_type === 'string' && data.plan_type ? { planType: data.plan_type } : {})
  }
}

/** The error code a refusal's body names (`{"error": {"code": "token_expired"}}`), never the body itself. */
async function refusalCode(res: Response): Promise<string | null> {
  try {
    const body = (await res.json()) as { error?: { code?: unknown } | null; code?: unknown }
    const code = (body.error && typeof body.error === 'object' ? body.error.code : undefined) ?? body.code
    return typeof code === 'string' ? code : null
  } catch {
    return null
  }
}

/** The API's word that the access token is past use and the refresh token is the way on, whatever the token's own expiry says. */
const TOKEN_EXPIRED = 'token_expired'

/** A 403 the edge answered, not the API: a challenge header, or a page where the API writes JSON. */
const edgeRefusal = (res: Response): boolean =>
  res.headers.get('cf-mitigated') !== null || /text\/html/i.test(res.headers.get('content-type') ?? '')

/**
 * Every plan type Codex knows (the app-server's `PlanType`, 0.177.1), as he
 * reads it. A price only where OpenAI publishes one for that very type:
 * Free, Go $8, Plus $20, and the Pro tiers at $100, $200 and $500. `pro` is
 * Pro 200 and `promax` Pro 500 (both read live on his account); `prolite` is
 * taken to be Pro 100 by its place among the three and carries no price
 * until it is seen. A type not listed reads as its own words.
 */
export const CODEX_PLANS: Record<string, { name: string; monthlyUsd?: number }> = {
  free: { name: 'Free', monthlyUsd: 0 },
  go: { name: 'Go', monthlyUsd: 8 },
  plus: { name: 'Plus', monthlyUsd: 20 },
  prolite: { name: 'Pro 100' },
  pro: { name: 'Pro 200', monthlyUsd: 200 },
  promax: { name: 'Pro 500', monthlyUsd: 500 },
  team: { name: 'Team' },
  self_serve_business_prolite: { name: 'Business Pro 100' },
  self_serve_business_usage_based: { name: 'Business, usage based' },
  business: { name: 'Business' },
  ent26: { name: 'Enterprise' },
  enterprise_cbp_automation: { name: 'Enterprise, automation' },
  enterprise_cbp_usage_based: { name: 'Enterprise, usage based' },
  enterprise: { name: 'Enterprise' },
  edu: { name: 'Edu' },
  edu_plus: { name: 'Edu Plus' },
  edu_pro: { name: 'Edu Pro' },
  sci: { name: 'Science' },
  sci_plus: { name: 'Science Plus' },
  finserv: { name: 'Financial Services' },
  hc_consumption: { name: 'Healthcare, usage based' },
  law: { name: 'Law' }
}

/** A plan type as a name and, where published, a price; undefined for none and for Codex's own `unknown`. */
export function codexPlanOf(type: string | null | undefined): { name: string; monthlyUsd?: number } | undefined {
  const key = type?.trim().toLowerCase()
  if (!key || key === 'unknown') return undefined
  return CODEX_PLANS[key] ?? { name: key.split(/[_\s]+/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ') }
}

interface PlanClaims {
  chatgpt_plan_type?: string
  chatgpt_subscription_active_until?: string
  /** When OpenAI last looked the subscription up for this claim: a claim older than its own period's end knows nothing of what came after. */
  chatgpt_subscription_last_checked?: string
}

/**
 * The account's plan. OpenAI stamps the subscription into every id_token
 * under the `https://api.openai.com/auth` claim: `chatgpt_plan_type`,
 * `chatgpt_subscription_active_until` (on an auto-renewing plan, the next
 * billing date) and `chatgpt_subscription_last_checked`. Decode only; an
 * expired token still reads fine.
 *
 * The claim can be stale: a token minted today may carry a period that ended
 * weeks ago, last checked before it ended. So:
 *  - `live`, the plan a live read names (the usage answer's `plan_type`, the
 *    app-server's `planType`), wins over the claim's type. When the two
 *    differ, the claim's dates are another plan's and are dropped.
 *  - the plan is `lapsed` only when the claim was checked at or after its
 *    period's end (`last_checked >= active_until`) and that end is past;
 *  - a period that ended with no check since is a stale claim: the plan reads
 *    active with no renewal date.
 */
export function planFromAuth(authJson: string, live?: string | null, now = Date.now()): PlanInfo | undefined {
  let claims: PlanClaims | undefined
  try {
    claims = decodeJwtPayload(JSON.parse(authJson).tokens.id_token)['https://api.openai.com/auth'] as PlanClaims | undefined
  } catch {
    // no id_token (an API key, an access-only copy): the live read may still name the plan
  }
  const claimed = claims?.chatgpt_plan_type
  const tier = codexPlanOf(live) ?? codexPlanOf(claimed)
  if (!tier) return undefined
  const plain: PlanInfo = { name: tier.name, monthlyUsd: tier.monthlyUsd, status: 'active' }
  if (codexPlanOf(live) && live!.trim().toLowerCase() !== claimed?.trim().toLowerCase()) return plain
  const until = Date.parse(claims?.chatgpt_subscription_active_until ?? '')
  if (!Number.isFinite(until)) return plain
  if (until >= now) return { ...plain, renewsAt: until, anchorDay: new Date(until).getUTCDate() }
  const checked = Date.parse(claims?.chatgpt_subscription_last_checked ?? '')
  // Past its end and checked since: it ended. Past its end and not checked since: nobody looked, so nothing is known to have ended.
  return Number.isFinite(checked) && checked >= until ? { ...plain, renewsAt: until, anchorDay: new Date(until).getUTCDate(), status: 'lapsed' } : plain
}

const accessTokenOf = (text: string): unknown => (JSON.parse(text) as { tokens?: { access_token?: unknown } }).tokens?.access_token

/** The live auth.json when it is this account's and holds an access token none of `tried` did; null otherwise. */
function liveBlobPast(blob: string, tried: readonly unknown[] = []): string | null {
  try {
    const live = readFileSync(authPath(), 'utf8')
    const token = accessTokenOf(live)
    return identity(live).accountId === identity(blob).accountId && typeof token === 'string' && token !== accessTokenOf(blob) && !tried.includes(token) ? live : null
  } catch {
    return null
  }
}

/**
 * The least time between two renewals of one account's refused sign-in: the
 * host's CLI asked to renew the live one (`Hooks.renewLive`), or a stored
 * copy's own refresh on the API's `token_expired`. A renewal that did not
 * help is not asked again every poll; the account reads expired meanwhile.
 */
export const RENEW_FLOOR_MS = 10 * 60_000
const renewedAt = new Map<string, number>()
const renewing = new Map<string, Promise<unknown>>()

/** One renewal in flight per account (a second caller joins it), and `RENEW_FLOOR_MS` between two; null inside the floor. */
function renewOnce<T>(key: string, work: () => Promise<T>): Promise<T | null> {
  const running = renewing.get(key)
  if (running) return running as Promise<T | null>
  if (Date.now() - (renewedAt.get(key) ?? -Infinity) < RENEW_FLOOR_MS) return Promise.resolve(null)
  renewedAt.set(key, Date.now())
  const p = work().finally(() => renewing.delete(key))
  renewing.set(key, p)
  return p
}

/** Test seam: forget every renewal's time. */
export function forgetCodexRenewals(): void {
  renewedAt.clear()
  renewing.clear()
}

const accountKey = (blob: string): string => {
  try {
    return identity(blob).accountId
  } catch {
    return ''
  }
}

/** Renew stored logins once the access token has under two days left. */
const REFRESH_MARGIN_MS = 48 * 3_600_000

/** sha256 of the blob's refresh token, or null for a blob that cannot refresh (an API key, an access-only copy). */
function lineageOf(authJson: string): string | null {
  try {
    const token = (JSON.parse(authJson) as { tokens?: { refresh_token?: unknown } }).tokens?.refresh_token
    return typeof token === 'string' ? createHash('sha256').update(token).digest('hex') : null
  } catch {
    return null
  }
}

/** Milliseconds until the stored access token expires; null when unreadable. */
export function accessMsLeft(authJson: string): number | null {
  try {
    const token = (JSON.parse(authJson) as { tokens?: { access_token?: string } }).tokens
      ?.access_token
    const payload = token?.split('.')[1]
    if (!payload) return null
    const exp = (JSON.parse(Buffer.from(payload, 'base64url').toString()) as { exp?: number }).exp
    return typeof exp === 'number' ? exp * 1000 - Date.now() : null
  } catch {
    return null
  }
}

/** One POST to the token endpoint with the blob's own refresh token; the caller (refresh.ts) holds the lock and owns the save. */
export async function refreshAuth(authJson: string): Promise<string | null> {
  const auth = JSON.parse(authJson)
  const refreshToken = auth.tokens?.refresh_token
  if (typeof refreshToken !== 'string') return null
  const res = await fetch(OPENAI_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: OPENAI_CLIENT_ID,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      scope: 'openid profile email'
    })
  }).catch(() => null)
  if (!res?.ok) return null
  const data = (await res.json()) as { access_token?: string; refresh_token?: string; id_token?: string }
  if (!data.access_token) return null
  return JSON.stringify({
    ...auth,
    tokens: {
      ...auth.tokens,
      access_token: data.access_token,
      refresh_token: data.refresh_token ?? refreshToken,
      id_token: data.id_token ?? auth.tokens?.id_token
    },
    last_refresh: new Date().toISOString()
  })
}

function readFirstLine(path: string): string {
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(8192)
    const n = readSync(fd, buf, 0, buf.length, 0)
    const text = buf.subarray(0, n).toString('utf8')
    return text.slice(0, text.indexOf('\n') === -1 ? undefined : text.indexOf('\n'))
  } finally {
    closeSync(fd)
  }
}

/** Newest session id recorded for a working directory, from rollout file metadata. */
function latestSessionFor(cwd: string): string | null {
  const root = join(codexDir(), 'sessions')
  if (!existsSync(root)) return null
  const files: { path: string; mtime: number }[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.name.endsWith('.jsonl')) files.push({ path, mtime: statSync(path).mtimeMs })
    }
  }
  walk(root)
  files.sort((a, b) => b.mtime - a.mtime)
  for (const f of files.slice(0, 30)) {
    try {
      const meta = JSON.parse(readFirstLine(f.path)).payload
      if (meta?.cwd === cwd) return meta.id ?? meta.session_id ?? null
    } catch {
      // not a meta line; skip
    }
  }
  return null
}

/**
 * The active account's usage read was refused. The CLI owns that sign-in's
 * rotation, so nothing here presents its refresh token. In order:
 *  1. the live auth.json may already be past the stored copy: its token is tried;
 *  2. else the host is asked to have its Codex CLI renew (`Hooks.renewLive`:
 *     no model request), once in flight per account and once per
 *     `RENEW_FLOOR_MS`, and the renewed live token is tried.
 * Only when both fail is the sign-in expired. A read that worked on the live
 * token says so (`liveChanged`), and the stored copy follows through the
 * guarded recapture, never through this poll's own save.
 */
async function activeRefused(blob: string, plan: PlanInfo | undefined, read: (result: UsageRead, from: string) => UsageResult): Promise<UsageResult> {
  const tried: unknown[] = []
  const tryLive = async (): Promise<UsageResult | null> => {
    const live = liveBlobPast(blob, tried)
    if (!live) return null
    tried.push(accessTokenOf(live))
    const again = await fetchApiUsage(JSON.parse(live))
    return again.refused ? null : { ...read(again, live), liveChanged: true }
  }
  const first = await tryLive()
  if (first) return first
  const renew = hooks().renewLive
  if (renew) {
    const renewed = await renewOnce(`live:${accountKey(blob)}`, () => renew('codex').catch(() => false))
    const second = renewed ? await tryLive() : null
    if (second) return second
  }
  return { plan, windows: [], note: 'session expired', expired: true }
}

export const codex: Adapter = {
  id: 'codex',
  name: 'Codex',
  billingUrl: 'https://chatgpt.com/#settings/Subscription',
  supportsLogin: true,
  targets: [
    { id: 'cli', label: 'Restart terminal sessions' },
    { id: 'desktop', label: 'Codex app' }
  ],

  detect: () => existsSync(codexDir()),

  async liveAccountId() {
    try {
      return identity(readFileSync(authPath(), 'utf8')).accountId
    } catch {
      return null
    }
  },

  /**
   * Token-level identity of a grant, as claude.ts does it: the refresh token
   * rotates with every renewal, so matching the live file's against a stored
   * blob's says whether the blob IS the grant the CLI here keeps refreshing.
   * Handing that one to another host would put two refreshers on it.
   * Null only when auth.json is not there or holds no refresh token; a file
   * that cannot be read or parsed throws (see Adapter.liveFingerprint).
   */
  async liveFingerprint() {
    let text: string
    try {
      text = readFileSync(authPath(), 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw e
    }
    JSON.parse(text)
    return lineageOf(text)
  },

  fingerprintOf(blob: string) {
    return lineageOf(blob)
  },

  async capture(): Promise<Captured> {
    if (!existsSync(authPath())) throw new Error('not signed in. Use Add account')
    const blob = readFileSync(authPath(), 'utf8')
    return { ...identity(blob), blob }
  },

  async activate(blob: string | null, _extra, on: Set<string>): Promise<string[]> {
    if (blob === null) throw new Error('no saved sign-in for this account')
    const notes: string[] = []
    const desktopInstalled = on.has('desktop') && existsSync(DESKTOP_APP_PATH)
    const wasRunning = desktopInstalled && (await isRunning(DESKTOP_APP).catch(() => false))
    if (wasRunning) await quitApp(DESKTOP_APP)

    // T3's embedded sessions run in ptys: kill them so T3 respawns them itself,
    // and keep them out of the Terminal sweep so they never jump apps.
    // Only kill what a scriptable terminal owns, so it can go back in its own
    // tab. Every other host is left alone; no per-application special cases.
    const candidates = on.has('cli') ? await cliProcesses('codex') : []
    const sessions: typeof candidates = []
    const untouched: typeof candidates = []
    for (const s of candidates) {
      ;(await terminalOwns(s.tty)) ? sessions.push(s) : untouched.push(s)
    }

    if (sessions.length > 0) await killAndWait(sessions.map((s) => s.pid))

    writeFileSync(authPath(), blob, { mode: 0o600 })

    if (wasRunning) {
      await launchApp(DESKTOP_APP)
      notes.push('Codex app restarted')
    }
    let resumed = 0
    for (const s of sessions) {
      const sessionId = s.cwd ? latestSessionFor(s.cwd) : null
      if (await reopenSession(s, sessionId ? `codex resume ${sessionId}` : 'codex')) resumed++
    }
    if (resumed > 0) notes.push(`resumed ${resumed} codex session${resumed > 1 ? 's' : ''} in place`)
    if (untouched.length > 0) {
      notes.push(
        `${untouched.length} session${untouched.length > 1 ? 's' : ''} left running on the old account — Aliax only restarts sessions in Terminal or iTerm`
      )
    }
    if (sessions.length === 0 && untouched.length === 0 && !wasRunning) {
      notes.push('takes effect for new codex runs')
    }
    return notes
  },

  async usage(blob: string, isActive: boolean, _force?: boolean, refresh: RefreshBlob | null = null): Promise<UsageResult> {
    // Resolved up front and attached to every return: the plan lives in the
    // stored token itself, so it should show even when the usage call fails.
    const plan = planFromAuth(blob)
    // A read that answered: its own plan_type wins over the id_token's claim.
    const read = (result: UsageRead, from: string): UsageResult => ({ windows: result.windows, banked: result.banked, plan: planFromAuth(from, result.planType) ?? plan })
    try {
      const msLeft = accessMsLeft(blob)

      // Saved copies renew themselves before the 10-day access token runs out,
      // so an untouched account stays signed in indefinitely. Never the active
      // account: the CLI owns that file, and a second refresher racing the same
      // rotating token family is exactly what gets a grant revoked. The
      // callback (refresh.ts) holds the per-profile lock and asks the owner
      // instead of the endpoint for a copy another environment owns.
      if (!isActive && refresh && msLeft !== null && msLeft < REFRESH_MARGIN_MS) {
        const updatedBlob = await refresh(blob)
        if (updatedBlob) {
          const early = await fetchApiUsage(JSON.parse(updatedBlob))
          if (!early.refused) return { ...read(early, updatedBlob), updatedBlob }
        }
      }

      const result = await fetchApiUsage(JSON.parse(blob))
      if (!result.refused) return read(result, blob)
      if (isActive) return await activeRefused(blob, plan, read)
      // A rejected token that has not reached its expiry was revoked, not
      // expired: refreshing there would present a refresh token the provider
      // may have superseded, which reads as theft upstream and kills any
      // surviving session too. Unless the API itself says the token expired
      // and is to be refreshed (`token_expired`, as after a change of plan):
      // then the stored refresh token is the way on, once per floor.
      const told = result.code === TOKEN_EXPIRED
      if (msLeft !== null && msLeft > 0 && !told) return { plan, windows: [], note: 'login revoked. Add the account again', expired: true }
      if (!refresh) return { plan, windows: [], note: 'waiting for the gateway owner to refresh' }
      const early = msLeft !== null && msLeft > 0
      const updatedBlob = early ? await renewOnce(`stored:${accountKey(blob)}`, () => refresh(blob)) : await refresh(blob)
      if (!updatedBlob) return { plan, windows: [], note: 'session expired. Add the account again', expired: true }
      const again = await fetchApiUsage(JSON.parse(updatedBlob))
      if (again.refused) return { plan, windows: [], note: 'session expired', expired: true, updatedBlob }
      return { ...read(again, updatedBlob), updatedBlob }
    } catch (e) {
      const message = (e as Error).message
      if (message === '429') {
        const retry = (e as { retryAfterMs?: number }).retryAfterMs
        return { plan, windows: [], note: 'usage temporarily unavailable', retryAfterMs: retry }
      }
      return { plan, windows: [], note: `usage unavailable (${message})` }
    }
  }
}
