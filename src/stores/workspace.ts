/**
 * 全局状态仓库（Zustand）：整个应用唯一的「数据中枢」。
 * - 界面组件只从这里读取/修改状态，不直接碰文件系统；
 * - 所有持久化动作（设置、项目、对话）都会自动写入本地存储；
 * - 测试时传入 Mock 桥即可验证完整业务流。
 *
 * M26 重构：状态与动作按领域拆到 slices/ 下（aiSlice 对话流 / projectSlice 项目与编辑器 /
 * conversationSlice 对话管理 / uiSlice 通知与弹窗），本文件只保留：
 * 组合根（createWorkspaceStore）、跨领域基建（persist/flushPersist）、init、选择器。
 */
import { create } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import type { BridgeApi, CommunityAuthStatus, CommunityAuthUser } from '../types/bridge'
import { getBridge } from '../services/bridge'
import { DEFAULT_SETTINGS, sanitizeSettings } from '../utils/settings'
import { lastConversationInProject, sortConversations } from '../utils/conversation'
import { createAiSlice } from './slices/aiSlice'
import { createConversationSlice } from './slices/conversationSlice'
import { createProjectSlice } from './slices/projectSlice'
import { createUiSlice } from './slices/uiSlice'
import type { WorkspaceStore, WorkspaceStoreState } from './types'

export type { WorkspaceStore, WorkspaceStoreState, WorkspaceStoreActions, ConfirmRequest, EditorPosition, NonSettingsSurface, WorkspaceSurface } from './types'

function mapBridgeAuthState(state: CommunityAuthStatus['state']): 'signed_out' | 'signed_in' | 'checking' | 'error' {
  if (state === 'signed-in') return 'signed_in'
  if (state === 'unavailable') return 'error'
  return 'signed_out'
}

function mapBridgeUser(user: CommunityAuthUser | undefined) {
  return user
    ? {
        id: user.id,
        username: user.username,
        display_name: user.displayName,
        avatar_url: user.avatarUrl,
        ...(user.email ? { email: user.email } : {}),
        ...(user.emailVerified !== undefined ? { email_verified: user.emailVerified } : {}),
        ...(user.role !== undefined ? { role: user.role } : {}),
        ...(user.status !== undefined ? { status: user.status } : {}),
      }
    : null
}

/** 持久化裁剪后仍超限的提示标志（本次会话只提示一次，防噪音） */
let trimNotified = false

