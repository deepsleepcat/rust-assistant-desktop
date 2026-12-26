import { execFile as nodeExecFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { promisify } from 'node:util'

const execFile = promisify(nodeExecFile)
const PORT = 27830
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024
const RESPONSE_TIMEOUT_MS = 2500
const DEFAULT_INTERVAL_MS = 1000
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const VISIBLE_FIELDS = ['id', 'x', 'y', 'hp', 'maxHp', 'team', 'side', 'name', 'cls', 'wp', 'cmd', 'vis', 'fog'] as const

export type GameCollectorErrorCode = 'attach_failed' | 'probe_unavailable' | 'invalid_snapshot' | 'disk_write_failed'
export type GameCollectorStatus = 'running' | 'completed' | 'stopped' | 'failed'
export interface GameCollectorManifest {
  schemaVersion: 1
  sessionId: string
  startedAt: string
  endedAt: string | null
  status: GameCollectorStatus
  gamePid: number
  gameVersion: string | null
  errorCode: GameCollectorErrorCode | null
}
export interface VisibleGameUnit {
  id: number
  x: number
  y: number
  hp?: number | null
  maxHp?: number | null
  team: number
  side: 'friend' | 'foe' | 'neutral'
  name?: string | null
  cls?: string | null
  wp?: number | null
  cmd?: string | null
  vis: 'visible'
  fog: number | null
}
export interface CollectorSocket {
  connect(port: number, host: string): this
  write(data: string): boolean
  setTimeout(ms: number, callback?: (...args: never[]) => void): this
  destroy(): this
  on(event: 'connect' | 'data' | 'timeout' | 'error' | 'close', listener: (...args: never[]) => void): this
  once(event: 'connect' | 'data' | 'timeout' | 'error' | 'close', listener: (...args: never[]) => void): this
}
export interface GameCollectorOptions {
  socketFactory?: () => CollectorSocket
  attach?: (javaExe: string, args: string[]) => Promise<void>
  now?: () => Date
  setInterval?: (callback: () => void, intervalMs: number) => ReturnType<typeof setInterval>
  clearInterval?: (timer: ReturnType<typeof setInterval>) => void
  sampleIntervalMs?: number
  onStatus?: (status: GameCollectorStatus, errorCode: GameCollectorErrorCode | null) => void
}

function defaultAttach(javaExe: string, args: string[]): Promise<void> {
  return execFile(javaExe, args, { shell: false, windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 }).then(() => undefined)
}
function validDate(value: string): boolean { return Number.isFinite(Date.parse(value)) }
function isFiniteNumber(value: unknown): value is number { return typeof value === 'number' && Number.isFinite(value) }
function isInteger(value: unknown): value is number { return typeof value === 'number' && Number.isInteger(value) }
function isNonNegativeInteger(value: unknown): value is number { return isInteger(value) && value >= 0 }
function safeErrorCode(error: unknown): GameCollectorErrorCode {
  if (error instanceof Error && error.message === 'disk_write_failed') return 'disk_write_failed'
  if (error instanceof Error && error.message === 'invalid_snapshot') return 'invalid_snapshot'
  return 'probe_unavailable'
}

function projectUnit(raw: unknown, myTeam: number): VisibleGameUnit | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid_snapshot')
  const unit = raw as Record<string, unknown>
  if (!isInteger(unit.id) || unit.id <= 0 || !isFiniteNumber(unit.x) || !isFiniteNumber(unit.y) || !isInteger(unit.team)) throw new Error('invalid_snapshot')
  if (typeof unit.ownTeam !== 'boolean' || unit.ownTeam !== (unit.team === myTeam)) throw new Error('invalid_snapshot')
  if (unit.vis !== 'visible' && unit.vis !== 'fogged' && unit.vis !== 'unknown') throw new Error('invalid_snapshot')
  if (unit.side !== 'friend' && unit.side !== 'foe' && unit.side !== 'neutral') throw new Error('invalid_snapshot')
  if ((unit.team < 0) !== (unit.side === 'neutral') || (unit.ownTeam && unit.side !== 'friend')) throw new Error('invalid_snapshot')
  if (!Object.prototype.hasOwnProperty.call(unit, 'fog')) throw new Error('invalid_snapshot')
  if (unit.vis === 'fogged' && (!isInteger(unit.fog) || unit.fog < 5 || unit.fog > 127)) throw new Error('invalid_snapshot')
  if (unit.vis === 'unknown' && unit.fog !== null) throw new Error('invalid_snapshot')
  if (unit.vis === 'visible' && !(unit.ownTeam ? unit.fog === null || (isInteger(unit.fog) && unit.fog >= 0 && unit.fog <= 4) : isInteger(unit.fog) && unit.fog >= 0 && unit.fog <= 4)) throw new Error('invalid_snapshot')
  for (const key of ['hp', 'maxHp'] as const) if (key in unit && unit[key] !== null && !isFiniteNumber(unit[key])) throw new Error('invalid_snapshot')
  for (const key of ['name', 'cls', 'cmd'] as const) if (key in unit && unit[key] !== null && (typeof unit[key] !== 'string' || unit[key].length > 4096)) throw new Error('invalid_snapshot')
  if ('wp' in unit && unit.wp !== null && !isInteger(unit.wp)) throw new Error('invalid_snapshot')
  for (const key of ['hp', 'maxHp'] as const) if (key in unit && unit[key] !== null && isFiniteNumber(unit[key]) && unit[key] < 0) throw new Error('invalid_snapshot')
  if (unit.vis !== 'visible') return null
  const result: Record<string, unknown> = {}
  for (const key of VISIBLE_FIELDS) if (key in unit) result[key] = unit[key]
  return result as unknown as VisibleGameUnit
}

