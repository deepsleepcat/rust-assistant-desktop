import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CommunityAuthError,
  TRUSTED_COMMUNITY_ORIGIN,
  createCommunityAuth,
  type CommunityAuthService,
} from '../electron/communityAuth'
import { COMMUNITY_AUTH_CREDENTIAL_KEY, DEEPSEEK_CREDENTIAL_KEY, createSecureCredentials, type SafeStorageAdapter } from '../electron/secureCredentials'

function createMemoryStore(): { data: Map<string, unknown>; get(key: string): unknown; set(key: string, value: unknown): Promise<void> } {
  const data = new Map<string, unknown>()
  return {
    data,
    get: (key) => data.get(key),
    set: async (key, value) => { data.set(key, value) },
  }
}

function createSafeStorage(options: { available?: boolean; backend?: string } = {}): SafeStorageAdapter {
  return {
    isEncryptionAvailable: () => options.available ?? true,
    getSelectedStorageBackend: () => options.backend ?? 'os_crypt',
    encryptString: (value) => Buffer.from([...Buffer.from(value, 'utf8')].map((byte) => byte ^ 0xa5)),
    decryptString: (value) => Buffer.from([...value].map((byte) => byte ^ 0xa5)).toString('utf8'),
  }
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

/** 取出登录失败的 CommunityAuthError，便于断言 retryable 标志 */
async function loginError(pending: Promise<unknown>): Promise<CommunityAuthError> {
  try {
    await pending
  } catch (error) {
    if (error instanceof CommunityAuthError) return error
    throw error
  }
  throw new Error('expected login to fail')
}

afterEach(() => { vi.unstubAllEnvs() })

describe('secure credentials', () => {
  it('persists only safeStorage ciphertext and decrypts only inside the main-process callback', async () => {
    const store = createMemoryStore()
    const credentials = createSecureCredentials(store, createSafeStorage())

    await credentials.saveCredential('desktop-secret')
    const persisted = store.data.get(COMMUNITY_AUTH_CREDENTIAL_KEY)
    expect(persisted).toBeTypeOf('string')
    expect(persisted).not.toBe('desktop-secret')
    expect(String(persisted)).not.toContain('desktop-secret')
    await expect(credentials.withCredential((value) => `used:${value}`)).resolves.toBe('used:desktop-secret')

    await credentials.clearCredential()
    await expect(credentials.withCredential((value) => value)).resolves.toBeNull()
  })

  it('rejects unavailable or basic-text safeStorage and deletes legacy plaintext', async () => {
    const unavailableStore = createMemoryStore()
    const unavailable = createSecureCredentials(unavailableStore, createSafeStorage({ available: false }))
    await expect(unavailable.saveCredential('secret')).rejects.toThrow('安全凭据存储不可用')
    expect(unavailableStore.data.has(COMMUNITY_AUTH_CREDENTIAL_KEY)).toBe(false)

    const basicTextStore = createMemoryStore()
    const basicText = createSecureCredentials(basicTextStore, createSafeStorage({ backend: 'basic_text' }))
    await expect(basicText.saveCredential('secret')).rejects.toThrow('安全凭据存储不可用')

    const legacyStore = createMemoryStore()
    legacyStore.data.set(COMMUNITY_AUTH_CREDENTIAL_KEY, 'legacy-plaintext-token')
    const credentials = createSecureCredentials(legacyStore, createSafeStorage())
    await expect(credentials.hasCredential()).resolves.toBe(false)
    expect(legacyStore.data.get(COMMUNITY_AUTH_CREDENTIAL_KEY)).toBeNull()
  })

  it('persists under a custom credential key without touching the default key', async () => {
    // 回归：saveCredential 曾写死默认键名，导致自定义键（如 deepseekApiKeyV1）保存后读取永远为空
    const store = createMemoryStore()
    store.data.set(COMMUNITY_AUTH_CREDENTIAL_KEY, 'other-secret')
    const credentials = createSecureCredentials(store, createSafeStorage(), DEEPSEEK_CREDENTIAL_KEY)

    await credentials.saveCredential('deepseek-key')
    await expect(credentials.hasCredential()).resolves.toBe(true)
    await expect(credentials.withCredential((value) => value)).resolves.toBe('deepseek-key')
    // 写入只落在自定义键，默认键不受影响
    expect(String(store.data.get(DEEPSEEK_CREDENTIAL_KEY))).not.toContain('deepseek-key')
    expect(store.data.get(COMMUNITY_AUTH_CREDENTIAL_KEY)).toBe('other-secret')

    await credentials.clearCredential()
    expect(store.data.get(DEEPSEEK_CREDENTIAL_KEY)).toBeNull()
    expect(store.data.get(COMMUNITY_AUTH_CREDENTIAL_KEY)).toBe('other-secret')
  })
})

describe('community account login', () => {
  it('exchanges credentials for a session token and keeps both out of the renderer-visible result', async () => {
    const store = createMemoryStore()
    const credentials = createSecureCredentials(store, createSafeStorage())
    const password = 'pw-secret-1'
    const token = `sk-${'a'.repeat(48)}`
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      expect(url.origin).toBe(TRUSTED_COMMUNITY_ORIGIN)
      expect(url.pathname).toBe('/api/auth/login')
      expect(init?.method).toBe('POST')
      expect(init?.body).toBe(JSON.stringify({ username: 'alice', password }))
      expect(new Headers(init?.headers).has('Authorization')).toBe(false)
      return json({ success: true, data: { token, user: { id: 7, username: 'alice', display_name: 'Alice' } } })
    })
    const auth = createCommunityAuth({ credentials, fetch: fetcher })

    const result = await auth.login('  alice  ', password)
    expect(result).toEqual({ state: 'signed-in', user: { id: 7, username: 'alice', displayName: 'Alice' } })
    expect(result).not.toHaveProperty('token')
    expect(JSON.stringify(result)).not.toContain(token)
    expect(JSON.stringify(result)).not.toContain(password)
    // 持久化只有密文，token/密码明文都不落盘
    const persisted = String(store.data.get(COMMUNITY_AUTH_CREDENTIAL_KEY))
    expect(persisted).not.toBe(token)
    expect(persisted).not.toContain(token)
    expect(persisted).not.toContain(password)
    // 令牌只能经主进程内回调读取
    await expect(credentials.withCredential((value) => value)).resolves.toBe(token)
  })

  it('rejects invalid or oversized login inputs before any network request', async () => {
    const fetcher = vi.fn()
    const auth = createCommunityAuth({
      credentials: createSecureCredentials(createMemoryStore(), createSafeStorage()),
      fetch: fetcher as unknown as typeof fetch,
    })
    for (const [username, password, message] of [
      ['', 'pw', '请输入用户名'],
      ['   ', 'pw', '请输入用户名'],
      ['alice', '', '请输入密码'],
      ['a'.repeat(65), 'pw', '用户名过长'],
      ['alice', 'p'.repeat(73), '密码过长'],
    ] as const) {
      await expect(auth.login(username, password), message).rejects.toThrow(message)
    }
    expect(fetcher).not.toHaveBeenCalled()

    // 72 字节上限按字节而非字符计数：24 个三字节汉字恰好放行
    const boundary = createCommunityAuth({
      credentials: createSecureCredentials(createMemoryStore(), createSafeStorage()),
      fetch: async () => json({ success: true, data: { token: `sk-${'c'.repeat(48)}`, user: { id: 3, username: 'bytes-user' } } }),
    })
    await expect(boundary.login('bytes-user', '密'.repeat(24))).resolves.toEqual({ state: 'signed-in', user: { id: 3, username: 'bytes-user' } })
  })

  it('rejects a success response without a community token or a complete user', async () => {
    for (const data of [
      { token: 'missing-prefix', user: { id: 5, username: 'bob' } },
      { token: `sk-${'e'.repeat(48)}` },
    ]) {
      const store = createMemoryStore()
      const credentials = createSecureCredentials(store, createSafeStorage())
      const auth = createCommunityAuth({ credentials, fetch: async () => json({ success: true, data }) })
      await expect(auth.login('bob', 'pw-secret-2')).rejects.toThrow('无效会话')
      await expect(credentials.hasCredential()).resolves.toBe(false)
      expect(store.data.get(COMMUNITY_AUTH_CREDENTIAL_KEY)).toBeFalsy()
    }
  })

  it('surfaces the real backend message for rejected logins without marking it retryable', async () => {
    for (const response of [
      json({ success: false, message: '用户名或密码错误，或用户已被封禁' }),
      json({ success: false, message: '管理员关闭了密码登录' }),
      json({ success: false, message: 'Turnstile token 为空' }, 403),
    ]) {
      const auth = createCommunityAuth({
        credentials: createSecureCredentials(createMemoryStore(), createSafeStorage()),
        fetch: async () => response.clone(),
      })
      const error = await loginError(auth.login('alice', 'pw-secret-3'))
      expect(error.message).not.toBe('云仓库登录服务拒绝了该请求')
      expect(error.retryable).toBe(false)
    }
  })

  it('marks rate limits, gateway HTML, timeouts and network failures as retryable', async () => {
    const cases: Array<{ response?: Response; fetch?: () => Promise<Response>; message?: string }> = [
      { response: json({ success: false, message: '请求过于频繁，请稍后再试' }, 429), message: '请求过于频繁，请稍后再试' },
      { response: new Response('<html>rate limited</html>', { status: 429, headers: { 'content-type': 'text/html' } }), message: '云仓库登录服务拒绝了该请求' },
      { response: json({ success: false, message: 'maintenance' }, 503) },
      { fetch: () => { throw new DOMException('aborted', 'AbortError') }, message: '云仓库登录服务请求超时' },
      { fetch: () => { throw new TypeError('fetch failed') }, message: '无法连接云仓库登录服务' },
    ]
    for (const testCase of cases) {
      const auth = createCommunityAuth({
        credentials: createSecureCredentials(createMemoryStore(), createSafeStorage()),
        fetch: testCase.fetch ?? (async () => (testCase.response as Response).clone()),
      })
      const error = await loginError(auth.login('alice', 'pw-secret-4'))
      expect(error.retryable, error.message).toBe(true)
      if (testCase.message) expect(error.message).toBe(testCase.message)
    }
  })

  it('replaces the stored session when logging in while already signed in', async () => {
    const store = createMemoryStore()
    const credentials = createSecureCredentials(store, createSafeStorage())
    const oldToken = `sk-${'b'.repeat(48)}`
    const nextToken = `sk-${'n'.repeat(48)}`
    await credentials.saveCredential(oldToken)
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      if (url.pathname === '/api/me') return json({ success: true, data: { id: 9, username: 'old-user' } })
      return json({ success: true, data: { token: nextToken, user: { id: 10, username: 'new-user' } } })
    })
    const auth = createCommunityAuth({ credentials, fetch: fetcher })

    await expect(auth.status()).resolves.toEqual({ state: 'signed-in', user: { id: 9, username: 'old-user' } })
    await expect(auth.login('new-user', 'pw-secret-5')).resolves.toEqual({ state: 'signed-in', user: { id: 10, username: 'new-user' } })
    await expect(credentials.withCredential((value) => value)).resolves.toBe(nextToken)
    const persisted = String(store.data.get(COMMUNITY_AUTH_CREDENTIAL_KEY))
    expect(persisted).not.toContain(oldToken)
    expect(persisted).not.toContain('pw-secret-5')
  })

  it('does not persist a session when logout wins the race against a pending login', async () => {
    const store = createMemoryStore()
    const credentials = createSecureCredentials(store, createSafeStorage())
    await credentials.saveCredential(`sk-${'b'.repeat(48)}`)
    const loginResponse = deferred<Response>()
    const token = `sk-${'g'.repeat(48)}`
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      if (url.pathname === '/api/me') return json({ success: true, data: { id: 9, username: 'old-user' } })
      if (url.pathname === '/api/auth/logout') return json({ success: true, data: {} })
      return loginResponse.promise
    })
    const auth: CommunityAuthService = createCommunityAuth({ credentials, fetch: fetcher })

    const pending = auth.login('alice', 'pw-secret-6')
    await auth.logout()
    loginResponse.resolve(json({ success: true, data: { token, user: { id: 11, username: 'race-user' } } }))
    await expect(pending).resolves.toEqual({ state: 'signed-out' })
    await expect(credentials.hasCredential()).resolves.toBe(false)
    expect(store.data.get(COMMUNITY_AUTH_CREDENTIAL_KEY)).toBeNull()
  })

  it('pins login requests to the trusted origin even when the community origin env points elsewhere', async () => {
    vi.stubEnv('OHMYTX_COMMUNITY_ORIGIN', 'https://evil.example.com')
    const store = createMemoryStore()
    const credentials = createSecureCredentials(store, createSafeStorage())
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      expect(new URL(String(input)).origin).toBe(TRUSTED_COMMUNITY_ORIGIN)
      return json({ success: true, data: { token: `sk-${'o'.repeat(48)}`, user: { id: 4, username: 'pinned' } } })
    })
    const auth = createCommunityAuth({ credentials, fetch: fetcher })

    await expect(auth.login('pinned', 'pw-secret-7')).resolves.toEqual({ state: 'signed-in', user: { id: 4, username: 'pinned' } })
    expect(String(store.data.get(COMMUNITY_AUTH_CREDENTIAL_KEY))).not.toContain('evil.example.com')
  })

  it('clears the local session even when the remote logout endpoint fails', async () => {
    const store = createMemoryStore()
    const credentials = createSecureCredentials(store, createSafeStorage())
    await credentials.saveCredential(`sk-${'b'.repeat(48)}`)
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      if (url.pathname === '/api/me') return json({ success: true, data: { id: 9, username: 'alice' } })
      return json({ success: false, data: null }, 503)
    })
    const auth = createCommunityAuth({ credentials, fetch: fetcher })

    await expect(auth.status()).resolves.toEqual({ state: 'signed-in', user: { id: 9, username: 'alice' } })
    await expect(auth.logout()).resolves.toEqual({ state: 'signed-out' })
    await expect(credentials.hasCredential()).resolves.toBe(false)
    expect(store.data.get(COMMUNITY_AUTH_CREDENTIAL_KEY)).toBeNull()
  })

  it('clears only an unauthorized stored credential and reports other verification failures', async () => {
    for (const testCase of [
      { name: 'unauthorized', response: json({ success: false, message: 'expired' }, 401), clears: true },
      { name: 'forbidden', response: json({ success: false, message: 'disabled' }, 403), clears: false },
      { name: 'server error', response: json({ success: false, message: 'unavailable' }, 503), clears: false },
      { name: 'invalid response', response: new Response('not-json', { status: 200 }), clears: false },
    ]) {
      const store = createMemoryStore()
      const credentials = createSecureCredentials(store, createSafeStorage())
      await credentials.saveCredential(`sk-${'d'.repeat(48)}`)
      const auth = createCommunityAuth({ credentials, fetch: async () => testCase.response.clone() })
      if (testCase.clears) {
        await expect(auth.status()).resolves.toEqual({ state: 'signed-out' })
        await expect(credentials.hasCredential()).resolves.toBe(false)
      } else {
        await expect(auth.status(), testCase.name).rejects.toThrow()
        await expect(credentials.hasCredential()).resolves.toBe(true)
      }
    }
  })
})

