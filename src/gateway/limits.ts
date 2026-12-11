/**
 * Rate-limit facts the gateway can read off traffic it forwards, so the
 * pinned account's windows move with every turn instead of waiting for a poll.
 *
 * Claude sends `anthropic-ratelimit-unified-*` headers on every response:
 * utilization is a 0..1 fraction (it can pass 1), resets are epoch seconds.
 * Codex's windows arrive as an app-server snapshot; its headers are read only
 * on a 429, to tell a model's own bucket from the account's.
 */
import type { ServiceId, UsageWindow } from '../shared/types'
import { CODEX_GENERAL, codexBucketLabel, noteCodexBucket, windowLabel } from '../limits/codexBuckets'

/**
 * Model families that carry their own weekly cap in Claude's `limits` array.
 * Extend when a new scoped cap shows up there; an absent cap counts as room.
 */
export const SCOPED_CAPS: [RegExp, string][] = [[/fable/i, 'Fable']]

/** The label of the model's own weekly cap (Fable for a Fable model), null when it has none. */
export function scopedCapOf(serviceId: ServiceId, model: string | null | undefined): string | null {
  if (serviceId !== 'claude-code' || !model) return null
  for (const [re, label] of SCOPED_CAPS) if (re.test(model)) return label
  return null
}

export interface HeaderLike {
  get(name: string): string | null
}

export type UnifiedStatus = 'allowed' | 'allowed_warning' | 'rejected'

export interface UnifiedLimits {
  status: UnifiedStatus | null
  /** When the limiting window lifts, epoch ms. */
  resetsAt?: number
  /** Which window is limiting: `five_hour`, `seven_day`, `overage`, … */
  representativeClaim?: string
  /** The rolling 5h and Weekly windows, as `usage()` would label them. */
  windows: UsageWindow[]
  overage?: { status?: string; usedPercent?: number; resetsAt?: number }
}

const PREFIX = 'anthropic-ratelimit-unified'
const WEEK_MS = 7 * 86_400_000
const ROLLING: [key: string, label: string, periodMs: number][] = [
  ['5h', '5h', 5 * 3_600_000],
  ['7d', 'Weekly', WEEK_MS]
]
/**
 * The model's own weekly cap rides as `7d_oi` ("overage included"): only a
 * response for a scoped model (Fable) carries it, and its reset matches the
 * usage poll's Fable window exactly, so it lands under that window's label.
 */
const SCOPED_KEY = '7d_oi'

const num = (v: string | null): number | undefined => {
  if (v === null || v.trim() === '') return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}
const epochMs = (v: string | null): number | undefined => {
  const n = num(v)
  return n === undefined ? undefined : n * 1000
}
const percent = (fraction: number): number => Math.round(fraction * 1000) / 10
const isStatus = (v: string | null): v is UnifiedStatus =>
  v === 'allowed' || v === 'allowed_warning' || v === 'rejected'

/**
 * Null when the response carries no unified headers at all. `scopedLabel` is
 * the requesting model's own cap (`scopedCapOf`): the `7d_oi` window lands
 * under it, and is dropped when the model has none.
 */
export function parseUnifiedHeaders(headers: HeaderLike, scopedLabel: string | null = null): UnifiedLimits | null {
  const get = (suffix: string): string | null => headers.get(`${PREFIX}-${suffix}`)
  const status = get('status')
  const windows: UsageWindow[] = []
  const rolling: [string, string, number][] = scopedLabel ? [...ROLLING, [SCOPED_KEY, scopedLabel, WEEK_MS]] : ROLLING
  for (const [key, label, periodMs] of rolling) {
    const utilization = num(get(`${key}-utilization`))
    if (utilization === undefined) continue
    windows.push({ label, usedPercent: percent(utilization), periodMs, resetsAt: epochMs(get(`${key}-reset`)) })
  }
  const overageStatus = get('overage-status')
  const overageUtilization = num(get('overage-utilization'))
  if (status === null && windows.length === 0 && overageStatus === null && overageUtilization === undefined) return null
  const out: UnifiedLimits = { status: isStatus(status) ? status : null, windows }
  const resetsAt = epochMs(get('reset'))
  if (resetsAt !== undefined) out.resetsAt = resetsAt
  const claim = get('representative-claim')
  if (claim) out.representativeClaim = claim
  if (overageStatus !== null || overageUtilization !== undefined) {
    out.overage = {
      status: overageStatus ?? undefined,
      usedPercent: overageUtilization === undefined ? undefined : percent(overageUtilization),
      resetsAt: epochMs(get('overage-reset'))
    }
  }
  return out
}

