import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { pipeline } from 'node:stream/promises'
import type { AiCheckResult } from '../src/types/ai'
import type { SecureCredentials } from './secureCredentials'
import { PRODUCTION_COMMUNITY_ORIGIN } from './communityOrigin'
import { NEW_API_MODEL_ALIAS, type NewApiModel, type NewApiModelRuntime } from './ohMyPiProtocol'
import { communityFetch } from './communityFetch'

export const NEW_API_BASE_URL = `${PRODUCTION_COMMUNITY_ORIGIN}/v1`
const LOCAL_CHAT_PATH = '/v1/chat/completions'
const MISSING_KEY = '请在 AI 设置中保存 New API 的 API Key'
const UNREACHABLE = '无法连接 New API，请检查网络后重试'
const INVALID_MODEL_FORMAT = 'New API 的 /v1/models 响应格式不兼容，未找到标准的 data 模型列表'
const EMPTY_MODEL_LIST = 'New API 返回了空模型列表，请检查此 API Key 的模型分组和可用模型权限'
const INVALID_MODEL_ENTRIES = 'New API 返回了模型列表，但条目中没有有效的模型 ID'

class NewApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

async function readJson(body: AsyncIterable<Uint8Array>, limit: number, failure: NewApiError): Promise<unknown> {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of body) {
    size += chunk.byteLength
    if (size > limit) throw failure
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
  } catch {
    throw failure
  }
}

