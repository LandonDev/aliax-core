/**
 * Codex meters usage in buckets, each with a `limit_id`. The account's own
 * bucket is `codex`: its windows are the `5h` and `week` every model spends.
 * Any other bucket is a model's own (Spark had one; GPT-6.3 Astra may): its
 * windows go under labels of their own, `<key>:<span>`, so they never stand
 * in for the account's and only that model's threads route by them.
 *
 * The key is the bucket's display name when it has one, else its id, folded
 * to lowercase words joined by `-`. A model's own key folds the same way, so
 * "GPT-6.3-Astra", `gpt_6_3_astra` and `gpt-6.3-astra` are one key and the
 * labels a model spends follow from its id alone (`codexScopedLabels`). What
 * the id cannot say is learned from what was seen, in this process: the name
 * behind an opaque id, a bucket a model was refused on under another name,
 * and a span beyond the usual two.
 */

/** The account's own bucket. */
export const CODEX_GENERAL = 'codex'
/** The span of a model's availability fact (the usage poll's `model_usage`), which names no window length. */
export const CODEX_GATE = 'gate'
/** The spans every model's own labels are looked for under, seen or not. */
const SPANS = ['5h', 'week', CODEX_GATE]

/** How a window of this many minutes is labelled: `week`, hours under a day, minutes under an hour, days past it. */
export function windowLabel(minutes: number | undefined): string {
  if (minutes === undefined || !(minutes > 0)) return 'usage'
  if (minutes === 10080) return 'week'
  if (minutes < 60) return `${Math.max(1, Math.round(minutes))}m`
  if (minutes < 1440) return `${Math.round(minutes / 60)}h`
  return `${Math.round(minutes / 1440)}d`
}

export const codexBucketKey = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')

export const codexBucketLabel = (key: string, span: string): string => `${key}:${span}`

/** A model bucket's label taken apart; null for the account's own (`5h`, `week`) and for any other service's. */
export function codexBucketOfLabel(label: string): { key: string; span: string } | null {
  const at = label.lastIndexOf(':')
  return at > 0 && at < label.length - 1 ? { key: label.slice(0, at), span: label.slice(at + 1) } : null
}

/** Limit id → the key its bucket goes by, from a sighting that named both. */
const keyOfId = new Map<string, string>()
/** Model key → the buckets it spends beside the one of its own name. */
const bucketsOf = new Map<string, Set<string>>()
/** Bucket key → spans seen on it. */
const spansOf = new Map<string, Set<string>>()

const add = (map: Map<string, Set<string>>, key: string, value: string): void => {
  const set = map.get(key)
  if (set) set.add(value)
  else map.set(key, new Set([value]))
}

export interface CodexBucketSeen {
  /** `limit_id` (a snapshot's `limitId`, the `x-codex-active-limit` header, the poll's `metered_feature`). */
  id?: string | null
  /** `limit_name`, the bucket's display name. */
  name?: string | null
  /** A model the bucket meters: a snapshot's `normalModelSlug`, or the model a request was refused on. */
  model?: string | null
  /** A window label seen on it (`windowLabel`). */
  span?: string
}

const isGeneral = (s: string | null | undefined): boolean => !s || s.toLowerCase() === CODEX_GENERAL

/**
 * The key of a bucket other than the account's, remembering what the sighting
 * says of it; null for the account's own (id `codex` or none, and no name of
 * its own).
 */
export function noteCodexBucket({ id, name, model, span }: CodexBucketSeen): string | null {
  if (id && id.toLowerCase() === CODEX_GENERAL) return null
  if (isGeneral(id) && isGeneral(name)) return null
  const named = !isGeneral(name)
  const key = named ? codexBucketKey(name!) : (keyOfId.get(id!.toLowerCase()) ?? codexBucketKey(id!))
  if (!key) return null
  if (named && id) keyOfId.set(id.toLowerCase(), key)
  const modelKey = model ? codexBucketKey(model) : ''
  if (modelKey && modelKey !== key) add(bucketsOf, modelKey, key)
  if (span) add(spansOf, key, span)
  return key
}

/** Every label a Codex model's own buckets may go by: nothing for the account's windows. */
export function codexScopedLabels(model: string | null | undefined): string[] {
  if (!model) return []
  const own = codexBucketKey(model)
  if (!own) return []
  const labels: string[] = []
  for (const key of [own, ...(bucketsOf.get(own) ?? [])]) {
    for (const span of new Set([...SPANS, ...(spansOf.get(key) ?? [])])) labels.push(codexBucketLabel(key, span))
  }
  return labels
}

/** Test seam: forget everything learned. */
export function forgetCodexBuckets(): void {
  keyOfId.clear()
  bucketsOf.clear()
  spansOf.clear()
}
