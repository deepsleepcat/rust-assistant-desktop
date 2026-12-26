import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AiChatParams } from '../src/types/ai'
import type { RpcCommand, RpcExtensionUiResponse, RpcFrame, RpcPromptResultFrame, RpcResponseFrame, RpcToolResult } from '../electron/ohMyPiProtocol'

interface FakeRpc {
  onFrame?: (frame: RpcFrame) => void
  commands: RpcCommand[]
  prompts: string[]
  results: Array<{ id: string; result: RpcToolResult; isError: boolean }>
  uiResponses: Array<{ type: 'extension_ui_response'; id: string; cancelled: true }>
  resolvePrompt?: (frame: RpcPromptResultFrame) => void
  close: ReturnType<typeof vi.fn>
}

const captured: FakeRpc = { commands: [], prompts: [], results: [], uiResponses: [], close: vi.fn() }

vi.mock('../electron/ohMyPi', () => ({
  startOhMyPiRpc: (_config: unknown, _root: string, onFrame: (frame: RpcFrame) => void) => {
    captured.onFrame = onFrame
    return {
      ready: Promise.resolve({ type: 'ready', protocolVersion: 1 }),
      request: async (command: RpcCommand): Promise<RpcResponseFrame> => {
        captured.commands.push(command)
        return { type: 'response', id: command.id, command: command.type, success: true }
      },
      prompt: (message: string): Promise<RpcPromptResultFrame> => {
        captured.prompts.push(message)
        return new Promise((resolve) => { captured.resolvePrompt = resolve })
      },
      sendHostToolResult: (id: string, result: RpcToolResult, isError = false) => captured.results.push({ id, result, isError }),
      sendExtensionUiResponse: (response: RpcExtensionUiResponse) => captured.uiResponses.push(response),
      abort: async () => undefined,
      close: captured.close,
    }
  },
}))

import { streamAgent } from '../electron/ai'

let root: string
let send: ReturnType<typeof vi.fn>

const webContents = (): { isDestroyed: () => boolean; send: ReturnType<typeof vi.fn> } => ({ isDestroyed: () => false, send })

const params: AiChatParams = {
  provider: 'deepseek',
  model: 'deepseek-v4-flash',
  systemPrompt: 'test system prompt',
  messages: [{ role: 'user', content: 'hi' }],
}
const config = { apiKey: 'fake', model: 'deepseek-v4-flash' }

interface ApprovalReq {
  type: string
  id?: string
  tool?: string
  name?: string
  path?: string
  contentPreview?: string
  contentLength?: number
  diff?: unknown
  newFile?: boolean
  ok?: boolean
  snapshotId?: string
  snapshotSkipped?: boolean
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  throw new Error('测试等待条件超时')
}

async function startStream(): Promise<{
  toolCall: (toolName: string, toolCallId: string, args: unknown) => Promise<void>
  approve: (approved: boolean) => Promise<void>
  finish: () => Promise<void>
  events: () => ApprovalReq[]
}> {
  send = vi.fn()
  captured.commands = []
  captured.prompts = []
  captured.results = []
  captured.uiResponses = []
  captured.onFrame = undefined
  captured.resolvePrompt = undefined
  captured.close = vi.fn()
  const resolvers = new Map<string, (response: { id: string; approved: boolean }) => void>()
  const cancelled = { current: false }
  const streamPromise = streamAgent(
    webContents() as never,
    'chan',
    params,
    config,
    root,
    (id, resolve) => {
      resolvers.set(id, resolve)
      return () => resolvers.delete(id)
    },
    cancelled,
  )
  await waitFor(() => captured.resolvePrompt !== undefined)
  return {
    toolCall: async (toolName, toolCallId, args) => {
      const count = captured.results.length
      captured.onFrame?.({ type: 'host_tool_call', id: `host-${toolCallId}`, toolCallId, toolName, arguments: args })
      await waitFor(() => captured.results.length > count)
    },
    approve: async (approved) => {
      await waitFor(() => resolvers.size > 0)
      const [id, resolve] = [...resolvers.entries()].at(-1)!
      resolve({ id, approved })
    },
    finish: async () => {
      captured.resolvePrompt?.({ type: 'prompt_result', id: 'prompt-test', agentInvoked: true, status: 'completed' })
      await streamPromise
    },
    events: () => send.mock.calls.map((call) => call[1] as ApprovalReq),
  }
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'stream-agent-'))
})

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true })
})