function limit(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

async function request(credential: string, route: '/models' | '/chat/completions', signal: AbortSignal, body?: string): Promise<Response> {
  let response: Response
  try {
    response = await communityFetch(`${NEW_API_BASE_URL}${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: `Bearer ${credential}`,
        Accept: body === undefined ? 'application/json' : 'text/event-stream',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body,
      redirect: 'error',
      signal,
    })
  } catch {
    throw new NewApiError(503, UNREACHABLE)
  }
  if (response.ok) return response
  void response.body?.cancel().catch(() => undefined)
  switch (response.status) {
    case 401: throw new NewApiError(401, 'New API 的 API Key 无效或已过期，请在 AI 设置中更换')
    case 402: throw new NewApiError(402, 'New API 额度不足，请检查账户余额')
    case 403: throw new NewApiError(403, '此 API Key 没有模型使用权限')
    case 404: throw new NewApiError(404, 'New API 接口或所选模型不可用')
    case 429: throw new NewApiError(429, 'New API 模型请求过于频繁，请稍后再试')
    default: throw new NewApiError(503, 'New API 模型服务暂不可用，请稍后重试')
  }
}

async function listModels(credential: string, signal: AbortSignal): Promise<NewApiModel[]> {
  const response = await request(credential, '/models', AbortSignal.any([signal, AbortSignal.timeout(15_000)]))
  if (!response.body) throw new NewApiError(503, INVALID_MODEL_FORMAT)
  const payload = await readJson(response.body, 2 * 1024 * 1024, new NewApiError(503, INVALID_MODEL_FORMAT))
  const data = record(payload)?.data
  if (!Array.isArray(data)) throw new NewApiError(503, INVALID_MODEL_FORMAT)
  if (data.length === 0) throw new NewApiError(403, EMPTY_MODEL_LIST)
  const models = new Map<string, NewApiModel>()
  for (const item of data) {
    const model = record(item)
    const id = model?.id
    if (!model || typeof id !== 'string' || !/^[^\s\x00-\x1f\x7f]{1,256}$/u.test(id) || id.includes(credential)) continue
    models.set(id, { id, contextWindow: limit(model.context_window), maxTokens: limit(model.max_tokens), reasoning: model.reasoning === true })
  }
  if (!models.size) throw new NewApiError(503, INVALID_MODEL_ENTRIES)
  return [...models.values()]
}

export function newApiError(error: unknown): string {
  return error instanceof NewApiError ? error.message : UNREACHABLE
}

export async function checkNewApiModel(auth: SecureCredentials | null): Promise<AiCheckResult> {
  try {
    const models = await auth?.withCredential((key) => listModels(key, AbortSignal.timeout(15_000)))
    if (!models) return { ok: false, message: MISSING_KEY }
    return { ok: true, models: models.map(({ id }) => id), model: models[0]?.id, message: `已连接 New API，发现 ${models.length} 个模型` }
  } catch (error) {
    return { ok: false, message: newApiError(error) }
  }
}

export async function openNewApiModel(auth: SecureCredentials | null, signal: AbortSignal, selected?: string): Promise<{
  config: NewApiModelRuntime
  errorMessage: () => string | undefined
  close: () => void
}> {
  const session = await auth?.withCredential(async (credential) => {
    const models = await listModels(credential, signal)
    const model = selected ? models.find(({ id }) => id === selected) : models[0]
    if (!model) throw new NewApiError(400, '所选模型已不可用，请在 AI 设置中重新选择')
    return { credential, model }
  })
  if (!auth || !session) throw new NewApiError(401, MISSING_KEY)
  const sessionAuth = auth
  const { model, credential: selectedCredential } = session
  signal.throwIfAborted()
  const capability = `ohmytx-${randomUUID()}`
  const localAbort = new AbortController()
  let host = ''
  let busy = false
  let lastError: string | undefined
  const server = createServer({ requestTimeout: 30_000 }, (incoming, outgoing) => {
    void relay(incoming, outgoing)
  })

  async function relay(incoming: IncomingMessage, outgoing: ServerResponse): Promise<void> {
    if (incoming.method !== 'POST' || incoming.url !== LOCAL_CHAT_PATH || incoming.headers.host !== host || incoming.headers.authorization !== `Bearer ${capability}`) {
      outgoing.writeHead(403).end()
      return
    }
    if (busy) {
      outgoing.writeHead(409).end()
      return
    }
    busy = true
    lastError = undefined
    const disconnected = new AbortController()
    outgoing.once('close', () => {
      if (!outgoing.writableFinished) disconnected.abort()
    })
    const requestSignal = AbortSignal.any([signal, localAbort.signal, disconnected.signal])
    try {
      const invalid = new NewApiError(400, 'New API 模型请求格式无效')
      const input = record(await readJson(incoming, 8 * 1024 * 1024, invalid))
      if (!input || input.model !== NEW_API_MODEL_ALIAS || input.stream !== true || !Array.isArray(input.messages)) throw invalid
      const response = await sessionAuth.withCredential((credential) => {
        if (credential !== selectedCredential) throw new NewApiError(401, 'New API 的 API Key 已更换，请重新发送')
        return request(credential, '/chat/completions', requestSignal, JSON.stringify({ ...input, model: model.id }))
      })
      if (!response) throw new NewApiError(401, MISSING_KEY)
      if (!response.body || !/^text\/event-stream(?:;|$)/i.test(response.headers.get('content-type') ?? '')) {
        void response.body?.cancel().catch(() => undefined)
        throw new NewApiError(503, 'New API 模型未返回流式回复')
      }
      outgoing.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
      await pipeline(response.body, outgoing, { signal: requestSignal })
    } catch (error) {
      if (!signal.aborted && !localAbort.signal.aborted) lastError = newApiError(error)
      if (!outgoing.headersSent && !outgoing.destroyed) {
        outgoing.writeHead(error instanceof NewApiError ? error.status : 503, { 'Content-Type': 'application/json' })
        outgoing.end(JSON.stringify({ error: { message: lastError ?? UNREACHABLE } }))
      } else if (!outgoing.destroyed) {
        outgoing.destroy()
      }
    } finally {
      busy = false
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  const address = server.address() as { port: number }
  host = `127.0.0.1:${address.port}`
  const close = () => {
    signal.removeEventListener('abort', close)
    localAbort.abort()
    server.close()
    server.closeAllConnections()
  }
  if (signal.aborted) close()
  else signal.addEventListener('abort', close, { once: true })
  signal.throwIfAborted()
  return { config: { baseUrl: `http://${host}/v1`, capability, model: session.model }, errorMessage: () => lastError, close }
}
