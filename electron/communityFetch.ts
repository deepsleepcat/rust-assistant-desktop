import { Agent, EnvHttpProxyAgent } from 'undici'
import { PRODUCTION_COMMUNITY_ORIGIN } from './communityOrigin'

/**
 * The production community's IPv6 TLS handshake is reset on some client routes,
 * while the same origin's IPv4 endpoint completes TLS and reaches the API.
 * Keep the workaround scoped to this origin; do not change process-wide DNS or
 * networking behavior for unrelated requests.
 */
const communityIpv4Agent = new Agent({ connect: { family: 4 } })

/**
 * Some client networks require an explicit local proxy to reach the public
 * community origin (direct connections are reset). Electron main-process
 * fetch uses undici and does not read Windows system proxy settings, so honor
 * standard proxy environment variables when the operator provides them.
 */
const explicitProxy =
  process.env.HTTPS_PROXY?.trim() ||
  process.env.https_proxy?.trim() ||
  process.env.HTTP_PROXY?.trim() ||
  process.env.http_proxy?.trim() ||
  ''
const communityDispatcher =
  explicitProxy.length > 0
    ? new EnvHttpProxyAgent({
        httpProxy: explicitProxy,
        httpsProxy: explicitProxy,
        noProxy: process.env.NO_PROXY?.trim() ?? process.env.no_proxy?.trim(),
      })
    : communityIpv4Agent

export function communityFetch(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
  const url = input instanceof Request ? new URL(input.url) : new URL(String(input))
  if (url.origin !== PRODUCTION_COMMUNITY_ORIGIN) return globalThis.fetch(input, init)

  return globalThis.fetch(input, {
    ...init,
    dispatcher: communityDispatcher,
  } as RequestInit & { dispatcher: Agent | EnvHttpProxyAgent })
}
