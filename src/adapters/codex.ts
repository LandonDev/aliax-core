import { fetch } from '../config'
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

/**
 * A 401 → null (the sign-in is refused); so is a 403 the API itself wrote.
 * A 403 from the edge in front of it (a challenge page) says nothing of the
 * sign-in and throws with the other failures. Uses Chromium's stack to pass Cloudflare.
 */
async function fetchApiUsage(auth: {
  tokens?: { access_token?: string; account_id?: string }
}): Promise<{ windows: UsageWindow[]; banked?: number } | null> {
  const { access_token, account_id } = auth.tokens ?? {}
  if (!access_token) throw new Error('no token')
  const headers: Record<string, string> = { Authorization: `Bearer ${access_token}` }
  if (account_id) headers['chatgpt-account-id'] = account_id
  const res = await fetch('https://chatgpt.com/backend-api/codex/usage', { headers })
  if (res.status === 401 || (res.status === 403 && !edgeRefusal(res))) return null
  if (!res.ok) {
    const err = new Error(`${res.status}`) as Error & { retryAfterMs?: number }
    if (res.status === 429) err.retryAfterMs = retryAfterMs(res)
    throw err
  }
  const data = (await res.json()) as CodexApiUsage
  const banked = data.rate_limit_reset_credits?.available_count
  return { windows: codexUsageWindows(data), banked: typeof banked === 'number' ? banked : undefined }
}

/** A 403 the edge answered, not the API: a challenge header, or a page where the API writes JSON. */
const edgeRefusal = (res: Response): boolean =>
  res.headers.get('cf-mitigated') !== null || /text\/html/i.test(res.headers.get('content-type') ?? '')

/**
 * OpenAI stamps the subscription into every id_token under the
 * `https://api.openai.com/auth` claim: `chatgpt_plan_type` plus
 * `chatgpt_subscription_active_until`, which on an auto-renewing plan is the
 * next billing date. No endpoint call needed — and the claims stay current
 * because every token refresh mints a new id_token (invariant 17 keeps stored
 * blobs rotating). Decode only; an expired token still reads fine.
 */
const CODEX_PLANS: Record<string, { name: string; monthlyUsd?: number }> = {
  free: { name: 'Free', monthlyUsd: 0 },
  plus: { name: 'Plus', monthlyUsd: 20 },
  pro: { name: 'Pro', monthlyUsd: 200 },
  team: { name: 'Team' },
  business: { name: 'Business' },
  enterprise: { name: 'Enterprise' }
}

function planFromAuth(authJson: string): PlanInfo | undefined {
  try {
    const claims = decodeJwtPayload(JSON.parse(authJson).tokens.id_token)
    const auth = claims['https://api.openai.com/auth'] as
      | { chatgpt_plan_type?: string; chatgpt_subscription_active_until?: string }
      | undefined
    const type = auth?.chatgpt_plan_type
    if (!type) return undefined
    const tier = CODEX_PLANS[type] ?? { name: type.charAt(0).toUpperCase() + type.slice(1) }
    const until = Date.parse(auth?.chatgpt_subscription_active_until ?? '')
    return {
      name: tier.name,
      monthlyUsd: tier.monthlyUsd,
      renewsAt: Number.isFinite(until) ? until : undefined,
      anchorDay: Number.isFinite(until) ? new Date(until).getUTCDate() : undefined,
      status: Number.isFinite(until) && until < Date.now() ? 'lapsed' : 'active'
    }
  } catch {
    return undefined
  }
}

/** The live auth.json when it is this account's and holds another access token than `blob`; null otherwise. */
function liveBlobPast(blob: string): string | null {
  try {
    const live = readFileSync(authPath(), 'utf8')
    const token = (text: string): unknown => (JSON.parse(text) as { tokens?: { access_token?: unknown } }).tokens?.access_token
    return identity(live).accountId === identity(blob).accountId && typeof token(live) === 'string' && token(live) !== token(blob) ? live : null
  } catch {
    return null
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
          if (early !== null)
            return { ...early, plan: planFromAuth(updatedBlob) ?? plan, updatedBlob }
        }
      }

      let result = await fetchApiUsage(JSON.parse(blob))
      if (result === null) {
        if (isActive) {
          // The CLI owns the live file and may have rotated past the stored copy: its token gets the last word
          // before the sign-in is called dead. Read only; the stored copy is not this poll's to replace.
          const live = liveBlobPast(blob)
          const again = live ? await fetchApiUsage(JSON.parse(live)) : null
          if (again !== null) return { ...again, plan: planFromAuth(live!) ?? plan }
          return { plan, windows: [], note: 'session expired', expired: true }
        }
        // A rejected token that has not reached its expiry was revoked, not
        // expired. Refreshing here would present a superseded refresh token,
        // which reads as theft upstream and kills any surviving session too.
        if (msLeft !== null && msLeft > 0)
          return { plan, windows: [], note: 'login revoked. Add the account again', expired: true }
        if (!refresh) return { plan, windows: [], note: 'waiting for the gateway owner to refresh' }
        const updatedBlob = await refresh(blob)
        if (!updatedBlob)
          return { plan, windows: [], note: 'session expired. Add the account again', expired: true }
        result = await fetchApiUsage(JSON.parse(updatedBlob))
        if (result === null) return { plan, windows: [], note: 'session expired', expired: true, updatedBlob }
        return { ...result, plan: planFromAuth(updatedBlob) ?? plan, updatedBlob }
      }
      return { ...result, plan }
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
