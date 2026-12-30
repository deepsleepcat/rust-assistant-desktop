import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { checkNewApiModel, openNewApiModel } from '../electron/communityAi'
import { PRODUCTION_COMMUNITY_ORIGIN } from '../electron/communityOrigin'
import { startOhMyPiRpc } from '../electron/ohMyPi'

const nativeFetch = globalThis.fetch
const model = { id: 'community/unit-model:latest', object: 'model', context_window: 32_768, max_tokens: 4096 }
const catalog = () => Response.json({ object: 'list', data: [model] })
const modelUrl = `${PRODUCTION_COMMUNITY_ORIGIN}/v1/models`
const chatUrl = `${PRODUCTION_COMMUNITY_ORIGIN}/v1/chat/completions`

function session(initial: string | null = 'test-community-session') {
  let credential = initial
  const auth = {
    isAvailable: () => true,
    hasCredential: async () => !!credential,
    saveCredential: async (next: string) => { credential = next },
    clearCredential: async () => { credential = null },
    withCredential: async <T>(apply: (value: string) => T | Promise<T>) => credential ? apply(credential) : null,
  }
  return { auth, replace: (next: string) => { credential = next } }
}

function withUpstream(impl: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const mock = vi.fn((input: URL, init: RequestInit) => impl(input.toString(), init))
  vi.stubGlobal('fetch', mock)
  return mock
}

