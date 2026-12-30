import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GameMonitor } from '../electron/gameMonitor'
import { GameVoiceAdvisor } from '../electron/gameVoiceAdvisor'
import { registerGameIpc } from '../electron/gameIpc'
import type { IpcContext, RegisterHandler } from '../electron/ipcContext'
import type { GameRunSession } from '../src/types/bridge'

const gameMocks = vi.hoisted(() => ({ launchGame: vi.fn() }))

vi.mock('../electron/game', () => ({
  detectGameDir: vi.fn(),
  importOfficialUnits: vi.fn(),
  launchGame: gameMocks.launchGame,
  openDir: vi.fn(),
  preflightCheck: vi.fn(),
  readGameAssetImage: vi.fn(),
}))

function createFakeIpc(): { channels: Map<string, (...args: never[]) => unknown>; ipc: RegisterHandler } {
  const channels = new Map<string, (...args: never[]) => unknown>()
  const ipc: RegisterHandler = (channel, handler) => channels.set(channel, handler)
  return { channels, ipc }
}

async function invoke<T>(channels: Map<string, (...args: never[]) => unknown>, channel: string, ...args: unknown[]): Promise<T> {
  const handler = channels.get(channel)
  if (!handler) throw new Error(`通道未注册：${channel}`)
  return (handler as (...values: unknown[]) => unknown)(undefined, ...args) as Promise<T>
}

function createContext(settings: Record<string, unknown>): { context: IpcContext; saved: Map<string, unknown> } {
  const saved = new Map<string, unknown>([['settings', settings]])
  const store = {
    get: (key: string) => saved.get(key) ?? null,
    set: async (key: string, value: unknown) => { saved.set(key, value) },
  }
  const context = {
    store,
    windows: { getAllWindows: () => [] },
  } as unknown as IpcContext
  return { context, saved }
}

function runningSession(_gamePath: string): GameRunSession {
  return {
    sessionId: '123e4567-e89b-42d3-a456-426614174000',
    state: 'running',
    pid: 42,
    startedAt: Date.now(),
    endedAt: null,
    exitCode: null,
    logPath: null,
    logStale: false,
    errors: [],
    lastReadAt: null,
    projectRoot: null,
    collection: { status: 'disabled', errorCode: null, recordDir: null },
  }
}

let tempRoot: string
let agentsDir: string
let gamePath: string
let originalResourcesPath: PropertyDescriptor | undefined
let startVoice: ReturnType<typeof vi.spyOn>

beforeEach(async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'voice-ipc-'))
  agentsDir = path.join(tempRoot, 'app.asar.unpacked', 'public', 'agents')
  await fs.mkdir(path.join(agentsDir, 'assets'), { recursive: true })
  for (const file of [
    'rw-agent17-voice.jar',
    'Attach.class',
    'rust-voice.exe',
    path.join('assets', 'build_complete.wav'),
    path.join('assets', 'unit_produced.wav'),
    path.join('assets', 'enemy_damage.wav'),
    path.join('assets', 'enemy_spotted.wav'),
    path.join('assets', 'voice-gemini', 'event', 'enemy_spotted.wav'),
    path.join('assets', 'voice-gemini', 'event', 'enemy_damage.wav'),
    path.join('assets', 'voice-gemini', 'event', 'enemy_destroyed.wav'),
    path.join('assets', 'voice-gemini', 'event', 'unit_produced.wav'),
    path.join('assets', 'voice-gemini', 'event', 'unit_destroyed.wav'),
    path.join('assets', 'voice-gemini', 'category', 'enemy_spotted', 'land.wav'),
    path.join('assets', 'voice-gemini', 'unit', 'enemy_spotted', 'tank.wav'),
  ]) {
    await fs.mkdir(path.dirname(path.join(agentsDir, file)), { recursive: true })
    await fs.writeFile(path.join(agentsDir, file), 'test-resource')
  }
  originalResourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
  Object.defineProperty(process, 'resourcesPath', { configurable: true, value: tempRoot })
  gamePath = path.join(tempRoot, 'game')
  await fs.mkdir(gamePath)

  gameMocks.launchGame.mockReset()
  gameMocks.launchGame.mockResolvedValue({ ok: true, pid: 42 })
  startVoice = vi.spyOn(GameVoiceAdvisor.prototype, 'start').mockResolvedValue(undefined)
  vi.spyOn(GameMonitor.prototype, 'start').mockImplementation(async function (this: GameMonitor, startedGamePath) {
    const session = runningSession(startedGamePath)
    startedSessions.set(this, session)
    return session
  })
  vi.spyOn(GameMonitor.prototype, 'getSession').mockImplementation(function (this: GameMonitor) {
    return startedSessions.get(this) ?? null
  })
})

const startedSessions = new WeakMap<GameMonitor, GameRunSession>()

afterEach(async () => {
  vi.restoreAllMocks()
  if (originalResourcesPath) Object.defineProperty(process, 'resourcesPath', originalResourcesPath)
  else Reflect.deleteProperty(process, 'resourcesPath')
  await fs.rm(tempRoot, { recursive: true, force: true })
})

describe('游戏启动与语音提醒联动', () => {
  it('旧设置缺少语音字段时默认启动语音顾问', async () => {
    const { context } = createContext({ gameAutoCollect: false })
    const { channels, ipc } = createFakeIpc()
    registerGameIpc(context, ipc)

    const result = await invoke<{
      ok: boolean
      voiceAdvisor?: { enabled: boolean; running: boolean; message?: string }
    }>(channels, 'game:launch', gamePath)

    expect(gameMocks.launchGame).toHaveBeenCalledTimes(1)
    expect(startVoice).toHaveBeenCalledWith({
      pid: 42,
      javaExe: path.join(gamePath, 'jvm64', 'bin', 'java.exe'),
      agentJar: path.join(agentsDir, 'rw-agent17-voice.jar'),
      attachClass: path.join(agentsDir, 'Attach.class'),
      voiceClient: path.join(agentsDir, 'rust-voice.exe'),
      voiceWorkingDirectory: agentsDir,
    })
    expect(result).toMatchObject({ ok: true, voiceAdvisor: { enabled: true, running: false } })
  })

  it('语音探针启动失败不会让游戏启动失败，并返回可显示的原因', async () => {
    const { context } = createContext({ gameAutoCollect: false, gameVoiceAdvisorEnabled: true })
    const { channels, ipc } = createFakeIpc()
    registerGameIpc(context, ipc)
    startVoice.mockRejectedValueOnce(new Error('probe unavailable'))

    const result = await invoke<{
      ok: boolean
      voiceAdvisor?: { enabled: boolean; running: boolean; message?: string }
    }>(channels, 'game:launch', gamePath)

    expect(gameMocks.launchGame).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({
      ok: true,
      voiceAdvisor: { enabled: true, running: false, message: 'probe unavailable' },
    })
  })

  it('用户关闭语音提醒时启动游戏不会附加语音探针', async () => {
    const { context } = createContext({ gameAutoCollect: false, gameVoiceAdvisorEnabled: false })
    const { channels, ipc } = createFakeIpc()
    registerGameIpc(context, ipc)

    const result = await invoke<{
      ok: boolean
      voiceAdvisor?: { enabled: boolean; running: boolean }
    }>(channels, 'game:launch', gamePath)

    expect(gameMocks.launchGame).toHaveBeenCalledTimes(1)
    expect(startVoice).not.toHaveBeenCalled()
    expect(result).toMatchObject({ ok: true, voiceAdvisor: { enabled: false, running: false } })
  })
})
