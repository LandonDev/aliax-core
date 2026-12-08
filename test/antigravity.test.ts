import { copyFileSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as accounts from '../src/accounts'
import { adapter, adapters } from '../src/adapters'
import { antigravity, antigravityAccounts, antigravityRowName, recordAntigravityQuota, saveAntigravityAccount } from '../src/adapters/antigravity'
import { configure, config } from '../src/config'
import * as sync from '../src/sync'
import * as vault from '../src/vault'
import { tempCore } from './helpers'

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})
const core = (environmentId?: string): string => {
  const { dataDir, cleanup } = tempCore(environmentId ? { environmentId } : {})
  cleanups.push(cleanup)
  return dataDir
}
const asHost = (environmentId: string): void => configure({ ...config(), environmentId })

const secretFiles = (dataDir: string): string[] => {
  const dir = join(dataDir, 'secrets')
  return existsSync(dir) ? readdirSync(dir) : []
}

const WINDOWS = [
  { label: 'Gemini Pro · 5h', usedPercent: 40, resetsAt: 1_900_000_000_000, periodMs: 5 * 3_600_000 },
  { label: 'Gemini Pro · weekly', usedPercent: 12 }
]

describe('the antigravity service holds no secret', () => {
  it('is registered, internal (no account page lists it) and has nothing live to read', async () => {
    core()
    expect(adapter('antigravity')).toBe(antigravity)
    expect(adapters.filter((a) => !a.internal).map((a) => a.id)).not.toContain('antigravity')
    expect(antigravity.supportsLogin).toBe(false)
    expect(await antigravity.liveAccountId()).toBeNull()
    expect(await antigravity.liveFingerprint!()).toBeNull()
    expect(antigravity.fingerprintOf!('{"access_token":"x"}')).toBeNull()
    expect((await accounts.listServices()).map((s) => s.id)).not.toContain('antigravity')
  })

  it('the adapter refuses capture, activate and identify by name', async () => {
    core()
    await expect(antigravity.capture(() => '/nowhere')).rejects.toThrow(vault.NoSecretError)
    await expect(antigravity.activate('{"token":"x"}', () => '/nowhere', new Set())).rejects.toThrow(/antigravity holds no secret/)
    await expect(antigravity.identify!('{"token":"x"}')).rejects.toThrow(vault.NoSecretError)
  })

  it('the vault refuses to save a secret and reads none, even one planted on disk', () => {
    const dataDir = core()
    expect(vault.holdsNoSecret('antigravity')).toBe(true)
    expect(vault.holdsNoSecret('codex')).toBe(false)
    expect(() => vault.saveSecret('antigravity', 'a@env_me', '{"refresh_token":"r"}')).toThrow(vault.NoSecretError)
    expect(() => vault.saveSecret('antigravity', 'a@env_me', 'x', 'sync')).toThrow(/saving a secret refused/)
    expect(secretFiles(dataDir)).toEqual([])
    vault.saveSecret('codex', 'planted', 'x')
    const [codexFile] = secretFiles(dataDir)
    const plantedPath = join(dataDir, 'secrets', `antigravity__${encodeURIComponent('a@env_me')}.bin`)
    copyFileSync(join(dataDir, 'secrets', codexFile), plantedPath)
    expect(vault.readSecret('antigravity', 'a@env_me')).toBeNull()
  })

  it('accounts.ts refuses capture, switch and saving a captured sign-in', async () => {
    core('env_me')
    saveAntigravityAccount({ slot: 's1', label: 'Work' })
    expect(await accounts.capture('antigravity')).toEqual({ ok: false, error: 'antigravity holds no secret here: capturing the sign-in refused' })
    const switched = await accounts.activate('antigravity', 's1@env_me')
    expect(switched.ok).toBe(false)
    expect(() => accounts.saveCaptured('antigravity', { accountId: 's1', blob: '{"t":1}' })).toThrow(vault.NoSecretError)
  })

  it('sync refuses to export, apply, claim or confirm a transfer', async () => {
    const dataDir = core('env_me')
    saveAntigravityAccount({ slot: 's1', label: 'Work' })
    const name = antigravityRowName('s1', 'env_me')
    expect(() => sync.exportAccount('antigravity', name, 'access')).toThrow(vault.NoSecretError)
    expect(() => sync.exportAccount('antigravity', name, 'handoff', 'env_box')).toThrow(vault.NoSecretError)
    await expect(sync.beginHandoff('antigravity', name, 'env_box')).rejects.toThrow(vault.NoSecretError)
    const t: sync.Transfer = {
      service: 'antigravity',
      mode: 'handoff',
      profile: { name, accountId: 's1', createdAt: 1, static: false, owner: 'env_me' },
      blob: '{"access_token":"a","refresh_token":"r"}',
      expiresAt: null
    }
    expect(sync.applyTransfer(t, 'env_box', 'admin')).toEqual({ ok: false, reason: 'no-secret' })
    expect(sync.applyTransfer({ ...t, mode: 'access', profile: { ...t.profile, owner: 'env_box' } }, 'env_box')).toEqual({ ok: false, reason: 'no-secret' })
    expect(sync.claimHandoff('antigravity', name, 'env_box')).toBe(false)
    const before = antigravityAccounts()
    sync.confirmHandoff('antigravity', name, 'env_box')
    expect(antigravityAccounts()).toEqual(before)
    expect(secretFiles(dataDir)).toEqual([])
  })
})