function validateSnapshot(text: string): { units: VisibleGameUnit[]; gameVersion: string | null; snapshotSeq: number; snapshotReq: number } {
  let value: unknown
  try { value = JSON.parse(text) } catch { throw new Error('invalid_snapshot') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_snapshot')
  const snapshot = value as Record<string, unknown>
  if (snapshot.v !== 17 || snapshot.snapshot !== true || snapshot.fogAvailable !== true || snapshot.fogReason !== 'ok' ||
      !isNonNegativeInteger(snapshot.myTeam) || !isNonNegativeInteger(snapshot.myGroup) || !Array.isArray(snapshot.units) ||
      snapshot.count !== snapshot.units.length || !isInteger(snapshot.snapshotSeq) || snapshot.snapshotSeq <= 0 ||
      !isInteger(snapshot.snapshotReq) || snapshot.snapshotReq <= 0 || !isFiniteNumber(snapshot.snapshotAgeMs) || snapshot.snapshotAgeMs < 0) {
    throw new Error('invalid_snapshot')
  }
  const ids = new Set<number>()
  const units: VisibleGameUnit[] = []
  for (const raw of snapshot.units) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !isInteger((raw as Record<string, unknown>).id)) throw new Error('invalid_snapshot')
    const id = (raw as Record<string, unknown>).id as number
    if (ids.has(id)) throw new Error('invalid_snapshot')
    ids.add(id)
    const projected = projectUnit(raw, snapshot.myTeam)
    if (projected) units.push(projected)
  }
  const gameVersion = typeof snapshot.gameVersion === 'string' && snapshot.gameVersion.length <= 256 ? snapshot.gameVersion : null
  return { units, gameVersion, snapshotSeq: snapshot.snapshotSeq, snapshotReq: snapshot.snapshotReq }
}

export class GameCollector {
  private timer: ReturnType<typeof setInterval> | null = null
  private stream: fs.WriteStream | null = null
  private manifest: GameCollectorManifest | null = null
  private busy = false
  private closed = false
  private cancelled = false
  private finishPromise: Promise<void> | null = null
  private samplePromise: Promise<void> | null = null
  private readonly socketFactory: () => CollectorSocket
  private readonly attach: (javaExe: string, args: string[]) => Promise<void>
  private readonly now: () => Date
  private readonly interval: (callback: () => void, ms: number) => ReturnType<typeof setInterval>
  private readonly clear: (timer: ReturnType<typeof setInterval>) => void
  private readonly sampleIntervalMs: number
  private readonly onStatus?: GameCollectorOptions['onStatus']

