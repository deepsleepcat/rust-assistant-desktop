import type { CommunityAuthStatus, CommunityAuthUser } from '../src/types/bridge'
import type { SecureCredentials } from './secureCredentials'
import { communityFetch } from './communityFetch'
import {
  getConfiguredCommunityOrigin,
  PRODUCTION_COMMUNITY_ORIGIN,
  LOCAL_COMMUNITY_ORIGIN,
  validateCommunityOrigin as validateConfiguredCommunityOrigin,
} from './communityOrigin'

export { PRODUCTION_COMMUNITY_ORIGIN, LOCAL_COMMUNITY_ORIGIN }
export const TRUSTED_COMMUNITY_ORIGIN = PRODUCTION_COMMUNITY_ORIGIN
export const TRUSTED_COMMUNITY_HOST = 'xn--gmqtc392bzw0a.xn--6qq986b3xl'

const AUTH_LOGIN_PATH = '/api/auth/login'
const AUTH_REGISTER_PATH = '/api/auth/register'
const AUTH_VERIFICATION_PATH = '/api/auth/verification'
const AUTH_LOGOUT_PATH = '/api/auth/logout'
const AUTH_ME_PATH = '/api/me'
const REQUEST_TIMEOUT_MS = 15_000
const MAX_RESPONSE_BYTES = 128 * 1024
const MAX_USERNAME_LENGTH = 64
const MAX_EMAIL_LENGTH = 320
/** 与服务端 bcrypt 的 72 字节输入上限一致，超长密码在这里就拒绝，避免截断歧义。 */
const MAX_PASSWORD_BYTES = 72
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export interface CommunityAuthRegisterInput {
  username: string
  password: string
  /** 服务端开启邮箱验证时必填；未开启时选填（填了也仅作展示，不入账号表）。 */
  email?: string
  verificationCode?: string
}

export interface CommunityAuthService {
  status(): Promise<CommunityAuthStatus>
  /** 账号密码登录：密码只在主进程内用于换取 sk- 会话，令牌只进 safeStorage。 */
  login(username: string, password: string): Promise<CommunityAuthStatus>
  /** 邮箱验证码注册：成功响应与登录同构（token+user），注册即登录。 */
  register(input: CommunityAuthRegisterInput): Promise<CommunityAuthStatus>
  /** 请求注册邮箱验证码（服务端限频 3 次/10 分钟/IP+邮箱）。 */
  requestEmailVerification(email: string): Promise<void>
  logout(): Promise<CommunityAuthStatus>
  /** Main-process-only access for the restricted community proxy. */
  withCredential<T>(use: (credential: string) => Promise<T>): Promise<T | null>
  invalidate(): Promise<void>
  /** Main-process-only: compare and clear inside the credential mutation queue. */
  invalidateIfCredential(expected: string): Promise<boolean>
}

export interface CommunityAuthDependencies {
  credentials: SecureCredentials
  fetch?: typeof fetch
}

export class CommunityAuthError extends Error {
  constructor(message: string, readonly retryable = false) {
    super(message)
    this.name = 'CommunityAuthError'
  }
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function string(value: unknown, maxLength: number): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength ? value : null
}

function number(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function successfulData(value: unknown): Record<string, unknown> {
  const envelope = object(value)
  if (!envelope || envelope.success !== true) {
    const message = envelope && typeof envelope.message === 'string' ? envelope.message : ''
    throw new CommunityAuthError(message || '云仓库登录服务拒绝了该请求')
  }
  const result = object(envelope.data)
  if (!result) throw new CommunityAuthError('云仓库登录服务返回了无效数据')
  return result
}

function apiUrl(origin: string, path: string): URL {
  const base = validateConfiguredCommunityOrigin(origin)
  const url = new URL(path, `${base}/`)
  if (url.pathname !== path || url.username || url.password || url.hash) throw new CommunityAuthError('云仓库登录地址配置无效')
  return url
}

function toUser(value: unknown): CommunityAuthUser | undefined {
  const data = object(value)
  const id = number(data?.id)
  const username = string(data?.username, 160)
  if (id === null || !Number.isInteger(id) || id < 1 || !username) return undefined
  const displayName = string(data?.display_name, 160)
  const avatarUrl = string(data?.avatar_url, 600)
  const email = string(data?.email, 320)
  const emailVerified = typeof data?.email_verified === 'boolean' ? data.email_verified : undefined
  const role = number(data?.role)
  const status = number(data?.status)
  return {
    id,
    username,
    ...(displayName ? { displayName } : {}),
    ...(avatarUrl ? { avatarUrl } : {}),
    ...(email ? { email } : {}),
    ...(emailVerified !== undefined ? { emailVerified } : {}),
    ...(role !== null && Number.isInteger(role) ? { role } : {}),
    ...(status !== null && Number.isInteger(status) ? { status } : {}),
  }
}

async function readLimitedBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declaredSize = Number(response.headers.get('content-length') ?? '')
  if (Number.isFinite(declaredSize) && declaredSize > maxBytes) throw new CommunityAuthError('云仓库登录服务响应过大')
  if (!response.body) {
    const body = new Uint8Array(await response.arrayBuffer())
    if (body.byteLength > maxBytes) throw new CommunityAuthError('云仓库登录服务响应过大')
    return body
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) break
      total += next.value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        throw new CommunityAuthError('云仓库登录服务响应过大')
      }
      chunks.push(next.value)
    }
  } finally {
    reader.releaseLock()
  }
  const result = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.byteLength
  }
  return result
}