describe('antigravity rows', () => {
  it('a row names the account and its host and nothing else; a resave keeps colour, created and quota', () => {
    core('env_me')
    const row = saveAntigravityAccount({ slot: 's1', label: 'Work', email: 'w@x.com', tier: 'Pro' })
    expect(row).toMatchObject({ name: 's1@env_me', accountId: 's1', nickname: 'Work', email: 'w@x.com', tier: 'Pro', host: 'env_me' })
    expect(row.color).toBeTruthy()
    expect(Object.keys(JSON.parse(JSON.stringify(row))).sort()).toEqual(['accountId', 'color', 'createdAt', 'email', 'host', 'name', 'nickname', 'tier'])
    expect(recordAntigravityQuota('s1@env_me', WINDOWS, 5)).toBe(true)
    const again = saveAntigravityAccount({ slot: 's1', label: 'Work 2' })
    expect(again).toMatchObject({ nickname: 'Work 2', email: 'w@x.com', tier: 'Pro', color: row.color, createdAt: row.createdAt, quota: { at: 5, windows: WINDOWS } })
  })

  it('needs an environment id to name its host', () => {
    core()
    expect(() => saveAntigravityAccount({ slot: 's1', label: 'Work' })).toThrow(/no environment id/)
  })

  it('one row per account per host; a host records quota only for its own rows', () => {
    core('env_me')
    saveAntigravityAccount({ slot: 's1', label: 'Mine' })
    sync.applyAntigravityNotices('env_box', [{ name: 's1@env_box', accountId: 's1', host: 'env_box', nickname: 'Box', createdAt: 1 }])
    expect(antigravityAccounts().map((p) => p.name).sort()).toEqual(['s1@env_box', 's1@env_me'])
    expect(antigravityAccounts('env_me').map((p) => p.name)).toEqual(['s1@env_me'])
    expect(antigravityAccounts('env_box').map((p) => p.name)).toEqual(['s1@env_box'])
    expect(recordAntigravityQuota('s1@env_box', WINDOWS)).toBe(false)
    expect(recordAntigravityQuota('nope', WINDOWS)).toBe(false)
  })

  it('usage reports the quota the row holds and never polls', async () => {
    core('env_me')
    saveAntigravityAccount({ slot: 's1', label: 'A' })
    saveAntigravityAccount({ slot: 's2', label: 'B' })
    recordAntigravityQuota('s1@env_me', WINDOWS)
    // tempCore's fetch throws on any call: a poll here would fail the test.
    expect(await accounts.usage('antigravity', true)).toEqual([
      { profileName: 's1@env_me', windows: WINDOWS },
      { profileName: 's2@env_me', windows: [], note: 'no quota read yet' }
    ])
    expect(await accounts.usageOf('antigravity', 's1@env_me', true)).toEqual({ profileName: 's1@env_me', windows: WINDOWS })
  })
})

