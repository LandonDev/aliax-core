import { environmentId } from '../config'
import type { UsageWindow } from '../shared/types'
import * as vault from '../vault'
import { NoSecretError, type StoredProfile } from '../vault'
import type { Adapter, Captured, UsageResult } from './types'

/**
 * Google's Antigravity CLI (`agy`), which temp-code starts per thread. The
 * account is runtime owned: agy keeps its Google sign-in in its own profile
 * folder on the host that signed in, and nothing here reads, holds, copies,
 * syncs, logs or sends it (vault.holdsNoSecret). A row names and places the
 * account and nothing more: its label (`nickname`), the email when agy
 * reports one, the host it is signed in on (`host`, temp-code's `env_…` id),
 * a colour, the tier and the last quota read. One row per account per host,
 * named `<slot>@<host>`, where the slot is the id the host app gave the
 * account's profile folder. A router picks only rows whose host is the
 * thread's own.
 *
 * There is no capture, no activate, no export and no import: each refuses
 * with a NoSecretError, as do vault.saveSecret and sync.ts's transfers.
 * Another host learns a row's metadata only (sync.ts antigravityNotices).
 */
export const ANTIGRAVITY_SERVICE = 'antigravity'

export const antigravityRowName = (slot: string, host: string): string => `${slot}@${host}`

export interface AntigravityAccount {
  /** The id of the account's profile folder on its host; the row's `accountId`. */
  slot: string
  /** What he calls the account; the row must read alone without an email. */
  label: string
  email?: string
  tier?: string
  color?: string
}

/** Save or update this host's row for one account. Throws when this host has no environment id to name it by. */
export function saveAntigravityAccount(input: AntigravityAccount): StoredProfile {
  const host = environmentId()
  if (!host) throw new Error('this host has no environment id to name its Antigravity accounts by')
  const name = antigravityRowName(input.slot, host)
  const existing = vault.profiles('antigravity').find((p) => p.name === name)
  const row: StoredProfile = {
    name,
    accountId: input.slot,
    nickname: input.label,
    email: input.email ?? existing?.email,
    tier: input.tier ?? existing?.tier,
    color: input.color ?? existing?.color,
    host,
    quota: existing?.quota,
    createdAt: existing?.createdAt ?? Date.now()
  }
  vault.upsertProfile('antigravity', row)
  return row
}

/** The rows signed in on `host`; every host's when none is named. */
export function antigravityAccounts(host?: string): StoredProfile[] {
  const rows = vault.profiles('antigravity')
  return host === undefined ? rows : rows.filter((p) => p.host === host)
}

/** Keep the quota this host just read for one of its own accounts. False when the row is not this host's. */
export function recordAntigravityQuota(name: string, windows: UsageWindow[], at = Date.now()): boolean {
  const p = vault.profiles('antigravity').find((x) => x.name === name)
  if (!p || !p.host || p.host !== environmentId()) return false
  vault.upsertProfile('antigravity', { ...p, quota: { at, windows } })
  return true
}

export const antigravity: Adapter = {
  id: 'antigravity',
  name: 'Antigravity',
  supportsLogin: false,
  targets: [],
  // The host app signs agy in and lists its accounts; no account page here lists it.
  internal: true,

  detect: () => true,

  async liveAccountId() {
    return null
  },

  async capture(): Promise<Captured> {
    throw new NoSecretError('antigravity', 'capturing the sign-in')
  },

  async activate(): Promise<string[]> {
    throw new NoSecretError('antigravity', 'writing a sign-in')
  },

  async identify(): Promise<null> {
    throw new NoSecretError('antigravity', 'reading a stored sign-in')
  },

  async usage(): Promise<UsageResult> {
    return { windows: [], settled: true, note: 'read by agy on its host' }
  },

  fingerprintOf: () => null,

  async liveFingerprint() {
    return null
  }
}
