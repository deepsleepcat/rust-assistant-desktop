/**
 * Electron AI service. The oh-my-pi RPC process owns model inference and LSP;
 * Electron owns credentials, project tools, approval, and file history.
 */
import type { WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import type { AiCheckResult, AiApprovalResponse, AiChatParams, AiProviderType, AiStreamEvent } from '../src/types/ai'
import type { DiffLine } from '../src/types/diff'
import { diffLinesWithStats } from './diff'
import { clearSnapshotInfo, createRustAgentTools, resolveAgentPath, takeSnapshotInfo, type SnapshotInfo } from './rustAgentTools'
import { MAX_HUNKS, MAX_TARGET_BYTES, applyUnifiedDiff, parseUnifiedDiff } from './applyDiff'
import { cleanupOhMyPiRuntime, createOhMyPiRuntime, inspectOhMyPiLsp, resolveOhMyPiDependencies, startOhMyPiRpc, type OhMyPiRuntime } from './ohMyPi'
import type { DeepSeekConfig, OhMyPiLspServer, RpcHostToolCallFrame, RpcToolResult } from './ohMyPiProtocol'

const MODEL_MIGRATION: Record<string, string> = {
  'deepseek-chat': 'deepseek-v4-flash',
  'deepseek-reasoner': 'deepseek-v4-pro',
}

function deepSeekModelId(model: string): string {
  return MODEL_MIGRATION[model] ?? model ?? 'deepseek-v4-flash'
}

/** DeepSeek health check through the same oh-my-pi RPC path as chat. */
export async function checkDeepSeek(config: DeepSeekConfig): Promise<AiCheckResult> {
  if (!config.apiKey) return { ok: false, message: '未配置 DeepSeek API Key，请在设置中填写' }
  const text: string[] = []
  const rpc = startOhMyPiRpc(config, process.cwd(), (frame) => {
    if (frame.type !== 'message_update') return
    const event = frame.assistantMessageEvent
    if (event?.type === 'text_delta') text.push(event.delta ?? '')
  }, 'Reply with exactly: OK', false)
  try {
    await rpc.ready
    await rpc.request({ id: randomUUID(), type: 'set_model', provider: 'deepseek', modelId: deepSeekModelId(config.model) })
    await rpc.prompt('ping')
    return { ok: true, message: text.join('').trim() || '连接成功' }
  } catch (err) {
    return { ok: false, message: toFriendlyError(err) }
  } finally {
    rpc.close()
  }
}

export async function streamAgent(
  webContents: WebContents,
  channel: string,
  params: AiChatParams,
  config: DeepSeekConfig,
  projectRoot: string,
  approvalResolver: (id: string, resolve: (response: AiApprovalResponse) => void) => () => void,
  cancelled: { current: boolean; abort?: () => void },
  feedback?: { wait: (timeoutMs: number) => Promise<string | null> },
  lspApprovalResolver?: (id: string, resolve: (approved: boolean) => void) => () => void,
): Promise<void> {
  const emit = (event: AiStreamEvent) => {
    if (cancelled.current) return
    if (!webContents.isDestroyed()) webContents.send(channel, event)
  }
  const writePaths = new Map<string, string>()
  const snapshots = new Map<string, SnapshotInfo>()
  let writeHappened = false
  let agentError: string | null = null
  let hostToolQueue = Promise.resolve()
  let rpc: ReturnType<typeof startOhMyPiRpc> | undefined
  let runtime: OhMyPiRuntime | undefined
  const toolAbort = new AbortController()
  try {
    const tools = createRustAgentTools(projectRoot, snapshots)
    const toolMap = new Map(tools.map((tool) => [tool.name, tool]))
    let approvedLsp: OhMyPiLspServer[] = []
    let lspDefaultServerNames: string[] = []
    if (lspApprovalResolver) {
      runtime = createOhMyPiRuntime()
      const inspection = inspectOhMyPiLsp(projectRoot, resolveOhMyPiDependencies())
      const activeUnresolved = inspection.unresolved.filter((server) => server.active)
      if (activeUnresolved.length > 0) {
        throw new Error(`语言服务配置无法解析：${activeUnresolved.map((server) => `${server.name}（${server.command}）`).join('、')}`)
      }
      lspDefaultServerNames = inspection.defaultServerNames
      approvedLsp = inspection.servers
      if (approvedLsp.length > 0) {
        const id = randomUUID()
        const requestServers = approvedLsp.map((server) => ({
          name: server.name,
          programPath: server.resolvedCommand,
          args: server.args,
          resolvedCommand: server.resolvedCommand,
          resolvedArgs: server.args,
          launcherPath: runtime!.executable,
          launcherArgs: [runtime!.launcherPath, server.resolvedCommand, ...server.args],
          cwd: projectRoot,
          sourceFiles: server.sourceFiles,
          active: server.active,
        }))
        emit({
          type: 'lsp_approval_request',
          id,
          projectRoot,
          servers: requestServers,
          risk: '语言服务不是沙箱，可能读取项目文件、访问网络并运行项目相关检查。这里只允许本次 AI 请求使用已解析的程序。',
        })
        const allowed = await new Promise<boolean>((resolve) => {
          let settled = false
          const finish = (value: boolean) => {
            if (settled) return
            settled = true
            if (timer) clearTimeout(timer)
            resolve(value)
          }
          let clearApproval: () => void = () => undefined
          const timer = setTimeout(() => {
            if (!webContents.isDestroyed()) webContents.send(channel, { type: 'lsp_approval_expired', id })
            clearApproval()
            finish(false)
          }, 120_000)
          clearApproval = lspApprovalResolver(id, finish)
        })
        if (!allowed) throw new Error('用户拒绝启动语言服务，本次 AI 请求已停止')
      }
    }
    rpc = startOhMyPiRpc(config, projectRoot, (frame) => {
      if (frame.type === 'message_update') {
        const event = frame.assistantMessageEvent
        if (event?.type === 'text_delta') emit({ type: 'delta', text: event.delta ?? '' })
        if (event?.type === 'thinking_delta') emit({ type: 'reasoning', text: event.delta ?? '' })
      }
      if (frame.type === 'tool_execution_start') {
        emit({ type: 'tool_start', name: frame.toolName, args: frame.args ?? {} })
      }
      if (frame.type === 'tool_execution_end') {
        const summary = frame.isError ? '执行失败' : (frame.result?.content?.[0]?.text ?? '完成').slice(0, 120)
        const isWrite = frame.toolName === 'writeFile' || frame.toolName === 'applyDiff'
        const path = isWrite ? writePaths.get(frame.toolCallId) : undefined
        if (isWrite) writePaths.delete(frame.toolCallId)
        const snapshot = isWrite ? takeSnapshotInfo(snapshots, frame.toolCallId) : null
        emit({
          type: 'tool_end',
          name: frame.toolName,
          ok: !frame.isError,
          summary,
          ...(path ? { path } : {}),
          ...(snapshot?.id ? { snapshotId: snapshot.id } : {}),
          ...(snapshot ? { snapshotSkipped: snapshot.skipped } : {}),
        })
      }
      if (frame.type === 'notice' || frame.type === 'error') {
        agentError = frame.message
      }
      if (frame.type === 'extension_ui_request') {
        rpc?.sendExtensionUiResponse({ type: 'extension_ui_response', id: frame.id, cancelled: true })
        if (frame.approval) agentError = 'LSP 写操作已被禁用，请使用经过 Electron 审批的项目写入工具'
      }
      if (frame.type === 'host_tool_call') {
        const call = frame as RpcHostToolCallFrame
        hostToolQueue = hostToolQueue.then(async () => {
          if (cancelled.current) {
            rpc?.sendHostToolResult(call.id, { content: [{ type: 'text', text: '此请求已取消' }] }, true)
            return
          }
          const tool = toolMap.get(call.toolName)
          if (!tool) {
            rpc?.sendHostToolResult(call.id, { content: [{ type: 'text', text: '未知的项目工具' }] }, true)
            return
          }
          try {
            if (tool.name === 'writeFile' || tool.name === 'applyDiff') {
              const allowed = await approveWrite(tool.name, call.toolCallId, call.arguments, projectRoot, writePaths, approvalResolver, emit, webContents, channel, cancelled)
              if (!allowed) throw new Error('用户拒绝了此修改，请调整方案或询问用户')
              writeHappened = true
            }
            const result = await tool.execute(call.toolCallId, call.arguments, toolAbort.signal)
            rpc?.sendHostToolResult(call.id, result as RpcToolResult)
          } catch (err) {
            rpc?.sendHostToolResult(call.id, { content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }] }, true)
          }
        }).catch((err: unknown) => {
          agentError = err instanceof Error ? err.message : String(err)
        })
      }
    }, params.systemPrompt, true, approvedLsp, lspDefaultServerNames, runtime)
    cancelled.abort = () => {
      toolAbort.abort()
      void rpc?.abort().catch(() => undefined)
    }
    await rpc.ready
    await rpc.request({
      id: randomUUID(),
      type: 'set_host_tools',
      tools: tools.map(({ name, label, description, parameters }) => ({ name, label, description, parameters })),
    })
    await rpc.request({ id: randomUUID(), type: 'set_model', provider: 'deepseek', modelId: deepSeekModelId(config.model) })
    emit({ type: 'start' })
    await rpc.prompt(buildPrompt(params))
    await hostToolQueue
    if (writeHappened && feedback && !cancelled.current && !agentError) {
      const feedbackText = await feedback.wait(10_000)
      if (feedbackText && feedbackText.trim() && !cancelled.current) {
        await rpc.prompt(feedbackText)
        await hostToolQueue
      }
    }
    if (agentError) emit({ type: 'error', message: toFriendlyError(agentError) })
    else emit({ type: 'done', fullText: '' })
  } catch (err) {
    emit({ type: 'error', message: toFriendlyError(err) })
  } finally {
    toolAbort.abort()
    rpc?.close()
    if (runtime) cleanupOhMyPiRuntime(runtime)
    clearSnapshotInfo(snapshots)
    writePaths.clear()
  }
}

