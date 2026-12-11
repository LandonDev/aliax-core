/**
 * What a limit means when it reaches the app as text rather than a 429 the
 * gateway saw: the Claude CLI's synthetic assistant messages and Codex's
 * turn errors. Null when the text is not about a usage limit at all.
 *
 * Templates come from the CLI binaries:
 *  Claude  "You've hit your session limit · resets 6:20am (America/Chicago)"
 *          the /usage summary, when the CLI answers a send with it:
 *          "Current session: 100% used · resets Sep 26 at 7:20pm (…)"
 *          "Current week (all models): 37% used · resets Oct 2 at 12am (…)"
 *          "Current week (Fable): 67% used · resets …"
 *          "You've hit your weekly limit · resets …"
 *          "You've reached your Fable limit. Switch to another model…"
 *          "You're out of usage credits." / "monthly spend limit" /
 *          "team's shared budget" / "extra usage"
 *          API pass-through: 429 {"type":"error","error":{"type":"rate_limit_error",…}}
 *  Codex   "You've hit your usage limit. Upgrade to Pro (…)"
 *          "You've hit your usage limit for the week"
 *          "You've hit your usage limit for GPT-6.3-Astra. Switch to another
 *          model now, or try again at 4:10 PM." (a model's own bucket)
 *          "Usage limit reached. You've reached your usage limit. …"
 *          "You're out of credits. Add credits to continue using Codex."
 *          "Quota exceeded. Check your plan and billing details."
 *          rate_limit_exceeded: "… try again in 12s"
 *  agy     (Antigravity; from its binary's strings, until a live read)
 *          "You have reached your rolling 5-hour usage limit."
 *          "5-hour usage limit reached. Select another model…"
 *          a weekly bucket beside it, per model group (`agy usage --json`
 *          groups[].buckets[].window '5h' | 'weekly'), so a text that names
 *          the group ("… limit reached for Gemini Pro") names the group
 *          QUOTA_EXHAUSTED, capacity 503s (MODEL_CAPACITY_EXHAUSTED, "no
 *          capacity available") pass
 */
import type { LimitWindow } from '../gateway/limits'
import { codexBucketKey } from './codexBuckets'

export type TextProvider = 'claude' | 'codex' | 'muse' | 'antigravity'

export interface TextLimit {
  window: LimitWindow
}

type Rule = [RegExp, (m: RegExpMatchArray) => LimitWindow]

const TRANSIENT: RegExp[] = [/try again in/i, /rate_limit_exceeded/i, /overloaded/i, /too many requests/i]

const CLAUDE: Rule[] = [
  [/session limit/i, () => '5h'],
  [/weekly limit/i, () => 'weekly'],
  [/reached your (\w+) limit/i, (m) => ({ model: cap(m[1]) })],
  [/usage credits|spend limit|out of credits|shared budget|extra usage/i, () => 'credits']
]

const CODEX: Rule[] = [
  [/usage limit for (?:the )?(week|month)/i, () => 'weekly'],
  [/usage limit for (?:the )?(?:5|five)[- ]?h/i, () => '5h'],
  // A model's own bucket: Codex names it only when the limit is not the account's ("… for GPT-6.3-Astra. Switch to
  // another model now"). The key the bucket's labels go by; the text does not say which of its windows.
  [/usage limit for (.+?)(?:\.(?=\s|$)|[,;!]|$)/im, (m) => ({ model: codexBucketKey(m[1]) })],
  [/usage limit|usage_limit_reached/i, () => '5h'],
  [/out of credits|quota exceeded|quota_exceeded|usage_not_included|insufficient_quota/i, () => 'credits']
]

/** The muse driver's own row words for a `turn/completed` quota error, and the CLI's. */
const MUSE: Rule[] = [
  [/quota: tierLimit/i, () => '5h'],
  [/weekly limit/i, () => 'weekly'],
  [/usage limit|usage_limited|tier limit/i, () => '5h']
]

/** agy's limits: a model group's own bucket when the text names the group, else its 5-hour or weekly window. */
const ANTIGRAVITY: Rule[] = [
  [/limit (?:reached |hit )?for (?!(?:the )?(?:week|day|month)\b)(?:the )?(?:model group )?["“]?([A-Za-z][\w .-]*?)["”]?(?: model group| models?)?(?:[.,;:!]|$)/i, (m) => ({ model: m[1].trim() })],
  [/(?:5|five)[- ]?hour (?:usage )?limit/i, () => '5h'],
  [/weekly (?:usage )?limit|usage limit for (?:the )?week/i, () => 'weekly'],
  [/quota_exhausted|quota exhausted|usage limit/i, () => '5h']
]

const ANTIGRAVITY_TRANSIENT = /capacity|\b503\b|unavailable/i

const cap = (s: string): string => s[0].toUpperCase() + s.slice(1).toLowerCase()

/**
 * The window a usage summary says is closed: the line at 100%. Several at
 * 100% name the most specific one, a model's own window before the week
 * before the session, since that is the one a pick can route around.
 * Lines under 100% are not limits; a text with no summary lines is null.
 */
function summaryLimit(text: string): LimitWindow | null {
  let found: { rank: number; window: LimitWindow } | null = null
  for (const m of text.matchAll(/current (session|week)(?: \(([^)]+)\))?: (\d+)% used/gi)) {
    if (Number(m[3]) < 100) continue
    const scope = m[2]?.trim()
    const [rank, window]: [number, LimitWindow] =
      m[1].toLowerCase() === 'session' ? [0, '5h'] : !scope || /^all models$/i.test(scope) ? [1, 'weekly'] : [2, { model: cap(scope) }]
    if (!found || rank > found.rank) found = { rank, window }
  }
  return found?.window ?? null
}

/** The message inside an API error body when the text is one; else the text. */
function unwrap(text: string): { text: string; apiError: boolean } {
  const start = text.indexOf('{')
  if (start < 0) return { text, apiError: false }
  try {
    const parsed = JSON.parse(text.slice(start)) as { error?: { type?: string; code?: string; message?: string } }
    const error = parsed?.error
    if (!error || typeof error !== 'object') return { text, apiError: false }
    const parts = [error.type, error.code, error.message].filter((s): s is string => typeof s === 'string')
    return { text: `${text.slice(0, start)} ${parts.join(' ')}`, apiError: true }
  } catch {
    return { text, apiError: false }
  }
}

export function classifyLimitText(provider: TextProvider, message: string): TextLimit | null {
  const { text, apiError } = unwrap(message)
  if (provider === 'claude') {
    const summary = summaryLimit(text)
    if (summary) return { window: summary }
  }
  const rules = provider === 'claude' ? CLAUDE : provider === 'muse' ? MUSE : provider === 'antigravity' ? ANTIGRAVITY : CODEX
  for (const [re, window] of rules) {
    const m = text.match(re)
    if (m) return { window: window(m) }
  }
  if (TRANSIENT.some((re) => re.test(text))) return { window: 'transient' }
  if (provider === 'antigravity' && ANTIGRAVITY_TRANSIENT.test(text)) return { window: 'transient' }
  // A bare API rate_limit_error names no window: the per-minute limiter, which passes.
  if (apiError && /rate_limit_error/i.test(text)) return { window: 'transient' }
  return null
}