describe('community account register', () => {
  it('requests an email verification code against the trusted origin', async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      expect(url.origin).toBe(TRUSTED_COMMUNITY_ORIGIN)
      expect(url.pathname).toBe('/api/auth/verification')
      expect(url.searchParams.get('email')).toBe('user@example.com')
      return json({ success: true })
    })
    const auth = createCommunityAuth({ credentials: createSecureCredentials(createMemoryStore(), createSafeStorage()), fetch: fetcher })
    await expect(auth.requestEmailVerification(' user@example.com ')).resolves.toBeUndefined()
    // 非法邮箱在主进程内直接拒绝，不发网络请求
    await expect(auth.requestEmailVerification('not-an-email')).rejects.toThrow('邮箱地址无效')
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('registers with email+code and signs in with the returned session', async () => {
    const store = createMemoryStore()
    const credentials = createSecureCredentials(store, createSafeStorage())
    const token = `sk-${'b'.repeat(48)}`
    const password = 'pw-secret-3'
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      expect(url.origin).toBe(TRUSTED_COMMUNITY_ORIGIN)
      expect(url.pathname).toBe('/api/auth/register')
      expect(init?.method).toBe('POST')
      expect(init?.body).toBe(JSON.stringify({ username: 'alice', password, email: 'user@example.com', verification_code: '123456' }))
      return json({ success: true, data: { token, user: { id: 9, username: 'alice' } } })
    })
    const auth = createCommunityAuth({ credentials, fetch: fetcher })
    const result = await auth.register({ username: 'alice', password, email: 'user@example.com', verificationCode: '123456' })
    expect(result).toEqual({ state: 'signed-in', user: { id: 9, username: 'alice' } })
    // 注册即登录：令牌只进 safeStorage，不出现在返回值里
    expect(JSON.stringify(result)).not.toContain(token)
    const persisted = String(store.data.get(COMMUNITY_AUTH_CREDENTIAL_KEY))
    expect(persisted).not.toBe(token)
    expect(persisted).not.toContain(token)
    await expect(credentials.withCredential((value) => value)).resolves.toBe(token)
  })

  it('registers without email when the server has email verification disabled', async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.body).toBe(JSON.stringify({ username: 'alice', password: 'pw-secret-4' }))
      return json({ success: true, data: { token: `sk-${'d'.repeat(48)}`, user: { id: 11, username: 'alice' } } })
    })
    const auth = createCommunityAuth({ credentials: createSecureCredentials(createMemoryStore(), createSafeStorage()), fetch: fetcher })
    await expect(auth.register({ username: 'alice', password: 'pw-secret-4' })).resolves.toEqual({ state: 'signed-in', user: { id: 11, username: 'alice' } })
  })

  it('surfaces server rejection messages and retryable rate limits', async () => {
    const credentials = createSecureCredentials(createMemoryStore(), createSafeStorage())
    const duplicate = createCommunityAuth({ credentials, fetch: async () => json({ success: false, message: '用户名已存在，或已注销' }) })
    await expect(duplicate.register({ username: 'alice', password: 'pw' })).rejects.toThrow('用户名已存在，或已注销')

    const rateLimited = createCommunityAuth({ credentials, fetch: async () => json({ success: false, message: '验证码请求过于频繁，请稍后再试' }, 429) })
    const error = await loginError(rateLimited.register({ username: 'alice', password: 'pw', email: 'user@example.com', verificationCode: '000000' }))
    expect(error.retryable).toBe(true)

    const badCode = createCommunityAuth({ credentials, fetch: async () => json({ success: false, message: '验证码错误或已过期' }) })
    await expect(badCode.register({ username: 'alice', password: 'pw', email: 'user@example.com', verificationCode: '000000' })).rejects.toThrow('验证码错误或已过期')
  })
})
