/**
 * AI 服务 IPC（M40 巨型文件拆分批次 B4）：
 * 检查 / 审批 / 中止 / 历史 / 流式对话。
 * 跨通道状态（ctx.ai）与反馈通道（createFeedbackChannel）都在本域。
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { WebContents } from 'electron'
import type { IpcContext } from './ipcContext'
import type { RegisterHandler } from './ipcTypes'
import { isAnyPlatformAbsolute, normalizePath } from './paths'
import { streamAgent } from './ai'
import { NEW_API_BASE_URL, checkNewApiModel, newApiError, openNewApiModel } from './communityAi'
import { getHistory } from './aiHistory'
import { AI_CHAT_MAX_BODY_CHARS, AI_CHAT_MAX_MESSAGES, type AiApprovalResponse, type AiChatParams } from '../src/types/ai'
import { requireInsideRoot, requireRealInsideRoot } from './projectTrust'

/** AI 历史路径校验：rootPath 必须已登记，relPath 必须相对且解析后在项目根内 */
function requireHistoryRelPath(ctx: IpcContext, rootPath: unknown, relPath: unknown): { root: string; rel: string } {
  if (typeof rootPath !== 'string' || typeof relPath !== 'string' || !relPath) {
    throw new Error('无效的参数')
  }
  // 与 writeFile 工具 resolveInside 对齐：剥前导斜杠（AI 可能用 /units/a.txt 写法；
  // win32 上 path.isAbsolute('/units/a.txt') === true，不剥会误拒）
  const rel = relPath.replace(/^\/+/, '')
  if (!rel || isAnyPlatformAbsolute(rel) || rel.includes('..')) {
    throw new Error('无效的文件路径')
  }
  requireInsideRoot(ctx, rootPath, path.join(rootPath, rel))
  return { root: rootPath, rel }
}

/** M26-3 自纠闭环：质检反馈通道（队列 + 单等待槽）。
 * - receiver：渲染层 ai:feedback 投递；等待中收集，否则入队（上限 16 条）；
 * - wait：按工具 ID 等齐本轮成功写入的质检结果；旧式无 ID 调用短暂合并并发反馈；
 * - 流结束后不跨流保留。 */
export function createFeedbackChannel(): {
  receiver: (msg: string, toolCallId?: string) => boolean
  wait: (timeoutMs: number, expectedToolCallIds?: string[]) => Promise<string | null>
} {
  type Feedback = { message: string; toolCallId?: string }
  const queue: Feedback[] = []
  let waiter: ((feedback: Feedback | null) => void) | null = null
  return {
    receiver: (message, toolCallId) => {
      const feedback = { message, ...(toolCallId ? { toolCallId } : {}) }
      if (waiter) {
        waiter(feedback)
        return true
      }
      if (queue.length < 16) {
        queue.push(feedback)
        return true
      }
      return false // 队列满：丢弃（尽力而为，渲染层忽略返回值）
    },
    wait: (timeoutMs, expectedToolCallIds) => {
      const expected = expectedToolCallIds ? [...new Set(expectedToolCallIds)] : null
      const received = new Map<string, string>()
      const unscoped: string[] = []
      const collect = (feedback: Feedback) => {
        if (expected) {
          if (feedback.toolCallId && expected.includes(feedback.toolCallId)) received.set(feedback.toolCallId, feedback.message)
        } else {
          unscoped.push(feedback.message)
        }
      }
      for (const feedback of queue.splice(0)) collect(feedback)
      const format = () => {
        const messages = expected ? expected.map((id) => received.get(id) ?? '') : unscoped
        return messages.filter((message) => message.trim()).join('\n\n')
      }
      const isComplete = () => expected ? expected.every((id) => received.has(id)) : unscoped.length > 0
      if (isComplete()) return Promise.resolve(format())
      if (waiter) {
        const previous = waiter
        waiter = null
        previous(null)
      }
      return new Promise((resolve) => {
        let collectTimeout: ReturnType<typeof setTimeout> | null = null
        const finish = (timedOut: boolean) => {
          waiter = null
          if (collectTimeout) clearTimeout(collectTimeout)
          const hasReceived = expected ? received.size > 0 : unscoped.length > 0
          resolve(hasReceived ? format() : timedOut ? null : '')
        }
        const timeout = setTimeout(() => finish(true), timeoutMs)
        waiter = (feedback) => {
          if (feedback === null) {
            clearTimeout(timeout)
            finish(true)
            return
          }
          if (expected && !feedback.toolCallId && !feedback.message.trim()) {
            // ai:stream:abort 唤醒当前等待；取消检查会在调用方决定终态。
            clearTimeout(timeout)
            finish(false)
            return
          }
          collect(feedback)
          if (expected) {
            if (isComplete()) {
              clearTimeout(timeout)
              finish(false)
            }
          } else {
            // Legacy callers lack tool IDs; allow nearby async file scans to report
            // together without letting an early empty result hide a later issue.
            if (collectTimeout) clearTimeout(collectTimeout)
            collectTimeout = setTimeout(() => {
              clearTimeout(timeout)
              finish(false)
            }, 100)
          }
        }
      })
    },
  }
}

