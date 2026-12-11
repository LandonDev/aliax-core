import type { IncomingMessage, ServerResponse } from 'node:http'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { accountIdForToken, liveKeychain } from '../adapters/claude'
import { fetch, role } from '../config'
import { EXPIRY_MARGIN_MS, refreshClaude, refreshCodex } from '../refresh'
import { pinProfile, pinnedProfile } from '../settings'
import { hooks } from '../config'
import { cachedReport, observeLimit } from '../accounts'
import { blockedWindow, serviceIdOf, tiersFor } from './failover'
import { META_ORIGIN, metaKeyOf } from '../adapters/meta'
import { classify429, codexEntitlementCode, type Limit } from './limits'
import type { ServiceId, UsageReport } from '../shared/types'
import { ownsProfile } from '../sync'
import * as vault from '../vault'

/**
 * The forwarding half of the gateway: swap the Authorization header on every
 * CLI request for the account the vault currently pins. Running sessions
 * therefore follow a switch without being killed — the credential is resolved
 * per request rather than read once at startup. The host owns the listening
 * socket; this module only handles one request at a time.
 *
 * Routing: the path's first segment names the service, so one port serves both.
 *   http://127.0.0.1:PORT/claude/...  -> api.anthropic.com
 *   http://127.0.0.1:PORT/codex/...   -> chatgpt.com/backend-api/codex
 */

/**
 * Codex points several subsystems at one configured base but expects them on
 * different upstream roots: model turns answer under `/backend-api/codex`,
 * while the plugin and skill catalogue answers under `/backend-api` (both
 * confirmed against the live API). Resolve per path rather than per service.
 *
 * A scope whose service is `meta` sends either lane to the Meta Model API:
 * Claude Code appends `/v1/messages` and Codex `/v1/responses` to the same
 * origin, so no path is rewritten.
 */
export function upstreamFor(service: string, path: string, serviceId: ServiceId | null = null): string | null {
  if (serviceId === 'meta') return service === 'claude' || service === 'codex' ? META_ORIGIN : null
  if (service === 'claude') return 'https://api.anthropic.com'
  if (service !== 'codex') return null
  return path.startsWith('/v1/')
    ? 'https://chatgpt.com/backend-api/codex'
    : 'https://chatgpt.com/backend-api'
}

/**
 * Headers we must not pass upstream: those describing the hop we are
 * terminating, plus the ones the fetch spec reserves for the browser. Chromium
 * rejects the whole request with ERR_INVALID_ARGUMENT if a reserved header is
 * set by hand, and CLIs do send some of them (`sec-fetch-mode`).
 */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
  'accept-charset',
  'accept-encoding',
  'access-control-request-headers',
  'access-control-request-method',
  'cookie',
  'cookie2',
  'date',
  'dnt',
  'expect',
  'origin',
  'referer',
  'via'
])

export const isForbiddenHeader = (name: string): boolean =>
  HOP_BY_HOP.has(name) || name.startsWith('sec-') || name.startsWith('proxy-')

export interface Credential {
  authorization: string
  extraHeaders?: Record<string, string>
  /** When the access token lapses (epoch ms), when the source says; a host that caches the credential keeps it no longer. */
  expiresAt?: number
}

/** Renew the pinned Claude profile in place when its access token is expiring. */
async function refreshClaudeIfNeeded(name: string, blob: string): Promise<void> {
  let keychain: string | null
  try {
    keychain = JSON.parse(blob).keychain ?? null
  } catch {
    return
  }
  if (expiryOf(keychain) - Date.now() > EXPIRY_MARGIN_MS) return
  await refreshClaude(name, blob)
}

/** Same for Codex, whose access token lasts ten days but still expires. */
async function refreshCodexIfNeeded(name: string, raw: string): Promise<void> {
  let token: unknown
  try {
    token = (JSON.parse(raw) as { tokens?: { access_token?: unknown } }).tokens?.access_token
  } catch {
    return
  }
  if (typeof token !== 'string') return
  let exp = 0
  try {
    exp = (JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as { exp?: number }).exp ?? 0
  } catch {
    return
  }
  if (exp * 1000 - Date.now() > EXPIRY_MARGIN_MS) return
  // Under the shared lock, with the vault's own refresh token; a copy owned elsewhere asks its owner.
  await refreshCodex(name, raw)
}

