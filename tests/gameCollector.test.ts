import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GameCollector, type CollectorSocket } from '../electron/gameCollector'

class FakeSocket implements CollectorSocket {
  private listeners = new Map<string, Array<(...args: never[]) => void>>()
  constructor(private mode: 'listening' | 'refused' | 'response', private response = '') {}
  connect(_port: number, _host: string): this {
    queueMicrotask(() => {
      if (this.mode === 'refused') this.emit('error')
      else {
        this.emit('connect')
        if (this.mode === 'response') queueMicrotask(() => this.emit('data', Buffer.from(this.response + '\n') as never))
      }
    })
    return this
  }
  write(_data: string): boolean { return true }
  setTimeout(_ms: number, callback?: (...args: never[]) => void): this { if (callback) this.listeners.set('timeout', [callback]); return this }
  destroy(): this { return this }
  on(event: 'connect' | 'data' | 'timeout' | 'error' | 'close', listener: (...args: never[]) => void): this { const list=this.listeners.get(event) ?? []; list.push(listener); this.listeners.set(event,list); return this }
  once(event: 'connect' | 'data' | 'timeout' | 'error' | 'close', listener: (...args: never[]) => void): this { return this.on(event, listener) }
  private emit(event: string, ...args: never[]): void { for (const listener of this.listeners.get(event) ?? []) listener(...args) }
}
const root = path.join(os.tmpdir(), 'game-collector-test-' + process.pid)
const sessionId = '123e4567-e89b-42d3-a456-426614174000'
const visible = { id: 1, x: 4.5, y: 8, team: 2, ownTeam: false, side: 'foe', vis: 'visible', fog: 0, name: 'tank', extraSensitive: 'must-not-write' }
function response(units: unknown[] = [visible]): string { return JSON.stringify({ v:17,snapshot:true,fogAvailable:true,fogReason:'ok',myTeam:1,myGroup:0,units,count:units.length,snapshotSeq:1,snapshotReq:1,snapshotAgeMs:5,gameVersion:'1.2' }) }
const clock = () => new Date('2026-12-23T05:00:00.000Z')
const fakeTimers = () => ({ setInterval: (callback: () => void) => { (globalThis as unknown as { collect: () => void }).collect = callback; return 1 as unknown as ReturnType<typeof setInterval> }, clearInterval: () => undefined })

afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); delete (globalThis as unknown as { collect?: () => void }).collect })

describe('GameCollector', () => {
  it('persists only visible units projected to the whitelist and closes cleanly', async () => {
    const timers = fakeTimers()
    const collector = new GameCollector({ socketFactory: () => new FakeSocket('response', response()) , now: clock, sampleIntervalMs: 1000, ...timers })
    await collector.start(sessionId, '2026-12-23T05:00:00.000Z', 42, 'java.exe', 'probe.jar', 'C:/agent/Attach.class', root)
    ;(globalThis as unknown as { collect: () => void }).collect()
    await new Promise((resolve) => setTimeout(resolve, 40))
    await collector.finish()
    const base = path.join(root, sessionId)
    const rows = (await fs.readFile(path.join(base, 'snapshots.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    expect(rows[0].units[0]).toEqual({ id: 1, x: 4.5, y: 8, team: 2, side: 'foe', name: 'tank', vis: 'visible', fog: 0 })
    expect(JSON.stringify(rows)).not.toContain('extraSensitive')
    const manifest = JSON.parse(await fs.readFile(path.join(base, 'manifest.json'), 'utf8'))
    expect(manifest).toMatchObject({ schemaVersion: 1, status: 'completed', gamePid: 42, gameVersion: '1.2' })
  })

  it('rejects a duplicate id and records only a fixed safe error code', async () => {
    const bad = response([visible, { ...visible }])
    const timers = fakeTimers()
    const collector = new GameCollector({ socketFactory: () => new FakeSocket('response', bad), now: clock, ...timers })
    await collector.start(sessionId, '2026-12-23T05:00:00.000Z', 42, 'java.exe', 'probe.jar', 'C:/agent/Attach.class', root)
    ;(globalThis as unknown as { collect: () => void }).collect()
    await new Promise((resolve) => setTimeout(resolve, 25))
    await collector.dispose()
    const manifest = JSON.parse(await fs.readFile(path.join(root, sessionId, 'manifest.json'), 'utf8'))
    expect(manifest).toMatchObject({ status: 'failed', errorCode: 'invalid_snapshot' })
    expect(JSON.stringify(manifest)).not.toContain('extraSensitive')
  })

  it('uses exact Attach arguments and never stores child output', async () => {
    const calls: unknown[][] = []
    let checks = 0
    const attach = vi.fn(async (_java: string, args: string[]) => { calls.push(args); throw new Error('raw-secret-output') })
    const collector = new GameCollector({ socketFactory: () => new FakeSocket(++checks === 1 ? 'refused' : 'refused'), attach, now: clock })
    await collector.start(sessionId, '2026-12-23T05:00:00.000Z', 42, 'java.exe', 'probe.jar', 'C:/agent/Attach.class', root)
    expect(calls[0]).toEqual(['-cp', 'C:/agent', 'Attach', '42', 'probe.jar', '27830'])
    const manifest = JSON.parse(await fs.readFile(path.join(root, sessionId, 'manifest.json'), 'utf8'))
    expect(manifest).toMatchObject({ status: 'failed', errorCode: 'attach_failed' })
    expect(JSON.stringify(manifest)).not.toContain('raw-secret-output')
  })

  it('stops without sampling when disabled during Attach', async () => {
    let markAttachStarted: () => void = () => undefined
    let releaseAttach: () => void = () => undefined
    const attachStarted = new Promise<void>((resolve) => { markAttachStarted = resolve })
    const attachGate = new Promise<void>((resolve) => { releaseAttach = resolve })
    let checks = 0
    const collector = new GameCollector({
      socketFactory: () => new FakeSocket(++checks === 1 ? 'refused' : 'refused'),
      attach: async () => { markAttachStarted(); await attachGate },
      now: clock,
    })
    const starting = collector.start(sessionId, '2026-12-23T05:00:00.000Z', 42, 'java.exe', 'probe.jar', 'C:/agent/Attach.class', root)
    await attachStarted
    await collector.finish('stopped')
    releaseAttach()
    await starting
    const base = path.join(root, sessionId)
    const manifest = JSON.parse(await fs.readFile(path.join(base, 'manifest.json'), 'utf8'))
    expect(manifest.status).toBe('stopped')
    await expect(fs.access(path.join(base, 'snapshots.jsonl'))).rejects.toThrow()
  })
})
