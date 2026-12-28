import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, watch, type FSWatcher } from 'node:fs'
import { get } from 'node:http'
import { homedir, uptime } from 'node:os'
import { join } from 'node:path'
import { writeAtomic } from '../fs'

/** Where the shim, the shell snippet and both apps look for the live gateway. */
export const RUNTIME_DIR = join(homedir(), '.aliax')
export const MARKER_PATH = join(RUNTIME_DIR, 'proxy.json')

export type Owner = 'aliax' | 'temp-code'

export interface Marker {
  port: number
  pid: number
  url: string
  owner: Owner
  claimedAt: number
  /** The gateway this one took over from, restored on release if still alive. */
  previous?: Pick<Marker, 'port' | 'pid' | 'url' | 'owner'> & { claimedAt?: number }
}

export function readMarker(): Marker | null {
  try {
    const m = JSON.parse(readFileSync(MARKER_PATH, 'utf8'))
    if (typeof m?.port !== 'number' || typeof m?.pid !== 'number') return null
    // Markers from before ownership existed came from Aliax.
    return { owner: 'aliax', claimedAt: 0, url: `http://127.0.0.1:${m.port}`, ...m }
  } catch {
    return null
  }
}

export function pidAlive(pid: number): boolean {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** How far a claim and a start may disagree: `ps` tells whole seconds, and a clock is corrected now and then. */
const SLACK_MS = 5_000
/** A start time is asked of `ps` once in this long: less than the watch's tick, so each tick asks anew. */
const START_KEPT_MS = 20_000
const starts = new Map<number, { startedAt: number | null; askedAt: number }>()

/** When a process started, or null where `ps` cannot say (Windows has none). */
function startedAt(pid: number): number | null {
  const kept = starts.get(pid)
  const now = Date.now()
  if (kept && now - kept.askedAt < START_KEPT_MS && now >= kept.askedAt) return kept.startedAt
  let at: number | null = null
  try {
    const said = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'ignore'],
      // UTC, so a computer that changed its time zone since this process began reads the same.
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }
    })
    at = Date.parse(`${said.trim()} UTC`) || null
  } catch {
    // no ps, or the process is gone
  }
  starts.clear()
  starts.set(pid, { startedAt: at, askedAt: now })
  return at
}

/**
 * Whether the process that claimed at `claimedAt` still runs. A pid alone does not say: after a hard restart the
 * marker stays and its number goes to another program. So the machine and the process must both have been up before
 * the claim. Where the claim or the start is unknown, the pid alone decides (`gatewayAnswers` asks the port).
 */
function holderRuns(m: { pid: number; claimedAt?: number }): boolean {
  if (!pidAlive(m.pid)) return false
  if (m.pid === process.pid || !m.claimedAt) return true
  const by = m.claimedAt + SLACK_MS
  if (Date.now() - uptime() * 1000 > by) return false
  const start = startedAt(m.pid)
  return start === null || start <= by
}

/** A marker whose own process still runs. Everything else is stale. */
export const isLive = (m: Marker | null): m is Marker => m !== null && holderRuns(m)

/**
 * What the marker's port says: `answers`, a gateway of that very pid; `refused`, nothing or another program is there;
 * `unknown`, no word in time (a busy gateway), which says neither.
 */
export function gatewayAnswers(m: Pick<Marker, 'port' | 'pid'>, timeoutMs = 1_500): Promise<'answers' | 'refused' | 'unknown'> {
  return new Promise((resolve) => {
    let late = false
    const req = get({ host: '127.0.0.1', port: m.port, path: '/__aliax', agent: false }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (part: string) => {
        body += part
        // Never this much from a gateway.
        if (body.length > 10_000) req.destroy()
      })
      res.on('end', () => {
        try {
          const said = JSON.parse(body) as { ok?: boolean; pid?: number } | null
          resolve(said?.ok === true && (said.pid === undefined || said.pid === m.pid) ? 'answers' : 'refused')
        } catch {
          resolve('refused')
        }
      })
    })
    const timer = setTimeout(() => {
      late = true
      req.destroy()
    }, timeoutMs)
    req.on('error', () => resolve(late ? 'unknown' : 'refused'))
    req.on('close', () => {
      clearTimeout(timer)
      resolve(late ? 'unknown' : 'refused')
    })
  })
}

/**
 * Write ourselves as the gateway. When another live process holds the marker
 * (a foreign app, or a second copy of this one, such as a dev run beside the
 * installed app) we remember it as `previous`, so releasing hands the shim
 * back to it. `overDead` says the holder's port was found dead, whatever its
 * pid says: it is not remembered.
 */
export function claim(owner: Owner, port: number, { overDead = false }: { overDead?: boolean } = {}): Marker {
  const current = readMarker()
  const previous =
    !overDead && isLive(current) && current.pid !== process.pid
      ? { port: current.port, pid: current.pid, url: current.url, owner: current.owner, claimedAt: current.claimedAt }
      : current?.pid === process.pid
        ? current.previous
        : undefined
  const marker: Marker = {
    port,
    pid: process.pid,
    url: `http://127.0.0.1:${port}`,
    owner,
    claimedAt: Date.now(),
    ...(previous && holderRuns(previous) ? { previous } : {})
  }
  mkdirSync(RUNTIME_DIR, { recursive: true, mode: 0o700 })
  writeAtomic(MARKER_PATH, JSON.stringify(marker, null, 2))
  return marker
}

/**
 * Give the marker back. Only our own marker is ever touched: if something
 * else claimed since, it is theirs. A still-alive `previous` gets restored,
 * so quitting temp-code returns the shim to a running Aliax.
 */
export function release(owner: Owner): void {
  const current = readMarker()
  if (!current || current.owner !== owner || current.pid !== process.pid) return
  const prev = current.previous
  if (prev && holderRuns(prev)) {
    // Its own claim, not now: a later start under the same pid must not pass for it.
    writeAtomic(MARKER_PATH, JSON.stringify({ ...prev, claimedAt: prev.claimedAt ?? 0 } satisfies Marker, null, 2))
    return
  }
  rmSync(MARKER_PATH, { force: true })
}

/**
 * One non-recursive watch on ~/.aliax, debounced, plus a slow liveness tick:
 * a crashed owner never writes a change event, so the tick is what notices
 * its pid is gone. Returns a stop function.
 */
export function watchMarker(
  onChange: () => void,
  { debounceMs = 200, tickMs = 30_000 }: { debounceMs?: number; tickMs?: number } = {}
): () => void {
  mkdirSync(RUNTIME_DIR, { recursive: true, mode: 0o700 })
  let timer: NodeJS.Timeout | null = null
  const fire = (): void => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      onChange()
    }, debounceMs)
  }
  let watcher: FSWatcher | null = null
  try {
    watcher = watch(RUNTIME_DIR, (_event, file) => {
      if (!file || file === 'proxy.json' || file.startsWith('proxy.json.')) fire()
    })
    watcher.on('error', () => {})
  } catch {
    // no watcher: the tick still runs
  }
  const tick = setInterval(onChange, tickMs)
  tick.unref?.()
  return () => {
    if (timer) clearTimeout(timer)
    clearInterval(tick)
    watcher?.close()
  }
}

export const markerExists = (): boolean => existsSync(MARKER_PATH)