  constructor(options: GameCollectorOptions = {}) {
    this.socketFactory = options.socketFactory ?? (() => new net.Socket() as unknown as CollectorSocket)
    this.attach = options.attach ?? defaultAttach
    this.now = options.now ?? (() => new Date())
    this.interval = options.setInterval ?? setInterval
    this.clear = options.clearInterval ?? clearInterval
    this.sampleIntervalMs = options.sampleIntervalMs ?? DEFAULT_INTERVAL_MS
    this.onStatus = options.onStatus
  }

  async start(sessionId: string, startedAt: string, pid: number, javaExe: string, probeJar: string, attachClass: string, recordsDir: string): Promise<void> {
    if (this.manifest || this.closed) throw new Error('collector_already_started')
    if (!UUID_PATTERN.test(sessionId) || !validDate(startedAt) || !isInteger(pid) || pid <= 0 || !Number.isFinite(this.sampleIntervalMs) || this.sampleIntervalMs <= 0) throw new Error('invalid_collector_arguments')
    const sessionDir = path.join(recordsDir, sessionId)
    const snapshotPath = path.join(sessionDir, 'snapshots.jsonl')
    const manifestPath = path.join(sessionDir, 'manifest.json')
    this._manifestPath = manifestPath
    await fs.promises.mkdir(sessionDir, { recursive: true })
    this.manifest = { schemaVersion: 1, sessionId, startedAt, endedAt: null, status: 'running', gamePid: pid, gameVersion: null, errorCode: null }
    this._manifestPath = manifestPath
    try {
      if (!await this.isPortListening()) {
        const args = ['-cp', path.dirname(attachClass), 'Attach', String(pid), probeJar, String(PORT)]
        try { await this.attach(javaExe, args) } catch {
          if (this.cancelled) return
          throw new Error('attach_failed')
        }
        if (this.cancelled) return
        if (!await this.isPortListening()) throw new Error('probe_unavailable')
      }
      if (this.cancelled) return
      this.stream = fs.createWriteStream(snapshotPath, { flags: 'a', encoding: 'utf8' })
      await new Promise<void>((resolve, reject) => {
        this.stream?.once('open', () => resolve())
        this.stream?.once('error', () => reject(new Error('disk_write_failed')))
      })
      if (this.cancelled) { await this.closeStream(); return }
      this.stream?.on('error', () => { void this.fail('disk_write_failed', manifestPath) })
      await this.writeManifest(manifestPath)
    } catch (error) {
      const code = error instanceof Error && error.message === 'attach_failed' ? 'attach_failed' : safeErrorCode(error)
      await this.fail(code, manifestPath)
      return
    }
    this.onStatus?.(this.manifest.status, this.manifest.errorCode)
    this.samplePromise = this.sample(manifestPath).finally(() => { this.samplePromise = null })
    this.timer = this.interval(() => {
      if (!this.samplePromise) this.samplePromise = this.sample(manifestPath).finally(() => { this.samplePromise = null })
    }, this.sampleIntervalMs)
  }

  getStatus(): GameCollectorStatus | null { return this.manifest?.status ?? null }

  async stop(): Promise<void> { await this.finish('stopped') }
  async finish(status: 'completed' | 'stopped' = 'completed'): Promise<void> { await this.finishWithStatus(status) }
  async dispose(): Promise<void> { await this.finishWithStatus('stopped'); this.closed = true }

  private async finishWithStatus(status: 'completed' | 'stopped'): Promise<void> {
    if (this.finishPromise) return this.finishPromise
    this.cancelled = true
    this.finishPromise = (async () => {
      this.stopTimer()
      if (this.samplePromise) await this.samplePromise
      if (!this.manifest || this.manifest.status !== 'running') { await this.closeStream(); return }
      this.manifest.endedAt = this.now().toISOString()
      this.manifest.status = status
      this.onStatus?.(status, null)
      const file = this.manifestFilePath()
      if (file) await this.writeManifest(file)
      await this.closeStream()
      this.onStatus?.(status, this.manifest.errorCode)
    })()
    return this.finishPromise
  }

