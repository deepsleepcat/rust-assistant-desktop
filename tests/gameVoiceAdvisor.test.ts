import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  createConnection: vi.fn(),
  execFile: vi.fn(),
  spawn: vi.fn(),
}))

vi.mock('node:net', () => ({
  default: { createConnection: mocks.createConnection },
}))

vi.mock('node:child_process', () => ({
  execFile: mocks.execFile,
  spawn: mocks.spawn,
}))

import { GameVoiceAdvisor, type GameVoiceAdvisorOptions } from '../electron/gameVoiceAdvisor'

class FakeSocket extends EventEmitter {
  setTimeout(_ms: number, callback?: () => void): this {
    if (callback) this.once('timeout', callback)
    return this
  }

  destroy(): this {
    return this
  }
}

class FakeChild extends EventEmitter {
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  kill = vi.fn(() => true)
}

const options: GameVoiceAdvisorOptions = {
  pid: 42,
  javaExe: 'C:/game/jvm64/bin/java.exe',
  agentJar: 'C:/agents/rw-agent17-voice.jar',
  attachClass: 'C:/agents/Attach.class',
  voiceClient: 'C:/agents/rust-voice.exe',
  voiceWorkingDirectory: 'C:/agents',
}

let probeResults: Array<'connect' | 'error'>
let children: FakeChild[]

beforeEach(() => {
  probeResults = []
  children = []
  vi.clearAllMocks()

  mocks.createConnection.mockImplementation(() => {
    const socket = new FakeSocket()
    const result = probeResults.shift() ?? 'connect'
    queueMicrotask(() => {
      if (result === 'error') socket.emit('error', new Error('ECONNREFUSED'))
      else socket.emit('connect')
    })
    return socket
  })

  mocks.execFile.mockImplementation((...args: unknown[]) => {
    const callback = args.at(-1) as ((error: Error | null, stdout: string, stderr: string) => void)
    callback(null, '', '')
  })

  mocks.spawn.mockImplementation(() => {
    const child = new FakeChild()
    children.push(child)
    queueMicrotask(() => child.emit('spawn'))
    return child
  })
})