describe('antigravity notices: metadata only crosses', () => {
  it('exports only this host rows, with only the named fields', () => {
    core('env_me')
    saveAntigravityAccount({ slot: 's1', label: 'Work', email: 'w@x.com', tier: 'Pro', color: '#123456' })
    recordAntigravityQuota('s1@env_me', WINDOWS, 7)
    sync.applyAntigravityNotices('env_box', [{ name: 's9@env_box', accountId: 's9', host: 'env_box', createdAt: 1 }])
    const notices = sync.antigravityNotices()
    expect(notices).toHaveLength(1)
    expect(notices[0]).toEqual({
      name: 's1@env_me',
      accountId: 's1',
      host: 'env_me',
      nickname: 'Work',
      email: 'w@x.com',
      color: '#123456',
      tier: 'Pro',
      quota: { at: 7, windows: WINDOWS },
      createdAt: expect.any(Number)
    })
  })

  it('a sender field that is not named never lands, and no secret is written', () => {
    const dataDir = core('env_me')
    const n = sync.applyAntigravityNotices('env_box', [
      {
        name: 's1@env_box',
        accountId: 's1',
        host: 'env_box',
        nickname: 'Box',
        createdAt: 1,
        blob: '{"refresh_token":"r"}',
        accessToken: 'ya29.x',
        refreshToken: '1//x',
        owner: 'env_me',
        static: true,
        quota: { at: 3, windows: [{ ...WINDOWS[0], token: 'ya29.y' }], token: 'ya29.z' }
      }
    ])
    expect(n).toBe(1)
    const [row] = antigravityAccounts('env_box')
    expect(Object.keys(JSON.parse(JSON.stringify(row))).sort()).toEqual(['accountId', 'createdAt', 'host', 'name', 'nickname', 'quota', 'syncedAt'])
    expect(row.quota).toEqual({ at: 3, windows: [WINDOWS[0]] })
    const onDisk = readFileSync(join(dataDir, 'profiles.json'), 'utf8')
    expect(onDisk).not.toMatch(/ya29|1\/\/x|refresh_token|blob/)
    expect(secretFiles(dataDir)).toEqual([])
  })

  it('a host speaks only for itself: another host, this host and malformed notices are dropped', () => {
    core('env_me')
    saveAntigravityAccount({ slot: 's1', label: 'Mine' })
    const n = sync.applyAntigravityNotices('env_box', [
      { name: 's1@env_pc', accountId: 's1', host: 'env_pc', createdAt: 1 },
      { name: 's1@env_me', accountId: 's1', host: 'env_me', nickname: 'Hijack', createdAt: 1 },
      { name: 's2@env_box', host: 'env_box', createdAt: 1 },
      null,
      'x',
      { name: 's3@env_box', accountId: 's3', host: 'env_box', createdAt: 1 },
      { name: 's3@env_box', accountId: 's3', host: 'env_box', nickname: 'twice', createdAt: 1 }
    ])
    expect(n).toBe(1)
    expect(antigravityAccounts().map((p) => `${p.name}:${p.nickname ?? ''}`).sort()).toEqual(['s1@env_me:Mine', 's3@env_box:'])
    expect(sync.applyAntigravityNotices('env_me', [{ name: 's5@env_me', accountId: 's5', host: 'env_me', createdAt: 1 }])).toBe(0)
  })

  it("a sender's rows become what it sent: an account it no longer lists goes, others stay", () => {
    core('env_me')
    saveAntigravityAccount({ slot: 's1', label: 'Mine' })
    sync.applyAntigravityNotices('env_pc', [{ name: 'p@env_pc', accountId: 'p', host: 'env_pc', createdAt: 1 }])
    sync.applyAntigravityNotices('env_box', [
      { name: 'a@env_box', accountId: 'a', host: 'env_box', createdAt: 1 },
      { name: 'b@env_box', accountId: 'b', host: 'env_box', createdAt: 1 }
    ])
    sync.applyAntigravityNotices('env_box', [{ name: 'b@env_box', accountId: 'b', host: 'env_box', nickname: 'B', createdAt: 1 }])
    expect(antigravityAccounts().map((p) => p.name).sort()).toEqual(['b@env_box', 'p@env_pc', 's1@env_me'])
    expect(antigravityAccounts('env_box')[0].nickname).toBe('B')
  })

  it('a host with no environment id exports and takes nothing', () => {
    core()
    expect(sync.antigravityNotices()).toEqual([])
    expect(sync.applyAntigravityNotices('env_box', [{ name: 'a@env_box', accountId: 'a', host: 'env_box', createdAt: 1 }])).toBe(0)
    asHost('env_me')
    expect(antigravityAccounts()).toEqual([])
  })
})