export function registerAiIpc(ctx: IpcContext, ipc: RegisterHandler): void {
  const credentials = ctx.newApiCredentials
  ipc('ai:key-status', async () => {
    const available = !!credentials?.isAvailable()
    return { available, configured: available && await credentials!.hasCredential(), baseUrl: NEW_API_BASE_URL }
  })
  ipc('ai:key-save', async (_event, value: unknown) => {
    if (!credentials?.isAvailable()) throw new Error('系统安全存储不可用')
    const normalized = typeof value === 'string'
      ? value.trim().replace(/^Bearer\s+/i, '').trim()
      : ''
    if (!/^[!-~]{1,8192}$/.test(normalized)) {
      throw new Error('New API Key 格式无效；请粘贴 API Key 本身，可以带 Bearer 前缀')
    }
    try { await credentials.saveCredential(normalized) } catch { throw new Error('无法安全保存 API Key') }
  })
  ipc('ai:key-delete', async () => {
    if (!credentials) throw new Error('系统安全存储不可用')
    try { await credentials.clearCredential() } catch { throw new Error('无法删除 API Key') }
  })
  ipc('ai:check', () => checkNewApiModel(credentials))

  // AI 审批：界面响应写文件请求（resolver 由 ai:stream 的 beforeToolCall 挂起等待）。
  // 审批与互斥锁都归属「当前活动流」：旧流结束的 finally 只在仍持有所有权时清理，
  // 防止 abort 后新流的状态被旧流 finally 踩踏
  ipc('ai:approval:respond', (_event, response: AiApprovalResponse) => {
    // L6：只接受「当前待审批请求」的响应；过期弹窗/旧请求的响应一律忽略。
    if (response?.requestId && ctx.ai.activeRun?.requestId !== response.requestId) return false
    // 返回是否被接受——渲染层据此提示「审批已过期」，避免 120s 边缘点击被静默忽略
    if (ctx.ai.pendingApproval && response && typeof response.id === 'string' && response.id === ctx.ai.pendingApproval.id) {
      ctx.ai.pendingApproval.resolve(response)
      ctx.ai.pendingApproval = null
      return true
    }
    if (ctx.ai.pendingLspApproval && response && typeof response.id === 'string' && response.id === ctx.ai.pendingLspApproval.id) {
      ctx.ai.pendingLspApproval.resolve(response.approved === true)
      ctx.ai.pendingLspApproval = null
      return true
    }
    return false
  })

  // 只发停止请求，不提前释放锁；ai:stream 的返回值经过 finally 后才是权威终态。
  ipc('ai:stream:abort', (_event, requestId?: unknown) => {
    const run = ctx.ai.activeRun
    if (!run || (typeof requestId === 'string' && requestId !== run.requestId)) return { aborted: false }
    if (run.stopRequested) return { aborted: true, requestId: run.requestId }
    run.stopRequested = true
    run.cancelled.current = true
    run.cancelled.abort?.()
    ctx.ai.feedbackReceiver?.('')
    if (ctx.ai.pendingApproval) {
      ctx.ai.pendingApproval.resolve({ id: ctx.ai.pendingApproval.id, approved: false, requestId: run.requestId })
      ctx.ai.pendingApproval = null
    }
    if (ctx.ai.pendingLspApproval) {
      ctx.ai.pendingLspApproval.resolve(false)
      ctx.ai.pendingLspApproval = null
    }
    return { aborted: true, requestId: run.requestId }
  })

  // M26-3 自纠闭环：渲染层写后质检结果回传（空串 = 无问题）。
  // 只投递给「当前活动流」的等待窗口；无流/已结束返回 false（渲染层忽略）。
  // 消息上限 8KB：防恶意渲染层塞大文本进模型上下文（有费用）
  ipc('ai:feedback', (_event, message: unknown, requestId?: unknown, toolCallId?: unknown) => {
    if (typeof message !== 'string' || message.length > 8 * 1024 || (toolCallId !== undefined && typeof toolCallId !== 'string')) {
      throw new Error('参数错误')
    }
    if (typeof requestId === 'string' && ctx.ai.activeRun?.requestId !== requestId) return false
    if (!ctx.ai.feedbackReceiver) return false
    return ctx.ai.feedbackReceiver(message, typeof toolCallId === 'string' ? toolCallId : undefined)
  })

  // AI 修改历史（任务 2）：快照在 writeFile 工具内记录（rustAgentTools），
  // 这里的两个通道只做「列出 / 恢复」。安全边界与 fs 通道一致：
  // rootPath 必须已登记，relPath 必须相对且解析后在项目根内。
  ipc('ai:history:list', async (_event, rootPath: unknown, relPath: unknown) => {
    const { root, rel } = requireHistoryRelPath(ctx, rootPath, relPath)
    return getHistory().listHistory(root, rel)
  })

  ipc('ai:history:restore', async (_event, rootPath: unknown, relPath: unknown, snapshotId: unknown) => {
    const { root, rel } = requireHistoryRelPath(ctx, rootPath, relPath)
    if (typeof snapshotId !== 'string' || !snapshotId) {
      return { ok: false, message: '无效的历史版本' }
    }
    const entry = await getHistory().getEntry(root, rel, snapshotId)
    if (!entry) {
      return { ok: false, message: '历史版本不存在或已被清理（超过保留上限）' }
    }
    const abs = path.join(root, rel)
    await requireRealInsideRoot(ctx, root, abs)
    if (entry.content === null) {
      // 快照时文件不存在（AI 新建）：恢复 = 删除该文件
      await fs.rm(abs, { force: true })
      return { ok: true, deleted: true }
    }
    // 原子写回（与 fs:writeFile 同一模式：临时文件 + rename，不破坏原文件）。
    // 临时文件落在目标文件同目录内（dirname 已过根 + 链接逃逸校验）
    const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.ra-h-${randomUUID()}.tmp`)
    if (!path.resolve(tmp).startsWith(path.resolve(path.dirname(abs)) + path.sep)) {
      throw new Error('无效的文件路径')
    }
    try {
      await fs.writeFile(tmp, entry.content, 'utf8')
      await fs.rename(tmp, abs)
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => undefined)
      throw err
    }
    return { ok: true }
  })

  ipc('ai:stream', async (event: { sender: { isDestroyed(): boolean; send(channel: string, data: unknown): void } }, params: AiChatParams, projectRoot: unknown) => {
    if (ctx.ai.streamActive) throw new Error('已有 AI 请求正在处理，请稍候再试')
    const requestId = typeof params?.requestId === 'string' && params.requestId ? params.requestId : randomUUID()
    params = { ...params, requestId }
    ctx.ai.streamActive = true
    const inferenceAbort = new AbortController()
    const cancelled: { current: boolean; abort?: () => void } = { current: false, abort: () => inferenceAbort.abort() }
    ctx.ai.cancel = cancelled
    let finishRun!: () => void
    const completion = new Promise<void>((resolve) => { finishRun = resolve })
    const run = { requestId, cancelled, stopRequested: false, completion, finish: finishRun }
    ctx.ai.activeRun = run
    const feedbackChannel = createFeedbackChannel()
    ctx.ai.feedbackReceiver = feedbackChannel.receiver
    const requestStop = () => {
      if (ctx.ai.activeRun !== run) return
      run.stopRequested = true
      cancelled.current = true
      cancelled.abort?.()
      ctx.ai.feedbackReceiver?.('')
      if (ctx.ai.pendingApproval) {
        ctx.ai.pendingApproval.resolve({ id: ctx.ai.pendingApproval.id, approved: false, requestId })
        ctx.ai.pendingApproval = null
      }
      if (ctx.ai.pendingLspApproval) {
        ctx.ai.pendingLspApproval.resolve(false)
        ctx.ai.pendingLspApproval = null
      }
    }
    // 主进程总时长兜底：请求停止但仍等待 ai:stream 的 finally，避免伪造已清理状态。
    const hardKill = setTimeout(requestStop, 15 * 60 * 1000)
    let destroyCleanup: () => void = () => undefined
    try {
      const sender = event.sender
      // 固定通道：单窗口应用，事件只推给发起请求的窗口
      const channel = 'ai:stream'
      const senderWithEvents = sender as unknown as WebContents
      const rejectPendingApprovals = () => {
        requestStop()
      }
      const canObserveDestroy = typeof senderWithEvents.once === 'function'
      if (canObserveDestroy) {
        senderWithEvents.once('destroyed', rejectPendingApprovals)
        destroyCleanup = () => senderWithEvents.removeListener('destroyed', rejectPendingApprovals)
      }
      // 项目根由渲染进程显式传入（持久化是防抖 300ms 写入，主进程读 store 可能拿到旧项目）。
      // 路径不可信，但只能指向用户打开过并已登记的项目。
      if (typeof projectRoot !== 'string' || !ctx.roots.has(normalizePath(projectRoot))) {
        throw new Error('项目未登记，无法使用 AI 工具，请重新打开项目')
      }
      // 消息体上限：恶意渲染层可传超大历史（内存 + API 费用）；200 条 / 2MB
      const messages = Array.isArray(params?.messages) ? params.messages : []
      if (messages.length > AI_CHAT_MAX_MESSAGES) throw new Error(`对话历史过长（超过 ${AI_CHAT_MAX_MESSAGES} 条），请新建对话`)
      let totalChars = 0
      for (const m of messages) {
        if (m && typeof m === 'object' && 'content' in m) totalChars += String((m as { content: unknown }).content ?? '').length
      }
      if (totalChars > AI_CHAT_MAX_BODY_CHARS) throw new Error('对话历史过大（超过 2MB），请缩短本次输入')
      let newApiModel: Awaited<ReturnType<typeof openNewApiModel>>
      try {
        newApiModel = await openNewApiModel(credentials, inferenceAbort.signal, params.model)
      } catch (error) {
        if (cancelled.current) return { requestId, outcome: 'stopped' }
        const message = newApiError(error)
        if (!sender.isDestroyed()) sender.send(channel, { type: 'error', message, requestId })
        return { requestId, outcome: 'error', message }
      }
      try {
        if (cancelled.current) return { requestId, outcome: 'stopped' }
        return await streamAgent(
          sender as unknown as WebContents,
          channel,
          params,
          newApiModel.config,
          projectRoot,
          (id, resolve) => {
            // beforeToolCall 提供请求 id 与 resolve；approval:respond 按 id 匹配。
            // 本流已取消：新到的审批请求直接拒绝，不挂 UI
            if (cancelled.current || ctx.ai.activeRun !== run) {
              resolve({ id, approved: false, requestId })
              return () => undefined
            }
            ctx.ai.pendingApproval = { id, resolve }
            // 返回清除回调：审批超时（ai.ts 120s）时清掉单槽 pendingApproval，
            // 防止过期响应命中旧 id 被误报「已批准」
            return () => {
              if (ctx.ai.pendingApproval?.id === id) ctx.ai.pendingApproval = null
            }
          },
          cancelled,
          feedbackChannel,
          (id, resolve) => {
            if (cancelled.current || ctx.ai.activeRun !== run) {
              resolve(false)
              return () => undefined
            }
            ctx.ai.pendingLspApproval = { id, resolve }
            return () => {
              if (ctx.ai.pendingLspApproval?.id === id) ctx.ai.pendingLspApproval = null
            }
          },
          newApiModel.errorMessage,
        )
      } finally {
        newApiModel.close()
      }
    } finally {
      destroyCleanup()
      clearTimeout(hardKill) // 流结束：取消强杀计时器
      // 所有权判断：只有本流仍是「当前活动流」时才清理全局状态——
      // abort 后用户已启动新流时，旧流的 finally 不能踩踏新流的审批/锁
      if (ctx.ai.activeRun === run) {
        ctx.ai.cancel = null
        ctx.ai.streamActive = false
        ctx.ai.pendingApproval = null
        ctx.ai.pendingLspApproval = null
        ctx.ai.feedbackReceiver = null
        ctx.ai.activeRun = null
      }
      finishRun()
    }
  })
}