const bearer = (keychain: string): Credential | null => {
  try {
    const tokens = JSON.parse(keychain)?.claudeAiOauth
    if (typeof tokens?.accessToken !== 'string') return null
    return { authorization: `Bearer ${tokens.accessToken}`, ...(typeof tokens.expiresAt === 'number' ? { expiresAt: tokens.expiresAt } : {}) }
  } catch {
    return null
  }
}

const expiryOf = (keychain: string | null): number => {
  if (!keychain) return 0
  try {
    return JSON.parse(keychain)?.claudeAiOauth?.expiresAt ?? 0
  } catch {
    return 0
  }
}

/**
 * Claude's credential for one account: the request's scoped account, else the
 * pinned one.
 *
 * The Keychain copy wins whenever it belongs to the same account, because the
 * CLI refreshes it hourly and our stored snapshot goes stale within the hour.
 * Serving the snapshot then means sending a dead token and, worse, trying to
 * renew it with a refresh token the CLI has already rotated past — which is how
 * a grant gets revoked (invariant 12). Only a pinned account that is NOT the
 * live one is ours to refresh, and only when we are the gateway owner.
 */
async function claudeCredential(account: string | null): Promise<Credential | null> {
  const name = account ?? pinnedProfile('claude-code')
  const live = await liveKeychain()
  if (!name) return live ? bearer(live) : null

  const profile = vault.profiles('claude-code').find((p) => p.name === name)
  let blob = vault.readSecret('claude-code', name)

  if (live && profile) {
    const liveTokens = (() => {
      try {
        return JSON.parse(live)?.claudeAiOauth
      } catch {
        return null
      }
    })()
    const liveId =
      typeof liveTokens?.accessToken === 'string'
        ? await accountIdForToken(liveTokens.accessToken)
        : null
    if (liveId && liveId === profile.accountId) {
      // Same account: adopt the CLI's newer copy so the vault stops drifting.
      let parsed: Record<string, unknown> = {}
      try {
        parsed = blob ? JSON.parse(blob) : {}
      } catch {
        parsed = {}
      }
      // Only a grant this environment owns follows the CLI's copy; a copy owned elsewhere comes from its owner.
      if (role() === 'owner' && ownsProfile(profile) && expiryOf(live) > expiryOf((parsed.keychain as string) ?? null)) {
        vault.saveSecret('claude-code', name, JSON.stringify({ ...parsed, keychain: live }))
      }
      return bearer(live)
    }
  }

  // A different account than the CLI holds: our copy is the only one, so it is
  // ours to keep fresh.
  if (blob) {
    if (role() === 'owner') await refreshClaudeIfNeeded(name, blob).catch(() => {})
    blob = vault.readSecret('claude-code', name) ?? blob
    try {
      const keychain = JSON.parse(blob).keychain
      if (keychain && expiryOf(keychain) > Date.now()) return bearer(keychain)
    } catch {
      // fall through to the explicit failure below
    }
  }
  // Never send a token we know is dead: a clear 503 beats a confusing OAuth error.
  return null
}

/** Codex: the account's (else the pinned profile's) auth.json, falling back to the live file. */
async function codexCredential(account: string | null): Promise<Credential | null> {
  const name = account ?? pinnedProfile('codex')
  let raw = name ? vault.readSecret('codex', name) : null
  if (name && raw) {
    if (role() === 'owner') await refreshCodexIfNeeded(name, raw).catch(() => {})
    raw = vault.readSecret('codex', name) ?? raw
  }
  if (!raw) {
    try {
      raw = readFileSync(join(homedir(), '.codex', 'auth.json'), 'utf8')
    } catch {
      return null
    }
  }
  try {
    const tokens = JSON.parse(raw).tokens ?? {}
    if (typeof tokens.access_token !== 'string') return null
    const extraHeaders: Record<string, string> = {}
    if (typeof tokens.account_id === 'string') extraHeaders['chatgpt-account-id'] = tokens.account_id
    const exp = jwtExpiry(tokens.access_token)
    return { authorization: `Bearer ${tokens.access_token}`, extraHeaders, ...(exp ? { expiresAt: exp } : {}) }
  } catch {
    return null
  }
}

/** A JWT's `exp` in epoch ms, or 0 when the token is not one. */
function jwtExpiry(token: string): number {
  try {
    const exp = (JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as { exp?: unknown }).exp
    return typeof exp === 'number' ? exp * 1000 : 0
  } catch {
    return 0
  }
}

