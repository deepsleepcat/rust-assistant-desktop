import crypto from 'node:crypto'
import type { GameEvent, GameRunSession } from '../src/types/bridge'
import { inspectGameLog, inspectGameLogs, readGameLog, selectGameLog, snapshotMap, type GameLogSnapshot } from './gameLogLocator'
import { parseGameLog, type ParsedGameLogError } from './gameLogParser'

const POLL_INTERVAL_MS = 1000
const FULL_SCAN_INTERVAL_MS = 5000

function isProcessAlive(pid: number | null): boolean {
  if (!pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function cloneSession(session: GameRunSession): GameRunSession {
  return { ...session, errors: session.errors.map((error) => ({ ...error })) }
}

export class GameMonitor {
  private session: GameRunSession | null = null
  private gamePath = ''
  private baseline = new Map<string, GameLogSnapshot>()
  private timer: ReturnType<typeof setInterval> | null = null
  private lastFullScanAt = 0
  private readInFlight: Promise<boolean> | null = null
  private tickInFlight = false
  private listeners = new Set<(event: GameEvent) => void>()

  onEvent(listener: (event: GameEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getSession(): GameRunSession | null {
    return this.session ? cloneSession(this.session) : null
  }

  setCollection(status: GameRunSession['collection']['status'], errorCode: string | null = null, recordDir: string | null = null): void {
    if (!this.session) return
    this.session.collection = { status, errorCode, recordDir }
    this.emit('status')
  }

  async start(gamePath: string, pid: number | undefined, projectRoot?: string): Promise<GameRunSession> {
    if (this.session && (this.session.state === 'starting' || this.session.state === 'running')) return cloneSession(this.session)
    this.stopTimer()
    this.gamePath = gamePath
    const before = await inspectGameLogs(gamePath)
    this.baseline = snapshotMap(before)
    this.lastFullScanAt = Date.now()
    this.session = {
      sessionId: crypto.randomUUID(),
      state: 'starting',
      pid: pid ?? null,
      startedAt: Date.now(),
      endedAt: null,
      exitCode: null,
      logPath: null,
      logStale: false,
      errors: [],
      lastReadAt: null,
      projectRoot: projectRoot ?? null,
      collection: { status: 'disabled', errorCode: null, recordDir: null },
    }
    this.emit('status')
    this.session.state = 'running'
    this.emit('status')
    this.timer = setInterval(() => { void this.tick() }, POLL_INTERVAL_MS)
    void this.readActiveLog(false, before)
    return cloneSession(this.session)
  }

  async readCurrent(): Promise<GameRunSession | null> {
    if (!this.session) return null
    const found = await this.readActiveLog(true)
    if (!found && this.session.state !== 'exited') this.session.state = 'log-unavailable'
    this.emit('status')
    return cloneSession(this.session)
  }

  dispose(): void {
    this.stopTimer()
    this.listeners.clear()
    this.session = null
    this.gamePath = ''
    this.baseline.clear()
    this.lastFullScanAt = 0
  }

  private emit(type: GameEvent['type']): void {
    if (!this.session) return
    const event: GameEvent = { type, session: cloneSession(this.session) }
    for (const listener of this.listeners) listener(event)
  }

  private stopTimer(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  private async tick(): Promise<void> {
    if (this.tickInFlight) return
    this.tickInFlight = true
    try {
      const session = this.session
      if (!session) return
      if (session.pid && !isProcessAlive(session.pid)) {
        await this.finish()
        return
      }
      await this.readActiveLog(false)
    } finally {
      this.tickInFlight = false
    }
  }

  async reportExit(exitCode: number | null): Promise<void> {
    await this.finish(exitCode)
  }

  private async finish(exitCode?: number | null): Promise<void> {
    const session = this.session
    if (!session || session.state === 'exited' || session.state === 'log-unavailable') return
    if (exitCode !== undefined) session.exitCode = exitCode
    await this.readActiveLog(true)
    session.endedAt = Date.now()
    if (!session.logPath) session.state = 'log-unavailable'
    else session.state = 'exited'
    this.stopTimer()
    this.emit('status')
  }

  private async readActiveLog(force: boolean, initialItems?: GameLogSnapshot[]): Promise<boolean> {
    const session = this.session
    if (!session) return false
    if (this.readInFlight) {
      if (!force) return false
      await this.readInFlight.catch(() => false)
      if (this.session !== session) return false
    }
    const operation = this.readActiveLogOnce(force, initialItems)
    this.readInFlight = operation
    try {
      return await operation
    } finally {
      if (this.readInFlight === operation) this.readInFlight = null
    }
  }

  private async readActiveLogOnce(force: boolean, initialItems?: GameLogSnapshot[]): Promise<boolean> {
    const session = this.session
    if (!session) return false
    const shouldFullScan = Boolean(initialItems) || force || !session.logPath || Date.now() - this.lastFullScanAt >= FULL_SCAN_INTERVAL_MS
    let fullScan = shouldFullScan
    let items: GameLogSnapshot[] = initialItems ?? []
    try {
      if (initialItems) items = initialItems
      else if (!fullScan && session.logPath) {
        const current = await inspectGameLog(session.logPath)
        if (current.exists && current.readable) items = [current]
        else fullScan = true
      }
      if (fullScan && !initialItems) {
        items = await inspectGameLogs(this.gamePath)
        this.lastFullScanAt = Date.now()
      }
    } catch {
      return false
    }
    // session.projectRoot 不是游戏目录；实际轮询使用日志路径的父目录或初始路径缓存。
    // 该分支由 gamePath 字段补足，保留 projectRoot 只用于错误文件映射。
    const selected = selectGameLog(items, this.baseline, session.logPath)
    if (!selected) return false
    if (!force && selected.stale) return false
    try {
      const read = await readGameLog(selected.item.path)
      const errors = await parseGameLog(read.text, selected.item.path, session.projectRoot ?? undefined)
      const changed = session.logPath !== selected.item.path || session.errors.length !== errors.length || errors.some((error, index) => error.id !== session.errors[index]?.id)
      session.logPath = selected.item.path
      session.logStale = selected.stale
      session.errors = errors as ParsedGameLogError[]
      session.lastReadAt = Date.now()
      if (fullScan) this.baseline = snapshotMap(items)
      else this.baseline.set(selected.item.path.toLowerCase(), selected.item)
      if (changed) this.emit('errors')
      return true
    } catch {
      return false
    }
  }
}
