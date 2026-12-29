import { afterEach, describe, expect, it, vi } from 'vitest'
import { communityFetch } from '../electron/communityFetch'
import { PRODUCTION_COMMUNITY_ORIGIN } from '../electron/communityOrigin'

afterEach(() => vi.unstubAllGlobals())

describe('communityFetch', () => {
  it('uses the origin-scoped IPv4 dispatcher for the production community', async () => {
    const response = new Response('ok')
    const fetchMock = vi.fn(async () => response)
    vi.stubGlobal('fetch', fetchMock)
    const controller = new AbortController()
    const url = new URL('/api/me', PRODUCTION_COMMUNITY_ORIGIN)

    await expect(communityFetch(url, { method: 'GET', signal: controller.signal })).resolves.toBe(response)

    expect(fetchMock).toHaveBeenCalledOnce()
    const [input, init] = fetchMock.mock.calls[0] as unknown as [URL, RequestInit & { dispatcher?: unknown }]
    expect(input).toBe(url)
    expect(init).toMatchObject({ method: 'GET', signal: controller.signal })
    expect(init.dispatcher).toBeDefined()
  })

  it('does not change transport for unrelated origins', async () => {
    const response = new Response('ok')
    const fetchMock = vi.fn(async () => response)
    vi.stubGlobal('fetch', fetchMock)
    const url = new URL('https://example.com/check')
    const init = { method: 'GET' }

    await expect(communityFetch(url, init)).resolves.toBe(response)

    expect(fetchMock).toHaveBeenCalledWith(url, init)
  })
})
