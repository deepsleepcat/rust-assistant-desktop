import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import { COMMUNITY_MODEL_ALIAS, COMMUNITY_MODEL_PROVIDER } from './ohMyPiProtocol'
import type {
  CommunityModelRuntime,
  OhMyPiRpc,
  RpcCommand,
  RpcFrame,
  RpcPromptResultFrame,
  RpcReadyFrame,
  RpcResponseFrame,
  RpcExtensionUiResponse,
  RpcToolResult,
  OhMyPiLspInspection,
  OhMyPiLspServer,
} from './ohMyPiProtocol'

interface PendingRequest {
  command: string
  resolve: (response: RpcResponseFrame) => void
  reject: (error: Error) => void
}

const LSP_WRAPPER_SOURCE = `import { spawn } from 'node:child_process'

const [command, ...args] = process.argv.slice(2)
if (!command) process.exit(64)
const env = { ...process.env }
delete env.DEEPSEEK_API_KEY
const child = spawn(command, args, { env, stdio: 'inherit', windowsHide: true })
child.once('error', (error) => {
  process.stderr.write(String(error))
  process.exitCode = 1
})
child.once('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal)
  else process.exitCode = code ?? 1
})
`

export function resolveOhMyPiDependencies(): string {
  const unpacked = process.resourcesPath ? path.join(process.resourcesPath, 'app.asar.unpacked', 'node_modules') : ''
  return unpacked && fs.existsSync(unpacked) ? unpacked : path.resolve(__dirname, '../../node_modules')
}

function helperJson<T>(executable: string, helper: string, packageRoot: string, args: string[], env: NodeJS.ProcessEnv): T {
  const result = spawnSync(executable, ['--no-env-file', helper, '--package-root', packageRoot, ...args], {
    cwd: packageRoot,
    env,
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  })
  if (result.error || result.status !== 0) {
    throw new Error(`oh-my-pi 安全辅助进程失败：${result.error?.message ?? result.stderr?.trim() ?? `退出码 ${result.status}`}`)
  }
  for (const line of String(result.stdout ?? '').split(/\r?\n/).reverse()) {
    if (!line.trim()) continue
    try {
      return JSON.parse(line) as T
    } catch {
      continue
    }
  }
  throw new Error('oh-my-pi 安全辅助进程返回了无效数据')
}

function isolatedEnvironment(configDir: string, agentDir: string): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.DEEPSEEK_API_KEY
  delete env.PI_PROFILE
  env.NO_PROXY = '127.0.0.1'
  env.no_proxy = env.NO_PROXY
  env.HOME = configDir
  env.USERPROFILE = configDir
  env.PI_CONFIG_DIR = '.omp-isolated'
  env.PI_CODING_AGENT_DIR = agentDir
  return env
}

export function inspectOhMyPiLsp(projectRoot: string, dependencies: string): OhMyPiLspInspection {
  const executable = path.join(dependencies, 'bun', 'bin', process.platform === 'win32' ? 'bun.exe' : 'bun')
  const helper = path.join(__dirname, 'ohMyPiLspProbe.js')
  const packageRoot = path.join(dependencies, '@oh-my-pi', 'pi-coding-agent')
  const env = { ...process.env }
  delete env.DEEPSEEK_API_KEY
  return helperJson<OhMyPiLspInspection>(executable, helper, packageRoot, ['--cwd', projectRoot], env)
}

function writeExplicitLspConfig(agentDir: string, executable: string, configDir: string, approved: OhMyPiLspServer[], defaultServerNames: string[]): void {
  const wrapper = path.join(configDir, 'lsp-env-guard.mjs')
  fs.writeFileSync(wrapper, LSP_WRAPPER_SOURCE, { encoding: 'utf8', mode: 0o700 })
  const disabledNames = new Set(defaultServerNames)
  const servers: Record<string, Record<string, unknown>> = {}
  for (const name of disabledNames) {
    servers[name] = {
      command: executable,
      args: [wrapper, '__ohmytx_disabled__'],
      fileTypes: ['*'],
      rootMarkers: ['__ohmytx_never__'],
      disabled: true,
    }
  }
  for (const server of approved) {
    const config: Record<string, unknown> = {
      command: executable,
      args: [wrapper, server.resolvedCommand, ...server.args],
      fileTypes: server.fileTypes,
      rootMarkers: server.rootMarkers,
      disabled: false,
    }
    for (const key of ['languageId', 'initOptions', 'settings', 'warmupTimeoutMs', 'workspaceReadyTimings', 'capabilities', 'isLinter', 'watchFiles']) {
      const value = (server as unknown as Record<string, unknown>)[key]
      if (value !== undefined) config[key] = value
    }
    servers[server.name] = config
  }
  fs.writeFileSync(path.join(agentDir, 'lsp.json'), JSON.stringify({ servers }, null, 2), { encoding: 'utf8', mode: 0o600 })
}

