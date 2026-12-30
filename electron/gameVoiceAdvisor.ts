import { execFile as nodeExecFile, spawn, type ChildProcess } from 'node:child_process'
import net from 'node:net'
import path from 'node:path'
import { promisify } from 'node:util'

const PROBE_PORT = 27830
const ATTACH_TIMEOUT_MS = 5000
const PROBE_READY_TIMEOUT_MS = 5000
const ATTACH_RETRY_COUNT = 5
const ATTACH_RETRY_DELAY_MS = 900

const execFile = promisify(nodeExecFile)

export interface GameVoiceAdvisorOptions {
  pid: number
  javaExe: string
  agentJar: string
  attachClass: string
  voiceClient: string
  voiceWorkingDirectory: string
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function probeIsListening(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: PROBE_PORT })
    let settled = false
    const finish = (listening: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(listening)
    }
    socket.setTimeout(500, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

async function waitForProbe(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await probeIsListening()) return true
    await delay(120)
  }
  return probeIsListening()
}

async function ensureProbe(options: GameVoiceAdvisorOptions): Promise<void> {
  if (await probeIsListening()) return

  let lastError: unknown = new Error('游戏探针尚未响应')
  for (let attempt = 0; attempt < ATTACH_RETRY_COUNT; attempt += 1) {
    if (await probeIsListening()) return
    try {
      await execFile(
        options.javaExe,
        ['-cp', path.dirname(options.attachClass), 'Attach', String(options.pid), options.agentJar, String(PROBE_PORT)],
        { timeout: ATTACH_TIMEOUT_MS, windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 },
      )
    } catch (error) {
      lastError = error
      if (attempt + 1 < ATTACH_RETRY_COUNT) await delay(ATTACH_RETRY_DELAY_MS)
      continue
    }

    // Attach 已成功后只等待端口，不重复加载 Agent，避免在同一 JVM 注册两份探针。
    if (await waitForProbe(PROBE_READY_TIMEOUT_MS)) return
    throw new Error('Java 探针已附加，但本机事件端口没有启动')
  }

  const detail = lastError instanceof Error ? lastError.message : String(lastError)
  throw new Error(`无法附加游戏语音探针：${detail}`)
}

export class GameVoiceAdvisor {
  private child: ChildProcess | null = null
  private starting: Promise<void> | null = null
  private generation = 0

  isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && this.child.signalCode === null
  }

  async start(options: GameVoiceAdvisorOptions): Promise<void> {
    if (this.isRunning()) return
    if (this.starting) return this.starting

    const generation = this.generation
    const pending = this.startInternal(options, generation)
    this.starting = pending
    try {
      await pending
    } finally {
      if (this.starting === pending) this.starting = null
    }
  }

  stop(): void {
    this.generation += 1
    this.starting = null
    const child = this.child
    this.child = null
    if (child && child.exitCode === null && child.signalCode === null) child.kill()
  }

  private async startInternal(options: GameVoiceAdvisorOptions, generation: number): Promise<void> {
    await ensureProbe(options)
    if (generation !== this.generation) return

    const child = spawn(options.voiceClient, ['--port', String(PROBE_PORT), '--interval-ms', '150', '--pack', 'gemini'], {
      cwd: options.voiceWorkingDirectory,
      detached: false,
      stdio: 'ignore',
      windowsHide: true,
    })
    this.child = child

    await new Promise<void>((resolve, reject) => {
      let spawned = false
      child.once('spawn', () => {
        spawned = true
        resolve()
      })
      child.once('error', (error) => {
        if (this.child === child) this.child = null
        if (!spawned) reject(error)
      })
      child.once('exit', (code, signal) => {
        if (this.child === child) this.child = null
        if (!spawned) reject(new Error(`语音客户端提前退出（${code ?? signal ?? '未知'}）`))
      })
    })
  }
}