/** The app-server's rate-limit payloads, either key style. */
interface SnapshotWindow {
  usedPercent?: number
  used_percent?: number
  windowDurationMins?: number | null
  window_minutes?: number | null
  resetsAt?: number | null
  resets_at?: number | null
}
interface Snapshot {
  /** `account/rateLimits/updated` wraps its one bucket; `account/rateLimits/read` answers the account's own here. */
  rateLimits?: Snapshot | null
  /** `account/rateLimits/read` alone: every bucket, keyed by its `limit_id`. */
  rateLimitsByLimitId?: Record<string, Snapshot | null> | null
  limitId?: string | null
  limit_id?: string | null
  limitName?: string | null
  limit_name?: string | null
  normalModelSlug?: string | null
  normal_model_slug?: string | null
  planType?: string | null
  plan_type?: string | null
  primary?: SnapshotWindow | null
  secondary?: SnapshotWindow | null
}

const snapshotId = (b: Snapshot): string => (b.limitId ?? b.limit_id ?? CODEX_GENERAL).toLowerCase()

/**
 * The plan an app-server rate-limit payload names (`planType` on the account's
 * own bucket; a model's bucket and a sparse update may carry none): the live
 * word on the account's plan. Null when it names none, or Codex's `unknown`.
 */
export function codexSnapshotPlan(snapshot: unknown): string | null {
  if (!snapshot || typeof snapshot !== 'object') return null
  const s = snapshot as Snapshot
  const buckets = [s.rateLimits, s.rateLimitsByLimitId?.[CODEX_GENERAL], s.rateLimits || s.rateLimitsByLimitId ? null : s]
  for (const b of buckets) {
    const type = b?.planType ?? b?.plan_type
    if (typeof type === 'string' && type && type !== 'unknown' && snapshotId(b!) === CODEX_GENERAL) return type
  }
  return null
}

/**
 * Codex windows from an app-server payload, whole: a rolling update's one
 * bucket, or a read's every bucket. Only the account's own bucket (`limitId`
 * `codex`, or none) is its `5h` and `week`, labelled the way the usage poll
 * labels them so the two sources merge into the same rows. Any other bucket
 * is a model's own and goes under `<key>:<span>` (limits/codexBuckets.ts): a
 * 6.3-only snapshot never overwrites the account's bars.
 */
export function codexSnapshotToWindows(snapshot: unknown): UsageWindow[] {
  if (!snapshot || typeof snapshot !== 'object') return []
  const s = snapshot as Snapshot
  const byId = s.rateLimitsByLimitId && typeof s.rateLimitsByLimitId === 'object' ? s.rateLimitsByLimitId : null
  const buckets: Snapshot[] = Object.entries(byId ?? {}).flatMap(([id, b]) => (b && typeof b === 'object' ? [{ ...b, limitId: b.limitId ?? b.limit_id ?? id }] : []))
  const single = s.rateLimits ?? (byId ? null : s)
  if (single && !buckets.some((b) => snapshotId(b) === snapshotId(single))) buckets.push(single)
  const windows: UsageWindow[] = []
  for (const bucket of buckets) {
    for (const w of [bucket.primary, bucket.secondary]) {
      const used = w?.usedPercent ?? w?.used_percent
      if (!w || typeof used !== 'number') continue
      const minutes = w.windowDurationMins ?? w.window_minutes ?? undefined
      const reset = w.resetsAt ?? w.resets_at ?? undefined
      const span = windowLabel(minutes)
      const key = noteCodexBucket({ id: bucket.limitId ?? bucket.limit_id, name: bucket.limitName ?? bucket.limit_name, model: bucket.normalModelSlug ?? bucket.normal_model_slug, span })
      const label = key ? codexBucketLabel(key, span) : span
      if (windows.some((x) => x.label === label)) continue
      windows.push({
        label,
        usedPercent: used,
        periodMs: minutes ? minutes * 60_000 : undefined,
        // The app-server reports seconds; a millisecond value would already be huge.
        resetsAt: typeof reset === 'number' ? (reset < 1e12 ? reset * 1000 : reset) : undefined
      })
    }
  }
  return windows
}

