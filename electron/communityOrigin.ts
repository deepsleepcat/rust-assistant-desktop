export const PRODUCTION_COMMUNITY_ORIGIN = 'https://xn--gmqtc392bzw0a.xn--6qq986b3xl'
export const LOCAL_COMMUNITY_ORIGIN = 'http://localhost:3000'

export function getConfiguredCommunityOrigin(): string {
  // OHMYTX_COMMUNITY_ORIGIN 是运营者显式指定的社区地址（最高优先级，允许本地
  // 联调：构建产物 + 本地后端）；其次沿用渲染层构建时注入的 VITE_COMMUNITY_ENDPOINT
  // （dev.mjs 会同时注入两者，保证登录与社区请求不分裂到不同服务器）；
  // 都没有时回退生产地址。
  const value = process.env.OHMYTX_COMMUNITY_ORIGIN?.trim() ?? process.env.VITE_COMMUNITY_ENDPOINT?.trim()
  if (value === LOCAL_COMMUNITY_ORIGIN || value === PRODUCTION_COMMUNITY_ORIGIN) return value
  return PRODUCTION_COMMUNITY_ORIGIN
}

export function validateCommunityOrigin(value: string): string {
  let url: URL
  try { url = new URL(value) } catch { throw new Error('云仓库服务器地址无效') }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash || url.port && url.origin === PRODUCTION_COMMUNITY_ORIGIN) {
    throw new Error('云仓库服务器地址不受信任')
  }
  if (url.origin !== PRODUCTION_COMMUNITY_ORIGIN && url.origin !== LOCAL_COMMUNITY_ORIGIN) {
    throw new Error('云仓库服务器地址不受信任')
  }
  // 本地社区地址放行条件：运营者以 OHMYTX_COMMUNITY_ORIGIN 显式指定（意图明确），
  // 或开发模式（VITE_DEV_SERVER_URL）。仅 VITE_COMMUNITY_ENDPOINT 顺带带入的
  // 本地地址在生产启动里仍被拒绝，防止误配置把真实用户指到本机。
  if (url.origin === LOCAL_COMMUNITY_ORIGIN && process.env.OHMYTX_COMMUNITY_ORIGIN?.trim() !== LOCAL_COMMUNITY_ORIGIN && !process.env.VITE_DEV_SERVER_URL) {
    throw new Error('生产环境禁止使用本地社区地址')
  }
  return url.origin
}