  private manifestFilePath(): string | null {
    if (!this.manifest) return null
    // The directory is captured from start() rather than exposed as a caller-controlled operation.
    return this._manifestPath
  }
  private _manifestPath: string | null = null

  private async isPortListening(): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = this.socketFactory()
      let settled = false
      const done = (listening: boolean) => { if (settled) return; settled = true; socket.destroy(); resolve(listening) }
      socket.once('connect', () => done(true))
      socket.once('error', () => done(false))
      socket.setTimeout(500, () => done(false))
      socket.connect(PORT, '127.0.0.1')
    })
  }

  private async requestFrame(): Promise<string> {
    return new Promise((resolve, reject) => {
      const socket = this.socketFactory()
      const chunks: Buffer[] = []
      let bytes = 0
      let settled = false
      let text = ''
      const done = (error?: Error) => {
        if (settled) return
        settled = true
        socket.destroy()
        if (error) reject(error)
        else resolve(text)
      }
      socket.setTimeout(RESPONSE_TIMEOUT_MS, () => done(new Error('probe_unavailable')))
      socket.on('error', () => done(new Error('probe_unavailable')))
      socket.on('data', (chunk: unknown) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
        bytes += buffer.length
        if (bytes > MAX_RESPONSE_BYTES) { done(new Error('invalid_snapshot')); return }
        chunks.push(buffer)
        const combined = Buffer.concat(chunks, bytes)
        const newline = combined.indexOf(0x0a)
        if (newline >= 0) {
          if (combined.subarray(newline + 1).some((byte) => byte !== 0x0a && byte !== 0x0d)) { done(new Error('invalid_snapshot')); return }
          text = combined.subarray(0, newline).toString('utf8')
          done()
        }
      })
      socket.once('connect', () => socket.write('dump seen\n'))
      socket.connect(PORT, '127.0.0.1')
    })
  }

  private async sample(manifestPath: string): Promise<void> {
    if (this.busy || !this.manifest || this.manifest.status !== 'running') return
    this.busy = true
    try {
      const raw = await this.requestFrame()
      const frame = validateSnapshot(raw)
      this.manifest.gameVersion = frame.gameVersion
      const record = JSON.stringify({ capturedAt: this.now().toISOString(), snapshotSeq: frame.snapshotSeq, snapshotReq: frame.snapshotReq, units: frame.units }) + '\n'
      await new Promise<void>((resolve, reject) => {
        const stream = this.stream
        if (!stream || stream.destroyed) { reject(new Error('disk_write_failed')); return }
        stream.write(record, 'utf8', (error) => error ? reject(new Error('disk_write_failed')) : resolve())
      })
    } catch (error) {
      const code = safeErrorCode(error)
      await this.fail(code, manifestPath)
    } finally { this.busy = false }
  }

  private async fail(code: GameCollectorErrorCode, manifestPath: string): Promise<void> {
    this.stopTimer()
    if (!this.manifest) return
    this.manifest.endedAt = this.now().toISOString()
    this.manifest.status = 'failed'
    this.manifest.errorCode = code
    this.onStatus?.('failed', code)
    await this.closeStream()
    await this.writeManifest(manifestPath).catch(() => undefined)
    this.onStatus?.('failed', code)
  }

  private stopTimer(): void { if (this.timer !== null) this.clear(this.timer); this.timer = null }
  private async closeStream(): Promise<void> {
    const stream = this.stream
    this.stream = null
    if (!stream || stream.destroyed || stream.closed) return
    await new Promise<void>((resolve) => { stream.once('close', () => resolve()); stream.end() })
  }
  private async writeManifest(file: string): Promise<void> {
    if (!this.manifest) return
    try { await fs.promises.writeFile(file, JSON.stringify(this.manifest, null, 2) + '\n', { encoding: 'utf8', flag: 'w' }) }
    catch { if (this.manifest.status === 'running') await this.fail('disk_write_failed', file) }
  }
}