export function createWorkspaceStore(bridge: BridgeApi) {
  let persistTimer: ReturnType<typeof setTimeout> | null = null
  // L1：init 幂等（StrictMode 双挂载/重复调用只执行一次，避免重复订阅更新事件）
  let initPromise: Promise<void> | null = null
  let authGeneration = 0

  return create<WorkspaceStore>()((set, get) => {
    async function authenticateCommunity(request: () => Promise<CommunityAuthStatus>): Promise<boolean> {
      const current = get().communityAuth
      if (current.status === 'loading' || current.status === 'checking') return false
      const generation = ++authGeneration
      set({ communityAuth: { status: 'loading', user: current.user, error: null } })
      try {
        const result = await request()
        if (generation !== authGeneration) return false
        const status = mapBridgeAuthState(result.state)
        set({ communityAuth: { status, user: mapBridgeUser(result.user), error: null } })
        return status === 'signed_in'
      } catch (error) {
        if (generation === authGeneration) {
          set({ communityAuth: {
            status: current.status === 'signed_in' ? 'signed_in' : 'error',
            user: current.user,
            error: error instanceof Error ? error.message : String(error),
          } })
        }
        return false
      }
    }

    function persist(): void {
      const s = get()
      if (persistTimer) clearTimeout(persistTimer)
      persistTimer = setTimeout(() => {
        // IPC 通道级失败（窗口销毁途中等）不产生 unhandled rejection；
        // 真实拒绝（如 store 超限）要提示，避免对话/项目记录静默丢失
        void bridge.store.set('settings', s.settings).catch(() => undefined)
        void persistWorkspace({
          projects: s.projects,
          activeProjectId: s.activeProjectId,
          conversations: s.conversations,
          lastActiveConversationByProject: s.lastActiveConversationByProject,
          bookmarks: s.bookmarks,
        })
      }, 300)
    }

    /** 写 workspace 持久化：被主进程以「过大」拒绝时，按对话裁剪旧消息后重试一次。
     * 长期使用 AI 后对话历史可能超 50MB 上限——整体拒绝会让项目列表/收藏一起停止落盘。 */
    async function persistWorkspace(payload: Parameters<BridgeApi['store']['set']>[1]): Promise<void> {
      const doSet = () => bridge.store.set('workspace', payload)
      try {
        await doSet()
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (!/过大|超过/.test(msg)) {
          get().notify(`数据保存失败，部分内容可能未写入：${msg}`)
          return
        }
        // 超限：基于重试时的最新 store 状态裁剪，避免异步等待期间覆盖流式追加的新消息。
        const latest = get()
        const latestConversations = latest.conversations
        const trimmedConversations = latestConversations.map((c) => ({
          ...c,
          messages: c.messages.length > 100 ? c.messages.slice(-100) : c.messages,
        }))
        const trimmed = {
          projects: latest.projects,
          activeProjectId: latest.activeProjectId,
          conversations: trimmedConversations,
          lastActiveConversationByProject: latest.lastActiveConversationByProject,
          bookmarks: latest.bookmarks,
        }
        try {
          await bridge.store.set('workspace', trimmed)
          // 只裁剪仍与重试快照共享同一 messages 数组的对话；异步期间继续更新的内容保留在内存中。
          const trimmedById = new Map(trimmedConversations.map((c) => [c.id, c]))
          const snapshotById = new Map(latestConversations.map((c) => [c.id, c]))
          set({
            conversations: get().conversations.map((conversation) => {
              const snapshot = snapshotById.get(conversation.id)
              const trimmedConversation = trimmedById.get(conversation.id)
              return snapshot && trimmedConversation && conversation.messages === snapshot.messages
                ? trimmedConversation
                : conversation
            }),
          })
          get().notify('对话历史过长，已自动保留每个对话最近 100 条消息')
        } catch (err2) {
          // 裁剪后仍超限：本次会话只提示一次（每次 persist 都弹会形成噪音）
          if (!trimNotified) {
            trimNotified = true
            get().notify(`数据保存失败（对话历史过大且裁剪后仍超限）：${err2 instanceof Error ? err2.message : String(err2)}`)
          }
        }
      }
    }

    /** LOW-3b：应用关闭前同步落盘（取消防抖立即写入，主进程 before-quit 再兜底 flush）。
     * 两个键独立写：settings 失败不阻断 workspace（否则退出时项目/对话整块丢失） */
    async function flushPersist(): Promise<void> {
      if (persistTimer) {
        clearTimeout(persistTimer)
        persistTimer = null
      }
      const s = get()
      const results = await Promise.allSettled([
        bridge.store.set('settings', s.settings),
        persistWorkspace({
          projects: s.projects,
          activeProjectId: s.activeProjectId,
          conversations: s.conversations,
          lastActiveConversationByProject: s.lastActiveConversationByProject,
          bookmarks: s.bookmarks,
        }),
      ])
      for (const r of results) {
        if (r.status === 'rejected') {
          get().notify(`数据保存失败，部分内容可能未写入：${r.reason instanceof Error ? r.reason.message : String(r.reason)}`)
        }
      }
    }

    return {
      // ── 初始状态（各 slice 只提供动作，状态默认值集中在组合根）──
      ready: false,
      version: '0.1.0',
      settings: DEFAULT_SETTINGS,
      projects: [],
      activeProjectId: null,
      conversations: [],
      lastActiveConversationByProject: {},
      activeConversationId: null,
      aiContextDrafts: {},
      aiComposerRequest: null,
      treeRoot: null,
      treeError: null,
      bookmarks: [],
      openTabs: [],
      activeTabId: null,
      editorPos: { line: 1, col: 1 },
      editorSelection: null,
      settingsOpen: false,
      settingsTab: 'appearance',
      settingsReturnSurface: 'editor',
      commandOpen: false,
      drawerSide: null,
      activeSurface: 'editor',
      cloudBagSlug: null,
      cloudBagSection: 'files',
      communityAuth: { status: 'checking', user: null, error: null },
      codeTableOpen: false,
      versionDiffOpen: false,
      relationGraphOpen: false,
      templateLibraryOpen: false,
      gitInfoOpen: false,
      gitPanelOpen: false,
      aiPanelOpen: false,
      rightPanelTab: null,
      gitSummary: null,
      // 磁盘内容变更计数（保存/回滚/解决冲突后 +1）：Git 面板订阅它自动刷新
      gitChangeTick: 0,
      unitLibraryOpen: false,
      valueTypeOpen: false,
      turretEditorOpen: false,
      confirm: null,
      toast: null,
      aiStreamingConversationId: null,
      aiStopping: false,
      pendingApproval: null,
      pendingLspApproval: null,
      editorJump: null,
      modDialog: null,
      modPackTask: null,
      modCheckResult: null,
      modPreflight: null,
      modReport: null,
      modReportOpen: false,
      modReportBusy: false,
      modReportError: null,
      modReportProgress: null,
      optimizeItems: null,
      optimizeError: null,
      translationRepairItems: null,
      translationRepairError: null,
      updateState: { status: 'idle' },

      // ── 领域切片（按域拆分，见 slices/）──
      ...createUiSlice()(set, get),
      async refreshCommunityAuth() {
        // 离线模式不被后台刷新顶回登录页；「登录社区」会先显式退出离线态
        if (get().communityAuth.status === 'offline') return
        const generation = ++authGeneration
        const bridgeAuth = bridge.auth
        if (!bridgeAuth) {
          set({ communityAuth: { status: 'signed_out', user: null, error: null } })
          return
        }
        const previousUser = get().communityAuth.user
        set({ communityAuth: { status: 'checking', user: previousUser, error: null } })
        try {
          const status = await bridgeAuth.status()
          if (generation !== authGeneration) return
          const mappedUser = mapBridgeUser(status.user)
          const nextStatus = mapBridgeAuthState(status.state)
          set({ communityAuth: { status: nextStatus, user: mappedUser ?? (nextStatus === 'signed_in' ? previousUser : null), error: null } })
        } catch (error) {
          if (generation !== authGeneration) return
          set({ communityAuth: { status: previousUser ? 'signed_in' : 'error', user: previousUser, error: previousUser ? null : (error instanceof Error ? error.message : String(error)) } })
        }
      },
      async loginCommunity(username: string, password: string) {
        return authenticateCommunity(() => {
          if (!bridge.auth) throw new Error('云仓库登录仅支持桌面端')
          return bridge.auth.login(username.trim(), password)
        })
      },
      async registerCommunity(input: { username: string; password: string; email?: string; verificationCode?: string }) {
        return authenticateCommunity(() => {
          if (!bridge.auth) throw new Error('云仓库注册仅支持桌面端')
          return bridge.auth.register(input)
        })
      },
      async requestCommunityEmailVerification(email: string) {
        const bridgeAuth = bridge.auth
        if (!bridgeAuth) throw new Error('云仓库注册仅支持桌面端')
        await bridgeAuth.requestEmailVerification(email)
      },
      async logoutCommunity() {
        const generation = ++authGeneration
        if (bridge.auth) {
          try { await bridge.auth.logout() } catch { /* 本地仍清除会话 */ }
        }
        if (generation === authGeneration) set({ communityAuth: { status: 'signed_out', user: null, error: null } })
      },
      /** 离线使用（v0.3.7 用户需求）：服务器不可达/暂不想登录也能进本地编辑器。 */
      enterOfflineMode() {
        authGeneration += 1 // 使在途的会话检查失效
        // 保留已有 user 仅作本地显示；离线状态下社区写操作仍需服务端登录
        set({ communityAuth: { status: 'offline', user: get().communityAuth.user, error: null } })
      },
      /** 离线模式中从社区面板回到登录页 */
      openLoginScreen() {
        const generation = ++authGeneration
        if (generation === authGeneration) set({ communityAuth: { status: 'signed_out', user: null, error: null } })
      },
      ...createConversationSlice({ persist })(set, get),
      ...createAiSlice({ bridge, persist })(set, get),
      ...createProjectSlice({ bridge, persist })(set, get),

      async init() {
        // 幂等：进行中/已完成都直接返回，避免重复订阅更新事件；
        // 失败后重置 initPromise，允许后续重试（否则永久卡在「正在启动…」）
        if (initPromise) return initPromise
        initPromise = (async () => {
          const [settings, workspace, info] = await Promise.all([
            bridge.store.get('settings'),
            bridge.store.get('workspace'),
            bridge.appInfo(),
          ])
          const ws = (workspace ?? {}) as Partial<Pick<WorkspaceStoreState, 'projects' | 'activeProjectId' | 'conversations' | 'lastActiveConversationByProject' | 'bookmarks'>>
          const projects = Array.isArray(ws.projects) ? ws.projects : []
          const activeProjectId = projects.find((project) => project.id === ws.activeProjectId)?.id ?? null
          const conversations = Array.isArray(ws.conversations) ? ws.conversations : []
          const lastActiveConversationByProject = ws.lastActiveConversationByProject && typeof ws.lastActiveConversationByProject === 'object'
            ? ws.lastActiveConversationByProject
            : {}
          set({
            version: info?.version ?? '0.1.0',
            settings: sanitizeSettings(settings),
            projects,
            activeProjectId,
            conversations,
            lastActiveConversationByProject,
            activeConversationId: lastConversationInProject(conversations, lastActiveConversationByProject, activeProjectId),
            bookmarks: Array.isArray(ws.bookmarks)
              ? (ws.bookmarks as Array<{ path?: string; name?: string; projectId?: string; isDirectory?: boolean }>)
                  // 旧版本收藏没有 projectId/isDirectory：无法归属项目，丢弃避免误操作
                  .filter((b) => typeof b.projectId === 'string' && typeof b.path === 'string')
                  .map((b) => ({ path: b.path as string, name: b.name ?? '', projectId: b.projectId as string, isDirectory: b.isDirectory ?? false }))
              : [],
          })
          const roots = get().projects.map((p) => p.rootPath)
          await bridge.project.registerRoots(roots)
          await get().refreshTree()
          set({ ready: true })
          void get().refreshCommunityAuth()

          // M6：订阅主进程的自动更新事件（设置 → 关于 展示状态）
          bridge.app.onUpdateEvent((event) => {
            if (event.type === 'update_available') set({ updateState: { status: 'available', version: event.version } })
            if (event.type === 'update_not_available') set({ updateState: { status: 'not_available', message: `已是最新版本（v${event.currentVersion}）` } })
            if (event.type === 'download_progress') set({ updateState: { status: 'downloading', percent: event.percent } })
            if (event.type === 'downloaded') set({ updateState: { status: 'downloaded', version: event.version } })
            if (event.type === 'update_error') set({ updateState: { status: 'error', message: event.message } })
          })
        })()
        // 失败：重置幂等标记（允许重试），错误抛给调用方处理
        initPromise = initPromise.catch((err) => {
          initPromise = null
          throw err
        })
        return initPromise
      },

      flushPersist,
    }
  })
}

/** 应用默认使用的全局仓库（真实桥） */
export const useWorkspaceStore = createWorkspaceStore(getBridge())

export const useSortedConversations = (projectId: string | null) =>
  useWorkspaceStore(
    useShallow((s) => {
      const list = projectId ? s.conversations.filter((c) => c.projectId === projectId) : []
      return sortConversations(list)
    }),
  )