/** Which bucket a 429 charged. `transient` means "the CLI retries this itself". */
export type LimitWindow = '5h' | 'weekly' | 'credits' | 'transient' | { model: string }

export interface Limit {
  window: LimitWindow
  /** When the bucket lifts, epoch ms. */
  resetsAt?: number
  /** The raw `representative-claim` (Claude) or `rate_limit_reached_type` (Codex), for the log. */
  claim?: string
}

/**
 * `anthropic-ratelimit-unified-representative-claim` → window, for the fixed
 * claims. Seeded from the CLI's own window names; a claim the live capture
 * shows that is missing here falls back to its prefix, then to the body text.
 * `seven_day_overage_included` is model-relative (the `7d_oi` window: the
 * requesting model's own cap) and is resolved in `classifyClaude` instead.
 */
export const CLAIM_WINDOWS: Record<string, LimitWindow> = {
  five_hour: '5h',
  seven_day: 'weekly',
  seven_day_opus: { model: 'Opus' },
  seven_day_sonnet: { model: 'Sonnet' },
  seven_day_fable: { model: 'Fable' },
  seven_day_cowork: { model: 'Cowork' },
  overage: 'credits'
}

const CLAUDE_TEXT: [RegExp, (m: RegExpMatchArray) => LimitWindow][] = [
  [/session limit/i, () => '5h'],
  [/weekly limit/i, () => 'weekly'],
  [/reached your (\w+) limit/i, (m) => ({ model: m[1][0].toUpperCase() + m[1].slice(1).toLowerCase() })],
  [/usage credits|spend limit|out of credits|shared budget|extra usage/i, () => 'credits']
]

const SCOPED_CLAIM = 'seven_day_overage_included'

function classifyClaude(headers: HeaderLike, body: string, model: string | null | undefined): Limit {
  const unified = parseUnifiedHeaders(headers)
  // No unified headers: an edge or overload answer, which the CLI retries itself.
  if (!unified) return { window: 'transient' }
  const claim = unified.representativeClaim
  const base: Limit = { resetsAt: unified.resetsAt, claim, window: 'transient' }
  if (unified.status === 'rejected' && claim) {
    const known = CLAIM_WINDOWS[claim]
    if (known) return { ...base, window: known }
    const cap = claim === SCOPED_CLAIM ? scopedCapOf('claude-code', model) : null
    if (cap) return { ...base, window: { model: cap } }
    if (claim.startsWith('seven_day')) return { ...base, window: 'weekly' }
    if (claim.startsWith('five_hour')) return { ...base, window: '5h' }
  }
  for (const [re, window] of CLAUDE_TEXT) {
    const m = body.match(re)
    if (m) return { ...base, window: window(m) }
  }
  // Rejected for a reason we cannot name: still a real limit, charge the 5h window.
  if (unified.status === 'rejected') return { ...base, window: '5h' }
  return base
}

interface CodexError {
  type?: string
  code?: string
  message?: string
  rate_limit_reached_type?: string
  limit_window_minutes?: number
  resets_at?: number
  resets_in_seconds?: number
}

function codexError(body: string): CodexError {
  try {
    const parsed = JSON.parse(body)
    const error = parsed?.error ?? parsed ?? {}
    return (typeof error === 'object' ? error : { message: String(error) }) as CodexError
  } catch {
    return { message: body }
  }
}

/**
 * The model bucket a Codex 429 charged, by the rule Codex itself words its
 * refusal with: `x-codex-active-limit` names the bucket, and the limit is a
 * model's own only when that bucket carries a display name other than the
 * account's (`x-<id>-limit-name`). A nameless bucket (`premium`, seen live
 * beside a spent weekly window) is the account's refusal.
 */
function codexActiveBucket(headers: HeaderLike, model: string | null, span: (minutes: number | undefined) => string): string | null {
  const id = headers.get('x-codex-active-limit')?.trim()
  if (!id || id.toLowerCase() === CODEX_GENERAL) return null
  const prefix = `x-${id.toLowerCase().replace(/_/g, '-')}`
  const name = headers.get(`${prefix}-limit-name`)?.trim()
  if (!name || name.toLowerCase() === CODEX_GENERAL) return null
  // The bucket's own headers say which of its windows is spent when the body does not.
  const spent = (['primary', 'secondary'] as const).find((w) => (num(headers.get(`${prefix}-${w}-used-percent`)) ?? 0) >= 100)
  const label = span(spent ? num(headers.get(`${prefix}-${spent}-window-minutes`)) : undefined)
  const key = noteCodexBucket({ id, name, model, span: label })
  return key ? codexBucketLabel(key, label) : null
}