async function readJson(response: Response): Promise<unknown> {
  const text = new TextDecoder().decode(await readLimitedBytes(response, MAX_RESPONSE_BYTES)).trim()
  if (!text) return {}
  try { return JSON.parse(text) as unknown } catch {
    if (!response.ok) return {}
    throw new CommunityAuthError('云仓库登录服务返回了无效数据')
  }
}

function isCommunityToken(value: string | null): value is string {
  return value !== null && /^sk-[A-Za-z0-9]{48}$/.test(value)
}

export function createCommunityAuth(deps: CommunityAuthDependencies): CommunityAuthService {
  const fetcher = deps.fetch ?? communityFetch
  const origin = getConfiguredCommunityOrigin()
  let currentUser: CommunityAuthUser | undefined
  let operationGeneration = 0
  let credentialMutation: Promise<void> = Promise.resolve()

  function enqueueCredentialMutation<T>(mutation: () => Promise<T>): Promise<T> {
    const run = credentialMutation.then(mutation, mutation)
    credentialMutation = run.then(() => undefined, () => undefined)
    return run
  }

  async function invalidateIfCredential(expected: string): Promise<boolean> {
    return enqueueCredentialMutation(async () => {
      const matches = await deps.credentials.withCredential((credential) => credential === expected)
      if (matches !== true) return false
      await deps.credentials.clearCredential()
      currentUser = undefined
      return true
    })
  }

  async function request(url: URL, method: 'GET' | 'POST', body?: Record<string, string>, bearer?: string): Promise<{ response: Response; body: unknown }> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      const headers = new Headers({ Accept: 'application/json' })
      if (body) headers.set('Content-Type', 'application/json')
      if (bearer) headers.set('Authorization', `Bearer ${bearer}`)
      const response = await fetcher(url, { method, headers, body: body ? JSON.stringify(body) : undefined, redirect: 'error', signal: controller.signal })
      return { response, body: await readJson(response) }
    } catch (error) {
      if (error instanceof CommunityAuthError) throw error
      if (error instanceof DOMException && error.name === 'AbortError') throw new CommunityAuthError('云仓库登录服务请求超时', true)
      throw new CommunityAuthError('无法连接云仓库登录服务', true)
    } finally {
      clearTimeout(timeout)
    }
  }

  async function status(): Promise<CommunityAuthStatus> {
    if (!deps.credentials.isAvailable()) return { state: 'unavailable' }
    if (await deps.credentials.hasCredential()) {
      if (!currentUser) {
        let unauthorized = false
        let expectedCredential = ''
        let stale = false
        const generation = operationGeneration
        let credentialRead = false
        try {
          await deps.credentials.withCredential(async (credential) => {
            credentialRead = true
            expectedCredential = credential
            const { response, body } = await request(apiUrl(origin, AUTH_ME_PATH), 'GET', undefined, credential)
            if (response.status === 401) {
              unauthorized = true
              throw new CommunityAuthError('云仓库登录已失效')
            }
            if (!response.ok) throw new CommunityAuthError(`无法验证云仓库登录状态（HTTP ${response.status}）`, response.status >= 500)
            const user = toUser(successfulData(body))
            if (!user) throw new CommunityAuthError('云仓库登录服务返回了无效用户数据')
            stale = !await enqueueCredentialMutation(async () => {
              const matches = await deps.credentials.withCredential((current) => current === credential)
              if (matches !== true || generation !== operationGeneration) return false
              currentUser = user
              return true
            })
          })
        } catch (error) {
          if (unauthorized) {
            if (await invalidateIfCredential(expectedCredential)) return { state: 'signed-out' }
            return status()
          }
          throw error
        }
        if (stale) return status()
        if (!credentialRead) return { state: 'signed-out' }
      }
      return { state: 'signed-in', user: currentUser }
    }
    currentUser = undefined
    return { state: 'signed-out' }
  }

  async function login(username: string, password: string): Promise<CommunityAuthStatus> {
    if (!deps.credentials.isAvailable()) throw new CommunityAuthError('系统安全凭据存储不可用，无法登录云仓库')
    const trimmedUsername = typeof username === 'string' ? username.trim() : ''
    if (!trimmedUsername) throw new CommunityAuthError('请输入用户名')
    if (trimmedUsername.length > MAX_USERNAME_LENGTH) throw new CommunityAuthError('用户名过长（最多 64 个字符）')
    if (typeof password !== 'string' || password.length === 0) throw new CommunityAuthError('请输入密码')
    if (new TextEncoder().encode(password).length > MAX_PASSWORD_BYTES) throw new CommunityAuthError('密码过长（最多 72 字节）')
    const generation = operationGeneration
    const { response, body } = await request(apiUrl(origin, AUTH_LOGIN_PATH), 'POST', { username: trimmedUsername, password })
    if (!response.ok) {
      const data = object(body)
      const message = data && typeof data.message === 'string' ? data.message : ''
      throw new CommunityAuthError(message || '云仓库登录服务拒绝了该请求', response.status === 429 || response.status >= 500)
    }
    const data = successfulData(body)
    const token = string(data.token, 128)
    const user = toUser(data.user)
    if (!isCommunityToken(token) || !user) throw new CommunityAuthError('云仓库登录服务返回了无效会话')
    if (operationGeneration !== generation) return status()
    await enqueueCredentialMutation(async () => {
      if (operationGeneration !== generation) return
      await deps.credentials.saveCredential(token)
      if (operationGeneration !== generation) {
        await deps.credentials.clearCredential()
      }
    })
    if (operationGeneration !== generation) return status()
    return signedIn(user)
  }

  async function signedIn(user: CommunityAuthUser): Promise<CommunityAuthStatus> {
    currentUser = user
    return { state: 'signed-in', user: currentUser }
  }

  async function requestEmailVerification(email: string): Promise<void> {
    const trimmed = typeof email === 'string' ? email.trim() : ''
    if (!trimmed) throw new CommunityAuthError('请输入邮箱地址')
    if (trimmed.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(trimmed)) throw new CommunityAuthError('邮箱地址无效')
    const url = apiUrl(origin, AUTH_VERIFICATION_PATH)
    url.searchParams.set('email', trimmed)
    const { response, body } = await request(url, 'GET')
    if (!response.ok) {
      const data = object(body)
      const message = data && typeof data.message === 'string' ? data.message : ''
      throw new CommunityAuthError(message || '验证码请求被拒绝', response.status === 429 || response.status >= 500)
    }
    const envelope = object(body)
    if (!envelope || envelope.success !== true) {
      const message = envelope && typeof envelope.message === 'string' ? envelope.message : ''
      throw new CommunityAuthError(message || '验证码请求被拒绝')
    }
  }

  async function register(input: CommunityAuthRegisterInput): Promise<CommunityAuthStatus> {
    if (!deps.credentials.isAvailable()) throw new CommunityAuthError('系统安全凭据存储不可用，无法注册云仓库')
    const trimmedUsername = typeof input.username === 'string' ? input.username.trim() : ''
    if (!trimmedUsername) throw new CommunityAuthError('请输入用户名')
    if (trimmedUsername.length > MAX_USERNAME_LENGTH) throw new CommunityAuthError('用户名过长（最多 64 个字符）')
    if (typeof input.password !== 'string' || input.password.length === 0) throw new CommunityAuthError('请输入密码')
    if (new TextEncoder().encode(input.password).length > MAX_PASSWORD_BYTES) throw new CommunityAuthError('密码过长（最多 72 字节）')
    const email = typeof input.email === 'string' && input.email.trim() !== '' ? input.email.trim() : undefined
    if (email && (email.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(email))) throw new CommunityAuthError('邮箱地址无效')
    const verificationCode = typeof input.verificationCode === 'string' && input.verificationCode.trim() !== '' ? input.verificationCode.trim() : undefined
    const generation = operationGeneration
    const body: Record<string, string> = { username: trimmedUsername, password: input.password }
    if (email) body.email = email
    if (verificationCode) body.verification_code = verificationCode
    const { response, body: payload } = await request(apiUrl(origin, AUTH_REGISTER_PATH), 'POST', body)
    if (!response.ok) {
      const data = object(payload)
      const message = data && typeof data.message === 'string' ? data.message : ''
      throw new CommunityAuthError(message || '注册请求被拒绝', response.status === 429 || response.status >= 500)
    }
    const data = successfulData(payload)
    const token = string(data.token, 128)
    const user = toUser(data.user)
    if (!isCommunityToken(token) || !user) throw new CommunityAuthError('云仓库注册服务返回了无效会话')
    if (operationGeneration !== generation) return status()
    await enqueueCredentialMutation(async () => {
      if (operationGeneration !== generation) return
      await deps.credentials.saveCredential(token)
      if (operationGeneration !== generation) {
        await deps.credentials.clearCredential()
      }
    })
    if (operationGeneration !== generation) return status()
    return signedIn(user)
  }

  return {
    status,
    login,
    register,
    requestEmailVerification,
    withCredential: (apply) => deps.credentials.withCredential(apply),
    invalidate: () => enqueueCredentialMutation(async () => {
      await deps.credentials.clearCredential()
      currentUser = undefined
    }),
    invalidateIfCredential,
    logout: async () => {
      operationGeneration += 1
      try {
        await enqueueCredentialMutation(async () => {
          await deps.credentials.withCredential(async (credential) => {
            await request(apiUrl(origin, AUTH_LOGOUT_PATH), 'POST', undefined, credential).catch(() => undefined)
          })
          await deps.credentials.clearCredential()
        })
      } finally {
        currentUser = undefined
      }
      return status()
    },
  }
}