/** A Meta key, as a bearer: no extra headers, no expiry. Null without a saved key. */
async function metaCredential(account: string | null): Promise<Credential | null> {
  const name = account ?? pinnedProfile('meta')
  if (!name) return null
  let blob: string | null
  try {
    blob = vault.readSecret('meta', name)
  } catch {
    return null
  }
  const key = blob ? metaKeyOf(blob) : null
  return key ? { authorization: `Bearer ${key}` } : null
}

/**
 * The credential to send for `service`, under `account` when a request names
 * one. `serviceId` is the vault's service the scope named (`s=meta`); absent,
 * the lane's own.
 */
export const credentialFor = (service: string, account: string | null = null, serviceId: ServiceId | null = null): Promise<Credential | null> =>
  serviceId === 'meta' ? metaCredential(account) : service === 'claude' ? claudeCredential(account) : codexCredential(account)

/**
 * Everything the forward reads or writes of this machine's accounts. A
 * gateway that runs in a process of its own (temp-code's) passes one so that
 * process never opens the vault, the Keychain, the settings file or the usage
 * cache and never refreshes a token: its host answers from its own copy.
 * Absent, the forward uses this module's own reads (`localAccounts`), as an
 * in-process gateway always has.
 */
export interface AccountSource {
  /** The credential for `service` under `account`, or under the pinned account for null; null when none is usable. `serviceId` is the scope's service when it named one. */
  credentialFor(service: string, account: string | null, serviceId?: ServiceId | null): Promise<Credential | null>
  /** Whether `name` is a saved account of the service. */
  hasProfile(serviceId: ServiceId, name: string): boolean | Promise<boolean>
  /** The account unscoped traffic spends from. */
  pinned(serviceId: ServiceId): string | null | Promise<string | null>
  /** The usage report on file for one account, however old. */
  report(serviceId: ServiceId, name: string): UsageReport | undefined | Promise<UsageReport | undefined>
  /** A 429 charged one of the account's windows. */
  observeLimit(serviceId: ServiceId, name: string, limit: Limit): void
  /** Unscoped failover moved the pin to `name`. */
  pin(serviceId: ServiceId, name: string): void | Promise<void>
}

/** The forward's own reads: this machine's vault, Keychain, settings and usage cache. */
export const localAccounts: AccountSource = {
  credentialFor,
  hasProfile: (serviceId, name) => vault.profiles(serviceId).some((p) => p.name === name),
  pinned: pinnedProfile,
  report: cachedReport,
  observeLimit: (serviceId, name, limit) => void observeLimit(serviceId, name, limit),
  pin: (serviceId, name) => {
    pinProfile(serviceId, name)
    hooks().onAccountsChanged?.()
  }
}

export function fail(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent) {
    res.end()
    return
  }
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: { type: 'aliax_proxy', message } }))
}

/** Collect the body up front: we must be able to replay it on a retry. */
export function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/**
 * A scope segment names the thread a request belongs to and the account it
 * should spend from, so one gateway can serve many threads on many accounts:
 *   /claude/~t=<thread>;a=<account>[;pin=1][;m=<model>][;s=<service>]/v1/messages
 * `pin=1` says the account is an explicit pin (thread, project or workspace)
 * rather than an automatic pick; a pinned thread returns to its pin once that
 * account has room again, an automatic one stays where failover left it.
 * `s=` names the vault service the account belongs to when it is not the
 * lane's own (`s=meta`: a Meta key behind the claude or codex wire shape).
 */
export interface RouteScope {
  thread: string
  account: string
  pin: boolean
  /** The model the thread runs (`m=`), so no body need be parsed for it; a side call's body may still name another. */
  model?: string
  /** The vault service the account belongs to (`s=`), when it is not the lane's own. */
  service?: ServiceId
}

const SERVICE_IDS: ServiceId[] = ['claude-code', 'codex', 'cursor', 'meta']

/** Parse one `~t=…;a=…` path segment; null when it is not a scope. */
export function parseScope(segment: string): RouteScope | null {
  if (!segment.startsWith('~')) return null
  const fields: Record<string, string> = {}
  for (const part of segment.slice(1).split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    try {
      fields[part.slice(0, eq)] = decodeURIComponent(part.slice(eq + 1))
    } catch {
      return null
    }
  }
  if (!fields.t || !fields.a) return null
  const service = SERVICE_IDS.find((id) => id === fields.s)
  return {
    thread: fields.t,
    account: fields.a,
    pin: fields.pin === '1',
    ...(fields.m ? { model: fields.m } : {}),
    ...(service ? { service } : {})
  }
}