function classifyCodex(headers: HeaderLike, body: string, model: string | null): Limit {
  const error = codexError(body)
  const kind = error.type ?? error.code ?? ''
  const code = error.code ?? error.type ?? ''
  const message = error.message ?? ''
  const resetsAt =
    typeof error.resets_at === 'number'
      ? error.resets_at < 1e12
        ? error.resets_at * 1000
        : error.resets_at
      : typeof error.resets_in_seconds === 'number'
        ? Date.now() + error.resets_in_seconds * 1000
        : undefined
  if (kind === 'usage_limit_reached' || code === 'usage_limit_reached') {
    const which = error.rate_limit_reached_type
    // The window's own length wins: a plan whose primary window is weekly
    // says limit_window_minutes 10080 and no type at all.
    const minutes = typeof error.limit_window_minutes === 'number' && error.limit_window_minutes > 0 ? error.limit_window_minutes : undefined
    const bucket = codexActiveBucket(headers, model, (own) => windowLabel(minutes ?? own))
    if (bucket) return { window: { model: bucket }, resetsAt, claim: headers.get('x-codex-active-limit') ?? which }
    const weekly = minutes !== undefined ? minutes >= 1440 : which === 'secondary' || (!which && /week/i.test(message))
    const window: LimitWindow = weekly ? 'weekly' : '5h'
    return { window, resetsAt, claim: which }
  }
  if (/quota_exceeded|usage_not_included|insufficient_quota|credits/i.test(`${kind} ${code} ${message}`)) {
    return { window: 'credits', resetsAt }
  }
  return { window: 'transient', resetsAt }
}

/** The codes a Codex 400 names when the account may not use the model: its plan lacks it, or the rollout has not reached it. */
export const CODEX_ENTITLEMENT_CODES = ['model_not_found', 'model_not_in_accessible_catalog'] as const

/**
 * Entitlement is not quota: the code of a Codex 400 that refuses the model
 * for this account, or null for any other answer. Nothing is charged for it
 * and no window is full; the model is simply not this account's to use.
 * The bare `detail` form is the one openai/codex #67287 shows.
 */
export function codexEntitlementCode(status: number, body: string | undefined): string | null {
  if (status !== 400 || !body) return null
  const error = codexError(body) as CodexError & { detail?: string }
  const named = [error.code, error.type].find((c) => typeof c === 'string' && (CODEX_ENTITLEMENT_CODES as readonly string[]).includes(c))
  if (named) return named
  const text = `${error.message ?? ''} ${typeof error.detail === 'string' ? error.detail : ''}`
  if (/model_not_in_accessible_catalog/i.test(text)) return 'model_not_in_accessible_catalog'
  return /model is not supported when using codex|model_not_found/i.test(text) ? 'model_not_found' : null
}

/**
 * What a 429 from the provider means for the account that sent the request.
 * `model` is the request's, so a claim on the model's own cap charges that cap.
 */
export function classify429(service: string, headers: HeaderLike, body: string, model: string | null = null): Limit {
  if (service === 'claude') return classifyClaude(headers, body, model)
  if (service === 'codex') return classifyCodex(headers, body, model)
  if (service === 'meta') return classifyMeta(headers)
  return { window: 'transient' }
}

/**
 * Meta's 429 is a per-team rate limit (requests or tokens per minute) with a
 * `Retry-After`: transient, lifting when the header says. No window to
 * charge, so the gateway never replays it onto another key (two keys of one
 * team share the bucket); the host's own cooldown moves the next turn.
 */
function classifyMeta(headers: HeaderLike): Limit {
  const raw = headers.get('retry-after')
  const secs = raw === null ? NaN : Number(raw)
  const resetsAt = Number.isFinite(secs) ? Date.now() + Math.max(0, secs) * 1000 : raw ? Date.parse(raw) : NaN
  return { window: 'transient', ...(Number.isFinite(resetsAt) ? { resetsAt } : {}) }
}