describe('GameVoiceAdvisor 进程生命周期', () => {
  it('探针已就绪时并发 start 只启动一个客户端，stop 会结束它', async () => {
    const advisor = new GameVoiceAdvisor()
    await Promise.all([advisor.start(options), advisor.start(options)])

    expect(mocks.createConnection).toHaveBeenCalledWith({ host: '127.0.0.1', port: 27830 })
    expect(mocks.execFile).not.toHaveBeenCalled()
    expect(mocks.spawn).toHaveBeenCalledTimes(1)
    expect(mocks.spawn).toHaveBeenCalledWith(
      options.voiceClient,
      ['--port', '27830', '--interval-ms', '150', '--pack', 'gemini'],
      expect.objectContaining({ cwd: options.voiceWorkingDirectory, detached: false, stdio: 'ignore' }),
    )
    expect(advisor.isRunning()).toBe(true)

    advisor.stop()
    expect(children[0].kill).toHaveBeenCalledTimes(1)
    expect(advisor.isRunning()).toBe(false)
  })

  it('探针未就绪时只附加一次，并等待端口就绪后启动客户端', async () => {
    probeResults = ['error', 'error', 'connect']
    const advisor = new GameVoiceAdvisor()
    await advisor.start(options)

    expect(mocks.execFile).toHaveBeenCalledTimes(1)
    expect(mocks.execFile).toHaveBeenCalledWith(
      options.javaExe,
      ['-cp', 'C:/agents', 'Attach', '42', options.agentJar, '27830'],
      expect.objectContaining({ timeout: 5000, windowsHide: true, encoding: 'utf8' }),
      expect.any(Function),
    )
    expect(mocks.spawn).toHaveBeenCalledTimes(1)
    expect(advisor.isRunning()).toBe(true)
  })

  it('探针未就绪时只附加一次，并等待端口就绪后启动客户端', async () => {
    probeResults = ['error', 'error', 'connect']
    const advisor = new GameVoiceAdvisor()
    await advisor.start(options)

    expect(mocks.execFile).toHaveBeenCalledTimes(1)
    expect(mocks.execFile).toHaveBeenCalledWith(
      options.javaExe,
      ['-cp', 'C:/agents', 'Attach', '42', options.agentJar, '27830'],
      expect.objectContaining({ timeout: 5000, windowsHide: true, encoding: 'utf8' }),
      expect.any(Function),
    )
    expect(mocks.spawn).toHaveBeenCalledTimes(1)
    expect(advisor.isRunning()).toBe(true)
  })

  it('探针未就绪时只附加一次，等待端口就绪后再启动客户端', async () => {
    probeResults = ['error', 'error', 'connect']
    const advisor = new GameVoiceAdvisor()
    await advisor.start(options)

    expect(mocks.execFile).toHaveBeenCalledTimes(1)
    expect(mocks.execFile).toHaveBeenCalledWith(
      options.javaExe,
      ['-cp', 'C:/agents', 'Attach', '42', options.agentJar, '27830'],
      expect.objectContaining({ timeout: 5000, windowsHide: true, encoding: 'utf8' }),
      expect.any(Function),
    )
    expect(mocks.spawn).toHaveBeenCalledTimes(1)
    expect(advisor.isRunning()).toBe(true)
  })

  it('探针未就绪时只附加一次，等待端口就绪后再启动客户端', async () => {
    probeResults = ['error', 'error', 'connect']
    const advisor = new GameVoiceAdvisor()
    await advisor.start(options)

    expect(mocks.execFile).toHaveBeenCalledTimes(1)
    expect(mocks.execFile).toHaveBeenCalledWith(
      options.javaExe,
      ['-cp', 'C:/agents', 'Attach', '42', options.agentJar, '27830'],
      expect.objectContaining({ timeout: 5000, windowsHide: true, encoding: 'utf8' }),
      expect.any(Function),
    )
    expect(mocks.spawn).toHaveBeenCalledTimes(1)
    expect(advisor.isRunning()).toBe(true)
  })

  it('探针未就绪时只附加一次，等待端口就绪后再启动客户端', async () => {
    probeResults = ['error', 'error', 'connect']
    const advisor = new GameVoiceAdvisor()
    await advisor.start(options)

    expect(mocks.execFile).toHaveBeenCalledTimes(1)
    expect(mocks.execFile).toHaveBeenCalledWith(
      options.javaExe,
      ['-cp', 'C:/agents', 'Attach', '42', options.agentJar, '27830'],
      expect.objectContaining({ timeout: 5000, windowsHide: true, encoding: 'utf8' }),
      expect.any(Function),
    )
    expect(mocks.spawn).toHaveBeenCalledTimes(1)
    expect(advisor.isRunning()).toBe(true)
  })

  it('探针未就绪时只附加一次，等待端口就绪后再启动客户端', async () => {
    probeResults = ['error', 'error', 'connect']
    const advisor = new GameVoiceAdvisor()
    await advisor.start(options)

    expect(mocks.execFile).toHaveBeenCalledTimes(1)
    expect(mocks.execFile).toHaveBeenCalledWith(
      options.javaExe,
      ['-cp', 'C:/agents', 'Attach', '42', options.agentJar, '27830'],
      expect.objectContaining({ timeout: 5000, windowsHide: true, encoding: 'utf8' }),
      expect.any(Function),
    )
    expect(mocks.spawn).toHaveBeenCalledTimes(1)
    expect(advisor.isRunning()).toBe(true)
  })

  it('探针未就绪时只附加一次，等待端口就绪后再启动客户端', async () => {
    probeResults = ['error', 'error', 'connect']
    const advisor = new GameVoiceAdvisor()
    await advisor.start(options)

    expect(mocks.execFile).toHaveBeenCalledTimes(1)
    expect(mocks.execFile).toHaveBeenCalledWith(
      options.javaExe,
      ['-cp', 'C:/agents', 'Attach', '42', options.agentJar, '27830'],
      expect.objectContaining({ timeout: 5000, windowsHide: true, encoding: 'utf8' }),
      expect.any(Function),
    )
    expect(mocks.spawn).toHaveBeenCalledTimes(1)
    expect(advisor.isRunning()).toBe(true)
  })

  it('停止发生在 Java Attach 期间时，不会在 Attach 完成后偷偷启动客户端', async () => {
    probeResults = ['error', 'error', 'connect']
    let markAttachStarted: () => void = () => undefined
    const attachStarted = new Promise<void>((resolve) => { markAttachStarted = resolve })
    let finishAttach: ((error: Error | null, stdout: string, stderr: string) => void) | undefined
    mocks.execFile.mockImplementation((...args: unknown[]) => {
      finishAttach = args.at(-1) as (error: Error | null, stdout: string, stderr: string) => void
      markAttachStarted()
    })

    const advisor = new GameVoiceAdvisor()
    const starting = advisor.start(options)
    await attachStarted
    advisor.stop()
    finishAttach?.(null, '', '')
    await starting

    expect(mocks.execFile).toHaveBeenCalledTimes(1)
    expect(mocks.spawn).not.toHaveBeenCalled()
    expect(advisor.isRunning()).toBe(false)
  })

  it('客户端启动失败会向调用方报错并清理运行状态', async () => {
    mocks.spawn.mockImplementation(() => {
      const child = new FakeChild()
      children.push(child)
      queueMicrotask(() => child.emit('error', new Error('spawn denied')))
      return child
    })

    const advisor = new GameVoiceAdvisor()
    await expect(advisor.start(options)).rejects.toThrow('spawn denied')
    expect(advisor.isRunning()).toBe(false)
  })

  it('客户端启动后自然退出会更新运行状态', async () => {
    const advisor = new GameVoiceAdvisor()
    await advisor.start(options)
    expect(advisor.isRunning()).toBe(true)

    children[0].exitCode = 1
    children[0].emit('exit', 1, null)
    expect(advisor.isRunning()).toBe(false)
  })
})

describe('语音固定 WAV 资源', () => {
  it('发行资源中的语音提醒音效是有效 WAV 文件', () => {
    const assetsDir = path.join(process.cwd(), 'public', 'agents', 'assets')
    for (const file of ['build_complete.wav', 'unit_produced.wav', 'enemy_damage.wav', 'enemy_spotted.wav']) {
      const bytes = fs.readFileSync(path.join(assetsDir, file))
      expect(bytes.length, `${file} 不能是空文件`).toBeGreaterThan(44)
      expect(bytes.toString('ascii', 0, 4), `${file} 缺少 RIFF 标记`).toBe('RIFF')
      expect(bytes.toString('ascii', 8, 12), `${file} 缺少 WAVE 标记`).toBe('WAVE')
    }
  })
})