function sendChat(config: Awaited<ReturnType<typeof openNewApiModel>>['config'], modelId = 'selected', capability = config.capability) {
  return nativeFetch(`${config.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${capability}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: modelId, stream: true, messages: [{ role: 'user', content: 'hello' }] }),
  })
}

function sse(...chunks: unknown[]): Response {
  return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n', {
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

const chunk = (delta: object, finish_reason: string | null = null) => ({
  id: 'test-stream', object: 'chat.completion.chunk', created: 123, model: model.id,
  choices: [{ index: 0, delta, finish_reason }],
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('New API 模型', () => {
  it('无密钥不触网', async () => {
    const upstream = withUpstream(catalog)
    const { auth } = session(null)
    await expect(checkNewApiModel(auth)).resolves.toEqual({ ok: false, message: '请在 AI 设置中保存 New API 的 API Key' })
    await expect(openNewApiModel(auth, new AbortController().signal)).rejects.toThrow('请在 AI 设置中保存 New API 的 API Key')
    expect(upstream).not.toHaveBeenCalled()
  })

  it('从固定的 New API 地址读取模型，不跟随重定向', async () => {
    vi.stubEnv('OHMYTX_COMMUNITY_ORIGIN', 'https://example.invalid')
    const upstream = withUpstream(catalog)
    await expect(checkNewApiModel(session().auth)).resolves.toMatchObject({ ok: true, model: model.id })
    expect(upstream.mock.calls[0]?.[0].toString()).toBe(modelUrl)
    expect(upstream.mock.calls[0]?.[1]).toMatchObject({ method: 'GET', redirect: 'error', headers: { Authorization: 'Bearer test-community-session' } })
  })

  it('对模型去重并允许选择第二个模型', async () => {
    withUpstream(() => Response.json({ data: [model, model, { id: 'second' }] }))
    await expect(checkNewApiModel(session().auth)).resolves.toMatchObject({ models: [model.id, 'second'] })
    const relay = await openNewApiModel(session().auth, new AbortController().signal, 'second')
    try {
      expect(relay.config.model.id).toBe('second')
    } finally {
      relay.close()
    }
  })

  it.each(['', 'a\nb', 'a\u0085b'])('拒绝空目录或无效模型 ID（%j）', async (id) => {
    withUpstream(() => Response.json({ data: id ? [{ id }] : [] }))
    await expect(checkNewApiModel(session().auth)).resolves.toMatchObject({ ok: false, message: expect.stringContaining(id ? '有效的模型 ID' : '空模型列表') })
  })

  it('接口未启用时不尝试旧模型接口', async () => {
    const upstream = withUpstream(() => new Response(null, { status: 404 }))
    await expect(checkNewApiModel(session().auth)).resolves.toMatchObject({ ok: false, message: 'New API 接口或所选模型不可用' })
    expect(upstream).toHaveBeenCalledTimes(1)
  })

  it('收到旧密钥的 401 时保留新密钥', async () => {
    const account = session()
    withUpstream(() => {
      account.replace('new-community-session')
      return new Response(null, { status: 401 })
    })
    await expect(checkNewApiModel(account.auth)).resolves.toMatchObject({ ok: false, message: 'New API 的 API Key 无效或已过期，请在 AI 设置中更换' })
    await expect(account.auth.withCredential(async (credential) => credential)).resolves.toBe('new-community-session')
  })

  it('只转发已分配模型的 SSE 请求，不跨账号计费', async () => {
    const account = session()
    let forwarded: RequestInit | undefined
    const upstream = withUpstream((url, init) => {
      if (url === modelUrl) return catalog()
      expect(url).toBe(chatUrl)
      forwarded = init
      return sse(chunk({ role: 'assistant', content: 'world' }, 'stop'))
    })
    const relay = await openNewApiModel(account.auth, new AbortController().signal)
    try {
      expect(JSON.stringify(relay.config)).not.toContain('test-community-session')
      expect((await sendChat(relay.config, 'other')).status).toBe(400)
      expect((await sendChat(relay.config, 'selected', 'wrong-capability')).status).toBe(403)
      expect(upstream).toHaveBeenCalledTimes(1)
      const result = await sendChat(relay.config)
      expect(result.status).toBe(200)
      expect(await result.text()).toContain('world')
      expect(forwarded).toMatchObject({ method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer test-community-session' } })
      expect(JSON.parse(String(forwarded?.body))).toMatchObject({ model: model.id, stream: true })
      account.replace('another-account')
      expect((await sendChat(relay.config)).status).toBe(401)
      expect(upstream).toHaveBeenCalledTimes(2)
    } finally {
      relay.close()
    }
  })

  it('停止本轮时同步取消上游请求', async () => {
    let signal: AbortSignal | null | undefined
    withUpstream((url, init) => {
      if (url === modelUrl) return catalog()
      signal = init.signal
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode('data: partial\n\n'))
      } }), { headers: { 'Content-Type': 'text/event-stream' } })
    })
    const abort = new AbortController()
    const relay = await openNewApiModel(session().auth, abort.signal)
    try {
      const response = await sendChat(relay.config)
      expect(response.status).toBe(200)
      abort.abort()
      expect(signal?.aborted).toBe(true)
      await expect(response.text()).rejects.toThrow()
    } finally {
      relay.close()
    }
  })
})

const smokeDependencies = process.env.OHMYTX_OMP_SMOKE_DIR
const smokeExecutable = process.env.OHMYTX_OMP_SMOKE_BUN
it.skipIf(!smokeDependencies || !smokeExecutable)('锁定版本的 oh-my-pi 通过 New API 转发执行真实的流式工具往返', async () => {
  let calls = 0
  withUpstream((url, init) => {
    if (url === modelUrl) return catalog()
    expect(url).toBe(chatUrl)
    const body = JSON.parse(String(init.body))
    expect(body.model).toBe(model.id)
    if (++calls === 1) {
      expect(body.tools.some((tool: {function: {name: string}}) => tool.function.name === 'readFixture')).toBe(true)
      return sse(chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'test-call', type: 'function', function: { name: 'readFixture', arguments: '{}' } }] }, 'tool_calls'))
    }
    expect(body.messages.some((message: {role: string; content: string}) => message.role === 'tool' && JSON.stringify(message.content).includes('fixture result'))).toBe(true)
    return sse(chunk({ role: 'assistant', content: 'fixture complete' }, 'stop'))
  })
  const relay = await openNewApiModel(session().auth, new AbortController().signal)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ohmytx-omp-smoke-'))
  const configDir = path.join(dir, 'config')
  const agentDir = path.join(configDir, 'agent')
  const projectRoot = path.join(dir, 'project')
  fs.mkdirSync(agentDir, { recursive: true })
  fs.mkdirSync(projectRoot)
  const messages: string[] = []
  let closed: () => void = () => undefined
  const close = new Promise<void>((resolve) => { closed = resolve })
  const rpc = startOhMyPiRpc(relay.config, projectRoot, (frame) => {
    if (frame.type === 'message_update' && frame.assistantMessageEvent?.type === 'text_delta') messages.push(frame.assistantMessageEvent.delta ?? '')
    if (frame.type === 'host_tool_call') rpc.sendHostToolResult(frame.id, { content: [{ type: 'text', text: 'fixture result' }] })
  }, undefined, false, [], [], {
    configDir, agentDir, executable: smokeExecutable!, packageRoot: path.join(smokeDependencies!, '@oh-my-pi', 'pi-coding-agent'), launcherPath: '', cleanupOnExit: closed,
  })
  try {
    await rpc.ready
    await rpc.request({ id: 'tools', type: 'set_host_tools', tools: [{ name: 'readFixture', label: 'Fixture', description: 'Read the fixture', parameters: { type: 'object', properties: {} } }] })
    await rpc.request({ id: 'model', type: 'set_model', provider: 'ohmytx-new-api', modelId: 'selected' })
    await expect(rpc.prompt('Read the fixture.')).resolves.toMatchObject({ status: 'completed' })
    expect(messages.join('')).toBe('fixture complete')
    expect(calls).toBe(2)
  } finally {
    rpc.close()
    relay.close()
    await close
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 })
  }
}, 30_000)