/** The path segment of a scope: what `parseScope` reads back, each field encoded. */
export function scopeSegment(scope: RouteScope): string {
  const parts = [`t=${encodeURIComponent(scope.thread)}`, `a=${encodeURIComponent(scope.account)}`]
  if (scope.pin) parts.push('pin=1')
  if (scope.model) parts.push(`m=${encodeURIComponent(scope.model)}`)
  if (scope.service) parts.push(`s=${scope.service}`)
  return `~${parts.join(';')}`
}

/** Split `/codex/~t=T;a=A/v1/responses` into its service, scope and upstream path. */
export function splitPath(url: string): { service: string; rest: string; scope: RouteScope | null } {
  const slash = url.indexOf('/', 1)
  const service = url.slice(1, slash === -1 ? undefined : slash)
  let rest = slash === -1 ? '' : url.slice(slash)
  let scope: RouteScope | null = null
  if (rest.startsWith('/~')) {
    const end = rest.indexOf('/', 1)
    scope = parseScope(rest.slice(1, end === -1 ? undefined : end))
    if (scope) rest = end === -1 ? '' : rest.slice(end)
  }
  // When the base (us) carries no /backend-api marker, Codex addresses two
  // families under <base>/api/codex/: the connector runtime (/api/codex/ps/*,
  // live at /backend-api/ps/*) and the account endpoints Codex 0.156+ reads
  // before every turn (/api/codex/accounts/check, /api/codex/settings/user, …,
  // live at /backend-api/wham/*). Both confirmed against chatgpt.com; the
  // /api/codex root itself answers 403 there.
  if (service === 'codex' && rest.startsWith('/api/codex/')) {
    const tail = rest.slice('/api/codex'.length)
    rest = tail.startsWith('/ps/') ? tail : `/wham${tail}`
  }
  return { service, rest, scope }
}

/**
 * Where each scoped thread routes when failover moved it off the account its
 * URL names. Owner memory only: an owner restart forgets the overrides, and the
 * pre-emptive pick on the thread's next request derives them again from the
 * usage cache.
 */
const routes = new Map<string, string>()

/** The account a thread currently routes to, when failover moved it. */
export const routeOf = (thread: string): string | undefined => routes.get(thread)

/** Test seam: forget every per-thread override. */
export const clearRoutes = (): void => routes.clear()

export interface LimitInfo {
  service: string
  serviceId: ServiceId
  /** The request body's `model`, when it had one. */
  model: string | null
  limit: Limit
  /** Accounts this request has already exhausted, the one it spent from included. */
  tried: string[]
  /** The account that hit the limit (the thread's current one, or the pin). */
  account: string
  /** Set for a scoped request: the pick is for this thread alone. */
  thread?: string
  /**
   * The refusal is a Codex 400 that denies the account the model
   * (`codexEntitlementCode`), not a limit: nothing was charged and `limit` is
   * `transient`. The host answers with an account it knows serves the model,
   * or null to pass the 400 through.
   */
  entitlement?: string
}

export interface RoutedInfo {
  service: string
  serviceId: ServiceId
  thread: string
  /** The account the thread routes to from now on. */
  account: string
}

export interface ForwardHooks {
  /** Every upstream answer, before its body streams back. A 429 carries its body text, as does a Codex 400. */
  onResponse?: (info: {
    service: string
    path: string
    status: number
    headers: Headers
    body?: string
    /** The account the answer came from. */
    account: string | null
    /** The request body's `model`, when it had one. */
    model: string | null
  }) => void
  onError?: (message: string) => void
  /**
   * An account hit a real limit: name another account with room and the
   * request replays under it, or return null to pass the 429 through. For an
   * unscoped request the gateway pins the name it gets back; for a scoped one
   * only that thread moves.
   */
  pickNext?: (info: LimitInfo) => Promise<string | null>
  /** The first answer that got through after an unscoped switch; the host activates `to` now. */
  onFailedOver?: (info: { service: string; serviceId: ServiceId; from: string; to: string }) => void
  /** A scoped thread routes to a different account from now on (override set or dropped). */
  onRouted?: (info: RoutedInfo) => void
  /** Where credentials, the pin and the usage reports come from; this machine's own when absent (see AccountSource). */
  accounts?: AccountSource
}

/** Replays per request: past this the 429 goes to the client as it came. */
export const MAX_REPLAYS = 3