describe('oh-my-pi RPC 审批链路', () => {
  it('启动时只注册项目工具与 DeepSeek 模型', async () => {
    const { finish } = await startStream()
    expect(captured.commands.map((command) => command.type)).toEqual(['set_host_tools', 'set_model'])
    const tools = captured.commands[0]
    expect(tools.type).toBe('set_host_tools')
    if (tools.type === 'set_host_tools') expect(tools.tools.map((tool) => tool.name)).toContain('applyDiff')
    const model = captured.commands[1]
    expect(model).toMatchObject({ type: 'set_model', provider: 'deepseek', modelId: 'deepseek-v4-flash' })
    await finish()
  })

  it('applyDiff：审批前预览补丁后的完整内容，批准后由 Electron 落盘', async () => {
    await fs.writeFile(path.join(root, 'unit.ini'), '[core]\nname = "a"\nmaxHp = 100\n', 'utf8')
    const stream = await startStream()
    const diff = '@@ -2,2 +2,2 @@\n name = "a"\n-maxHp = 100\n+maxHp = 999\n'
    const call = stream.toolCall('applyDiff', 't1', { path: 'unit.ini', diff })
    await waitFor(() => stream.events().some((event) => event.type === 'approval_request'))
    const approval = stream.events().find((event) => event.type === 'approval_request')
    expect(approval?.path).toBe('unit.ini')
    expect(approval?.tool).toBe('applyDiff')
    expect(approval?.contentPreview).toContain('maxHp = 999')
    expect(approval?.diff).not.toBeNull()
    await stream.approve(true)
    await call
    expect(await fs.readFile(path.join(root, 'unit.ini'), 'utf8')).toContain('maxHp = 999')
    expect(stream.events().some((event) => event.type === 'tool_start' && event.name === 'applyDiff')).toBe(false)
    captured.onFrame?.({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'applyDiff', args: { path: 'unit.ini' } })
    captured.onFrame?.({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'applyDiff', result: { content: [{ type: 'text', text: '已应用补丁' }] } })
    const toolEnd = stream.events().find((event) => event.type === 'tool_end')
    expect(toolEnd).toMatchObject({ name: 'applyDiff', path: 'unit.ini', ok: true })
    expect(toolEnd?.snapshotId || toolEnd?.snapshotSkipped).toBeTruthy()
    await stream.finish()
  }, 10_000)

  it('applyDiff：上下文不匹配不弹审批，也不修改文件', async () => {
    await fs.writeFile(path.join(root, 'unit.ini'), '[core]\nname = "a"\n', 'utf8')
    const stream = await startStream()
    await stream.toolCall('applyDiff', 't1', { path: 'unit.ini', diff: '@@ -1,2 +1,2 @@\n xxxx\n name = "a"\n' })
    expect(stream.events().some((event) => event.type === 'approval_request')).toBe(false)
    expect(captured.results[0]?.isError).toBe(true)
    expect(captured.results[0]?.result.content[0].text).toContain('上下文不匹配')
    expect(await fs.readFile(path.join(root, 'unit.ini'), 'utf8')).toBe('[core]\nname = "a"\n')
    await stream.finish()
  })

  it('applyDiff：目标文件不存在时直接回传失败，不弹审批', async () => {
    const stream = await startStream()
    await stream.toolCall('applyDiff', 't1', { path: 'missing.ini', diff: '@@ -1,1 +1,1 @@\n-a\n+b\n' })
    expect(stream.events().some((event) => event.type === 'approval_request')).toBe(false)
    expect(captured.results[0]?.result.content[0].text).toContain('目标文件不存在')
    await stream.finish()
  })

  it('writeFile：拒绝审批后不调用项目写工具', async () => {
    const stream = await startStream()
    const call = stream.toolCall('writeFile', 'w1', { path: 'new.ini', content: '[core]\nname = "n"\n' })
    await waitFor(() => stream.events().some((event) => event.type === 'approval_request'))
    expect(stream.events().find((event) => event.type === 'approval_request')).toMatchObject({ tool: 'writeFile', path: 'new.ini', newFile: true })
    await stream.approve(false)
    await call
    expect(await fs.stat(path.join(root, 'new.ini')).catch(() => null)).toBeNull()
    expect(captured.results[0]?.isError).toBe(true)
    await stream.finish()
  })

  it('流式文本与工具事件映射到现有 UI 事件', async () => {
    const stream = await startStream()
    captured.onFrame?.({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hello' } })
    captured.onFrame?.({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'thinking' } })
    captured.onFrame?.({ type: 'tool_execution_start', toolCallId: 'lsp1', toolName: 'lsp', args: { action: 'definition' } })
    expect(stream.events()).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'delta', text: 'hello' }),
      expect.objectContaining({ type: 'reasoning', text: 'thinking' }),
      expect.objectContaining({ type: 'tool_start', name: 'lsp' }),
    ]))
    await stream.finish()
  })
})
