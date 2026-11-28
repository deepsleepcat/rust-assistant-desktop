/**
 * 社区账号登录 IPC（M40 巨型文件拆分批次 B2）：
 * 密码只在主进程内用于换取会话令牌；令牌只在主进程 safeStorage 内存/密文间流转。
 */
import type { IpcContext } from './ipcContext'
import type { RegisterHandler } from './ipcTypes'

const MAX_USERNAME_LENGTH = 64
const MAX_PASSWORD_BYTES = 72

/** 社区账号登录：密码只在主进程内用于换取会话令牌，令牌只在主进程 safeStorage 内存/密文间流转。 */
export function registerCommunityAuthIpc(ctx: IpcContext, ipc: RegisterHandler): void {
  const auth = (): NonNullable<IpcContext['communityAuth']> => {
    if (!ctx.communityAuth) throw new Error('云仓库账号认证不可用')
    return ctx.communityAuth
  }
  ipc('auth:status', () => auth().status())
  ipc('auth:login', (_event, username: unknown, password: unknown) => {
    if (typeof username !== 'string' || typeof password !== 'string') throw new Error('登录参数无效')
    if (username.trim().length === 0) throw new Error('请输入用户名')
    if (username.trim().length > MAX_USERNAME_LENGTH) throw new Error('用户名过长（最多 64 个字符）')
    if (password.length === 0) throw new Error('请输入密码')
    if (new TextEncoder().encode(password).length > MAX_PASSWORD_BYTES) throw new Error('密码过长（最多 72 字节）')
    return auth().login(username, password)
  })
  ipc('auth:register', (_event, payload: unknown) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('注册参数无效')
    const input = payload as Record<string, unknown>
    if (typeof input.username !== 'string' || typeof input.password !== 'string') throw new Error('注册参数无效')
    if (input.email !== undefined && typeof input.email !== 'string') throw new Error('注册参数无效')
    if (input.verificationCode !== undefined && typeof input.verificationCode !== 'string') throw new Error('注册参数无效')
    return auth().register({
      username: input.username,
      password: input.password,
      ...(input.email !== undefined ? { email: input.email } : {}),
      ...(input.verificationCode !== undefined ? { verificationCode: input.verificationCode } : {}),
    })
  })
  ipc('auth:request-email-verification', (_event, email: unknown) => {
    if (typeof email !== 'string') throw new Error('邮箱参数无效')
    return auth().requestEmailVerification(email)
  })
  ipc('auth:logout', () => auth().logout())
}
