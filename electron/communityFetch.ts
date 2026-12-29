import { Agent } from 'undici'
import { PRODUCTION_COMMUNITY_ORIGIN } from './communityOrigin'

/**
 * The production community's IPv6 TLS handshake is reset on some client routes,
 * while the same origin's IPv4 endpoint completes TLS and reaches the API.
 * Keep the workaround scoped to this origin; do not change process-wide DNS or
 * networking behavior for unrelated requests.
 */
const communityIpv4Agent = new Agent({ connect: { family: 4 } })

export function communityFetch(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
  const url = input instanceof Request ? new URL(input.url) : new URL(String(input))
  if (url.origin !== PRODUCTION_COMMUNITY_ORIGIN) return globalThis.fetch(input, init)

  return globalThis.fetch(input, {
    ...init,
    dispatcher: communityIpv4Agent,
  } as RequestInit & { dispatcher: Agent })
}