async function approveWrite(
  toolName: 'writeFile' | 'applyDiff',
  toolCallId: string,
  input: unknown,
  projectRoot: string,
  writePaths: Map<string, string>,
  approvalResolver: (id: string, resolve: (response: AiApprovalResponse) => void) => () => void,
  emit: (event: AiStreamEvent) => void,
  webContents: WebContents,
  channel: string,
  cancelled: { current: boolean },
): Promise<boolean> {
  if (cancelled.current) return false
  const args = (input ?? {}) as { path?: string; content?: string; diff?: string }
  const id = toolCallId || randomUUID()
  if (args.path) writePaths.set(toolCallId, args.path)
  let full: string
  if (toolName === 'writeFile') {
    full = String(args.content ?? '')
  } else {
    try {
      const file = await resolveAgentPath(projectRoot, args.path ?? '')
      const stat = await fs.stat(file).catch(() => null)
      if (!stat?.isFile()) throw new Error('目标文件不存在：applyDiff 只能修改已有文件')
      if (stat.size > MAX_TARGET_BYTES) throw new Error('目标文件过大（超过 64MB 上限）')
      const hunks = parseUnifiedDiff(String(args.diff ?? ''))
      if (hunks.length > MAX_HUNKS) throw new Error(`diff 片段过多（超过 ${MAX_HUNKS} 个上限）`)
      const buffer = await fs.readFile(file)
      const hasBom = buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf
      const applied = applyUnifiedDiff(hasBom ? buffer.subarray(3).toString('utf8') : buffer.toString('utf8'), hunks)
      if (!applied.ok) throw new Error(applied.error)
      full = applied.text
    } catch (err) {
      throw new Error(`applyDiff 无法应用补丁：${err instanceof Error ? err.message : String(err)}`, { cause: err })
    }
  }
  const preview = full.slice(0, 2000)
  let diff: DiffLine[] | null = null
  let diffSummary: { added: number; deleted: number } | null = null
  let oldExists = false
  let newFile = false
  if (args.path) {
    try {
      const file = await resolveAgentPath(projectRoot, args.path)
      const stat = await fs.stat(file).catch(() => null)
      if (stat?.isFile() && stat.size <= 2 * 1024 * 1024) {
        const buffer = await fs.readFile(file)
        const hasBom = buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf
        oldExists = true
        const result = diffLinesWithStats(hasBom ? buffer.subarray(3).toString('utf8') : buffer.toString('utf8'), full)
        diff = result.lines
        diffSummary = result.summary
      } else if (!stat) {
        newFile = true
      }
    } catch {
      diff = null
    }
  }
  emit({ type: 'approval_request', id, tool: toolName, path: args.path ?? '?', contentPreview: preview, contentLength: full.length, diff, diffSummary, oldExists, newFile })
  const response = await new Promise<AiApprovalResponse>((resolve) => {
    let settled = false
    const finish = (approved: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ id, approved })
    }
    const clearApproval = approvalResolver(id, (value) => finish(value.approved))
    const timer = setTimeout(() => {
      if (!webContents.isDestroyed()) webContents.send(channel, { type: 'approval_expired', id })
      clearApproval()
      finish(false)
    }, 120_000)
  })
  return response.approved
}

