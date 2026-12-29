import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { pipeline } from 'node:stream/promises'
import type { AiCheckResult } from '../src/types/ai'
import type { CommunityAuthService } from './communityAuth'
import { getConfiguredCommunityOrigin, validateCommunityOrigin } from './communityOrigin'
import { COMMUNITY_MODEL_ALIAS, type CommunityModel, type CommunityModelRuntime } from './ohMyPiProtocol'
import { communityFetch } from './communityFetch'

const API_PATH = '/api/desktop-ai/v1'
const LOCAL_CHAT_PATH = '/v1/chat/completions'
const SIGN_IN = '请先登录社区账号'
const UNREACHABLE = '无法连接社区模型服务，请检查网络后重试'
const INVALID_MODEL = '社区没有分配可用的模型'

type CommunityAiAuth = Pick<CommunityAuthService, 'withCredential' | 'invalidateIfCredential'>

class CommunityAiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

async function readJson(body: AsyncIterable<Uint8Array>, limit: number, failure: CommunityAiError): Promise<unknown> {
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

async function request(auth: CommunityAiAuth, credential: string, route: '/models' | '/chat/completions', signal: AbortSignal, body?: string): Promise<Response> {
  const origin = validateCommunityOrigin(getConfiguredCommunityOrigin())
  let response: Response
  try {
    response = await communityFetch(new URL(`${API_PATH}${route}`, origin), {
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
    throw new CommunityAiError(503, UNREACHABLE)
  }
  if (response.ok) return response
  void response.body?.cancel().catch(() => undefined)
  switch (response.status) {
    case 401:
      await auth.invalidateIfCredential(credential)
      throw new CommunityAiError(401, '社区登录已失效，请重新登录')
    case 402: throw new CommunityAiError(402, '社区模型额度不足，请检查账户余额')
    case 403: throw new CommunityAiError(403, '当前社区账号没有模型使用权限')
    case 404: throw new CommunityAiError(503, '当前社区服务器尚未启用模型服务')
    case 429: throw new CommunityAiError(429, '社区模型请求过于频繁，请稍后再试')
    default: throw new CommunityAiError(503, '社区模型服务暂不可用，请稍后重试')
  }
}

async function assignedModel(auth: CommunityAiAuth, credential: string, signal: AbortSignal): Promise<CommunityModel> {
  const response = await request(auth, credential, '/models', AbortSignal.any([signal, AbortSignal.timeout(15_000)]))
  const invalid = new CommunityAiError(503, INVALID_MODEL)
  if (!response.body) throw invalid
  const catalog = record(await readJson(response.body, 16 * 1024, invalid))
  const models = catalog?.data
  const model = Array.isArray(models) && models.length === 1 ? record(models[0]) : undefined
  if (catalog?.object !== 'list' || model?.object !== 'model' || typeof model.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_./:-]{0,159}$/.test(model.id)) throw invalid
  const contextWindow = limit(model.context_window)
  const maxTokens = limit(model.max_tokens)
  return { id: model.id, contextWindow, maxTokens, reasoning: model.reasoning === true }
}

export function communityAiError(error: unknown): string {
  return error instanceof CommunityAiError ? error.message : UNREACHABLE
}

export async function checkCommunityModel(auth: CommunityAiAuth | null): Promise<AiCheckResult> {
  try {
    const model = await auth?.withCredential((credential) => assignedModel(auth, credential, AbortSignal.timeout(15_000)))
    if (!model) return { ok: false, message: SIGN_IN }
    return { ok: true, model: model.id, message: '已连接社区模型服务' }
  } catch (error) {
    return { ok: false, message: communityAiError(error) }
  }
}

export async function openCommunityModel(auth: CommunityAiAuth | null, signal: AbortSignal): Promise<{
  config: CommunityModelRuntime
  errorMessage: () => string | undefined
  close: () => void
}> {
  const session = await auth?.withCredential(async (credential) => ({ credential, model: await assignedModel(auth, credential, signal) }))
  if (!auth || !session) throw new CommunityAiError(401, SIGN_IN)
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
      const invalid = new CommunityAiError(400, '社区模型请求格式无效')
      const input = record(await readJson(incoming, 8 * 1024 * 1024, invalid))
      if (!input || input.model !== COMMUNITY_MODEL_ALIAS || input.stream !== true || !Array.isArray(input.messages)) throw invalid
      const response = await sessionAuth.withCredential((credential) => {
        if (credential !== selectedCredential) throw new CommunityAiError(401, '社区账号已切换，请重新发送')
        return request(sessionAuth, credential, '/chat/completions', requestSignal, JSON.stringify({ ...input, model: model.id }))
      })
      if (!response) throw new CommunityAiError(401, SIGN_IN)
      if (!response.body || !/^text\/event-stream(?:;|$)/i.test(response.headers.get('content-type') ?? '')) {
        void response.body?.cancel().catch(() => undefined)
        throw new CommunityAiError(503, '社区模型未返回流式回复')
      }
      outgoing.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
      await pipeline(response.body, outgoing, { signal: requestSignal })
    } catch (error) {
      if (!signal.aborted && !localAbort.signal.aborted) lastError = communityAiError(error)
      if (!outgoing.headersSent && !outgoing.destroyed) {
        outgoing.writeHead(error instanceof CommunityAiError ? error.status : 503, { 'Content-Type': 'application/json' })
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