/** How much of a body `scanModel` reads: the CLIs put `model` first, so the prefix is enough. */
export const MODEL_SCAN_BYTES = 1024
const MODEL_RE = /"model"\s*:\s*"([^"]{1,128})"/

/**
 * The request body's `model`, read off its first bytes without parsing the
 * body (a 1M-context turn is megabytes; the field sits in the first line).
 * Null when the prefix does not name one.
 */
export function scanModel(body: Buffer | undefined): string | null {
  if (!body || body.length === 0) return null
  const m = MODEL_RE.exec(body.subarray(0, MODEL_SCAN_BYTES).toString('latin1'))
  return m ? m[1] : null
}

export interface ForwardInput {
  /** The body the caller already collected (replayed as these bytes); read from the request when absent. */
  body?: Buffer
  /** The model to attribute the request to; `scanModel(body) ?? scope.model` when absent. Null means unknown. */
  model?: string | null
}

export interface ForwardOutcome {
  service: string
  status: number | null
}

/**
 * Forward one request and stream the answer back: under the thread's account
 * when the path carries a scope, else under the pinned one. Returns the
 * upstream status, or null when nothing reached upstream.
 */
export async function forward(
  req: IncomingMessage,
  res: ServerResponse,
  on: ForwardHooks = {},
  input: ForwardInput = {}
): Promise<ForwardOutcome> {
  const { service, rest, scope } = splitPath(req.url ?? '/')
  // The scope's service picks the upstream, the credential and the limit
  // reading; the lane stays the wire shape the CLI speaks.
  const serviceId = scope?.service ?? serviceIdOf(service)
  const upstream = upstreamFor(service, rest, scope?.service ?? null)
  if (!upstream) {
    fail(res, 404, `unknown service "${service}"`)
    return { service, status: null }
  }

  const body = input.body ?? (['GET', 'HEAD'].includes(req.method ?? 'GET') ? undefined : await readBody(req))
  const source = on.accounts ?? localAccounts
  const model = input.model !== undefined ? input.model : (scanModel(body) ?? scope?.model ?? null)
  const tried: string[] = []
  let switchedFrom: string | null = null
  let upstreamRes: Response
  let rejected: string | undefined

  // A scoped request spends from the thread's account: the one its URL names,
  // unless failover moved the thread. Both are checked against the cache
  // before anything goes out, so a thread never sends a request it is known
  // to lose.
  let target: string | null = null
  if (scope && serviceId) {
    const now = Date.now()
    const tiers = tiersFor(serviceId, model)
    target = routes.get(scope.thread) ?? scope.account
    const route = (account: string): void => {
      if (account === scope.account) routes.delete(scope.thread)
      else routes.set(scope.thread, account)
      target = account
      on.onRouted?.({ service, serviceId, thread: scope.thread, account })
    }
    // A pinned thread goes back to its pin as soon as the pin has room again.
    if (scope.pin && target !== scope.account && !blockedWindow(serviceId, await source.report(serviceId, scope.account), tiers, now)) {
      route(scope.account)
    }
    const blocked = on.pickNext ? blockedWindow(serviceId, await source.report(serviceId, target), tiers, now) : null
    if (blocked) {
      const next = await on
        .pickNext!({ service, serviceId, model, limit: blocked, tried: [target], account: target, thread: scope.thread })
        .catch(() => null)
      if (next && next !== target) route(next)
    }
  }

  // The replay loop: a real limit moves the request to another account (when
  // the host names one) and sends the same bytes again. Bounded, and never for
  // a transient 429, which the CLI retries itself.
  for (;;) {
    if (target && serviceId && !(await source.hasProfile(serviceId, target))) {
      fail(res, 503, `Aliax has no saved account "${target}" for ${service}. Add it in Aliax or pick another account.`)
      return { service, status: null }
    }
    const account = target ?? (serviceId ? await source.pinned(serviceId) : null)
    const credential = await source.credentialFor(service, target, scope?.service ?? null)
    if (!credential) {
      fail(
        res,
        503,
        `Aliax has no usable sign-in for ${service}. Open Aliax and switch to an account, or sign in again.`
      )
      return { service, status: null }
    }

    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(req.headers)) {
      if (isForbiddenHeader(k.toLowerCase()) || v === undefined) continue
      headers[k] = Array.isArray(v) ? v.join(', ') : v
    }
    headers['authorization'] = credential.authorization
    // The CLI may send its own account scoping; ours must win.
    delete headers['x-api-key']
    // A Meta key names its own account; the CLI's ChatGPT account means nothing there.
    if (scope?.service === 'meta') delete headers['chatgpt-account-id']
    for (const [k, v] of Object.entries(credential.extraHeaders ?? {})) headers[k] = v

    try {
      upstreamRes = await fetch(`${upstream}${rest}`, {
        method: req.method,
        headers,
        // A plain byte body, never a stream: `duplex` is rejected here, and the
        // buffered form is what lets a retry replay the same request.
        body: body && body.length > 0 ? new Uint8Array(body) : undefined
      })
    } catch (e) {
      const message = (e as Error).message
      on.onError?.(message)
      fail(res, 502, `Aliax could not reach ${service}: ${message}`)
      return { service, status: null }
    }

    // A limit answer is small and worth keeping whole: the hook logs it for the
    // failover fixtures, and the client still gets every byte.
    // A Codex 400 is as small, and may be the account refused the model (its plan, or a rollout not there yet).
    const refusal = upstreamRes.status === 429 || (upstreamRes.status === 400 && service === 'codex' && scope?.service !== 'meta')
    rejected = refusal ? await upstreamRes.text().catch(() => '') : undefined
    on.onResponse?.({ service, path: rest, status: upstreamRes.status, headers: upstreamRes.headers, body: rejected, account, model })

    if (rejected === undefined || !serviceId || !on.pickNext || !account) break
    if (upstreamRes.status === 400) {
      // Entitlement is not quota: no window is charged and no cooldown starts. The host hears of it and may name an
      // account it knows serves the model; only an unpinned thread moves there. A pin is his choice of account, and
      // unscoped traffic follows the global pin, which this never moves.
      const entitlement = codexEntitlementCode(400, rejected)
      if (!entitlement || !scope) break
      tried.push(account)
      const next = await on
        .pickNext({ service, serviceId, model, limit: { window: 'transient', claim: entitlement }, entitlement, tried: [...tried], account, thread: scope.thread })
        .catch(() => null)
      if (scope.pin || !next || tried.includes(next) || tried.length > MAX_REPLAYS) break
      if (next === scope.account) routes.delete(scope.thread)
      else routes.set(scope.thread, next)
      target = next
      on.onRouted?.({ service, serviceId, thread: scope.thread, account: next })
      continue
    }
    const limit = classify429(scope?.service === 'meta' ? 'meta' : service, upstreamRes.headers, rejected, model)
    if (limit.window === 'transient') break
    source.observeLimit(serviceId, account, limit)
    if (tried.length >= MAX_REPLAYS) break
    tried.push(account)
    const next = await on
      .pickNext({ service, serviceId, model, limit, tried: [...tried], account, thread: scope?.thread })
      .catch(() => null)
    if (!next || next === account || tried.includes(next)) break
    if (scope) {
      // Only this thread moves; the pin is the terminal CLIs' business.
      if (next === scope.account) routes.delete(scope.thread)
      else routes.set(scope.thread, next)
      target = next
      on.onRouted?.({ service, serviceId, thread: scope.thread, account: next })
      continue
    }
    // Sticky by design: the pin moves only here or on a user's click, never on success.
    await source.pin(serviceId, next)
    switchedFrom ??= account
  }
  if (switchedFrom && serviceId && upstreamRes.status < 400) {
    on.onFailedOver?.({ service, serviceId, from: switchedFrom, to: (await source.pinned(serviceId)) ?? '' })
  }

  const outHeaders: Record<string, string> = {}
  upstreamRes.headers.forEach((value, key) => {
    const name = key.toLowerCase()
    // The host's fetch hands us decoded bytes, so passing the upstream's encoding or
    // length through would make the client try to decompress plaintext.
    if (name === 'content-encoding' || name === 'content-length') return
    if (isForbiddenHeader(name)) return
    outHeaders[key] = value
  })
  res.writeHead(upstreamRes.status, outHeaders)

  if (rejected !== undefined) {
    res.end(rejected)
    return { service, status: upstreamRes.status }
  }
  if (!upstreamRes.body) {
    res.end()
    return { service, status: upstreamRes.status }
  }
  const reader = upstreamRes.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      // Respect backpressure so a slow terminal cannot balloon memory.
      if (!res.write(Buffer.from(value))) {
        await new Promise((resolve) => res.once('drain', resolve))
      }
    }
  } catch (e) {
    on.onError?.((e as Error).message)
  } finally {
    res.end()
  }
  return { service, status: upstreamRes.status }
}