function buildPrompt(params: AiChatParams): string {
  const previous = params.messages.slice(0, -1)
  const current = params.messages[params.messages.length - 1]?.content ?? ''
  if (previous.length === 0) return current
  const history = previous.map((message) => `${message.role === 'assistant' ? '助手' : '用户'}：\n${message.content}`).join('\n\n')
  return `以下是此前对话记录，仅供理解上下文：\n<conversation_history>\n${history}\n</conversation_history>\n\n本轮用户消息：\n${current}`
}

export function checkCommunity(config: { endpoint: string; token: string }): AiCheckResult {
  if (!config.endpoint || !config.token) return { ok: false, message: '社区 AI 服务即将上线（内部预留）' }
  return { ok: false, message: '社区 AI 服务即将上线' }
}

export function communityInfo(): { type: AiProviderType; name: string; available: boolean; models: string[] } {
  return { type: 'community', name: '社区后端', available: false, models: [] }
}

function toFriendlyError(err: unknown): string {
  let message = err instanceof Error ? err.message : String(err)
  message = message.replace(/sk-[A-Za-z0-9_-]{8,}/g, (value) => `sk-***${value.slice(-4)}`)
  if (/401|invalid api key|authentication/i.test(message)) return 'API Key 无效，请在设置中检查'
  if (/402|insufficient|quota|balance/i.test(message)) return '额度不足或余额耗尽，请检查账户'
  if (/timeout|ETIMEDOUT|ECONNREFUSED|fetch failed/i.test(message)) return '网络连接失败，请检查网络'
  if (/429|rate limit/i.test(message)) return '请求过于频繁，请稍后再试'
  return message
}