function killProcessTree(child: ReturnType<typeof spawn>): void {
  if (process.platform === 'win32' && child.pid) {
    const killed = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    if (killed.status === 0) return
  }
  child.kill()
}

export interface OhMyPiRuntime {
  configDir: string
  agentDir: string
  executable: string
  packageRoot: string
  launcherPath: string
  cleanupOnExit: () => void
}

export function createOhMyPiRuntime(): OhMyPiRuntime {
  const dependencies = resolveOhMyPiDependencies()
  const executable = path.join(dependencies, 'bun', 'bin', process.platform === 'win32' ? 'bun.exe' : 'bun')
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-assistant-omp-'))
  const agentDir = path.join(configDir, 'agent')
  fs.mkdirSync(agentDir, { recursive: true })
  const wrapper = path.join(configDir, 'lsp-env-guard.mjs')
  fs.writeFileSync(wrapper, LSP_WRAPPER_SOURCE, { encoding: 'utf8', mode: 0o700 })
  const cleanupOnExit = () => {
    try {
      fs.rmSync(configDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    } catch {
      console.warn('无法清理 oh-my-pi 临时配置目录')
    }
  }
  process.once('exit', cleanupOnExit)
  return {
    configDir,
    agentDir,
    executable,
    packageRoot: path.join(dependencies, '@oh-my-pi', 'pi-coding-agent'),
    launcherPath: wrapper,
    cleanupOnExit,
  }
}

export function cleanupOhMyPiRuntime(runtime: OhMyPiRuntime): void {
  process.removeListener('exit', runtime.cleanupOnExit)
  runtime.cleanupOnExit()
}

export function startOhMyPiRpc(
  config: CommunityModelRuntime,
  projectRoot: string,
  onFrame: (frame: RpcFrame) => void,
  systemPrompt?: string,
  enableLsp = true,
  approvedLsp: OhMyPiLspServer[] = [],
  lspDefaultServerNames: string[] = [],
  runtime?: OhMyPiRuntime,
): OhMyPiRpc {
  const currentRuntime = runtime ?? createOhMyPiRuntime()
  const { configDir, agentDir, executable, packageRoot } = currentRuntime
  const entry = path.join(packageRoot, 'dist', 'cli.js')
  const configFile = path.join(configDir, 'settings.yaml')
  fs.writeFileSync(configFile, 'lsp.projectConfig: false\nlsp.localBinaries: false\nlsp.workspaceDiagnostics: false\nlsp.shared: false\nretry.modelFallback: false\n', { encoding: 'utf8', mode: 0o600 })
  if (enableLsp) writeExplicitLspConfig(agentDir, executable, configDir, approvedLsp, lspDefaultServerNames)
  fs.writeFileSync(path.join(agentDir, 'models.yml'), JSON.stringify({
    providers: {
      [COMMUNITY_MODEL_PROVIDER]: {
        baseUrl: config.baseUrl,
        api: 'openai-completions',
        apiKey: config.capability,
        models: [{
          id: COMMUNITY_MODEL_ALIAS,
          name: 'Community model',
          supportsTools: true,
          reasoning: config.model.reasoning,
          contextWindow: config.model.contextWindow,
          maxTokens: config.model.maxTokens,
        }],
      },
    },
  }), { encoding: 'utf8', mode: 0o600 })
  const args = ['--no-env-file', entry, '--mode', 'rpc', '--no-session', '--no-extensions', '--no-skills', '--no-rules', '--no-context-files', '--config', configFile, '--cwd', projectRoot,
    '--provider', COMMUNITY_MODEL_PROVIDER, '--model', COMMUNITY_MODEL_ALIAS, '--models', `${COMMUNITY_MODEL_PROVIDER}/${COMMUNITY_MODEL_ALIAS}`]
  if (enableLsp) args.push('--tools', 'lsp', '--approval-mode', 'write')
  else args.push('--no-tools')
  if (systemPrompt) args.push('--system-prompt', systemPrompt)
  const childEnv = isolatedEnvironment(configDir, agentDir)
  const child = spawn(executable, args, {
    cwd: projectRoot,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  let stopped = false
  let readyResolve: (frame: RpcReadyFrame) => void = () => undefined
  let readyReject: (error: Error) => void = () => undefined
  let promptResolve: ((frame: RpcPromptResultFrame) => void) | undefined
  let promptReject: ((error: Error) => void) | undefined
  const requests = new Map<string, PendingRequest>()
  const ready = new Promise<RpcReadyFrame>((resolve, reject) => {
    readyResolve = resolve
    readyReject = reject
  })

  function close(error = new Error('oh-my-pi 请求已停止')): void {
    if (stopped) return
    stopped = true
    readyReject(error)
    for (const request of requests.values()) request.reject(error)
    requests.clear()
    promptReject?.(error)
    promptResolve = undefined
    promptReject = undefined
    lines.close()
    child.stdin.destroy()
    killProcessTree(child)
  }

  function sendFrame(frame: RpcCommand | RpcExtensionUiResponse): void {
    if (stopped) throw new Error('oh-my-pi 引擎已关闭')
    child.stdin.write(`${JSON.stringify(frame)}\n`)
  }

  function send(command: RpcCommand): void {
    sendFrame(command)
  }

  child.once('error', () => close(new Error('无法启动 oh-my-pi 引擎，请重新安装应用或重新构建')))
  child.once('exit', (code) => close(new Error(`oh-my-pi 引擎意外退出（${code ?? '已中断'}）`)))
  child.once('close', () => cleanupOhMyPiRuntime(currentRuntime))
  child.stdin.on('error', () => close(new Error('oh-my-pi 引擎连接已关闭')))
  lines.on('line', (line) => {
    if (stopped) return
    let frame: RpcFrame
    try {
      frame = JSON.parse(line) as RpcFrame
    } catch {
      close(new Error('oh-my-pi 引擎返回了无效数据'))
      return
    }
    if (frame.type === 'ready') {
      readyResolve(frame)
      return
    }
    if (frame.type === 'response' && frame.id) {
      const pending = requests.get(frame.id)
      if (pending) {
        requests.delete(frame.id)
        if (frame.success) pending.resolve(frame)
        else pending.reject(new Error(frame.error ?? `oh-my-pi 命令失败：${pending.command}`))
        return
      }
    }
    if (frame.type === 'prompt_result' && frame.id) {
      if (frame.status === 'completed' || frame.status === 'yielded') promptResolve?.(frame)
      else promptReject?.(new Error(frame.status === 'error' ? '社区模型未能完成回复，请稍后重试' : '社区模型回复已中断'))
      promptResolve = undefined
      promptReject = undefined
    }
    onFrame(frame)
  })

  function request(command: RpcCommand): Promise<RpcResponseFrame> {
    if (stopped) return Promise.reject(new Error('oh-my-pi 引擎已关闭'))
    return new Promise((resolve, reject) => {
      requests.set(command.id, { command: command.type, resolve, reject })
      try {
        send(command)
      } catch (error) {
        requests.delete(command.id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  return {
    ready,
    request,
    prompt: async (message) => {
      if (promptResolve) throw new Error('oh-my-pi 当前已有对话正在运行')
      const id = randomUUID()
      return new Promise((resolve, reject) => {
        promptResolve = resolve
        promptReject = reject
        void request({ id, type: 'prompt', message }).catch((error: unknown) => {
          promptResolve = undefined
          promptReject = undefined
          reject(error instanceof Error ? error : new Error(String(error)))
        })
      })
    },
    sendHostToolResult: (id: string, result: RpcToolResult, isError = false) => {
      send({ id, type: 'host_tool_result', result, ...(isError ? { isError: true } : {}) })
    },
    sendExtensionUiResponse: (response) => sendFrame(response),
    abort: async () => {
      await request({ id: randomUUID(), type: 'abort' })
    },
    close,
  }
}
