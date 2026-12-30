/**
 * IPC 注入上下文（M40 巨型文件拆分批次 B1）：
 * 各域注册函数共享的依赖与可变状态（集中在一处，可注入、可断言）。
 * 本文件不 import 任何 IPC 域文件——依赖方向始终是 域文件 → ipcContext。
 */
import type { App, Dialog, Shell, WebContents } from 'electron'
import type { JsonStore } from './store'
import type { SecureCredentials } from './secureCredentials'
import type { CommunityAuthService } from './communityAuth'
import { createKnowledgePack } from './knowledgePack'
import type { AiApprovalResponse } from '../src/types/ai'
import type { EngineDlcGrant } from './engineDlcTrust'

export type { RegisterHandler } from './ipcTypes'

/** 各域注册函数共享的依赖与可变状态（集中在一处，可注入、可断言） */
export interface IpcContext {
  /** 本地 JSON 存储（信任锚也存这里） */
  store: JsonStore
  /** 知识包（数据文件读取/更新/回滚） */
  knowledgePack: ReturnType<typeof createKnowledgePack>
  /** 已登记允许操作的项目根目录（规范化后的绝对路径） */
  roots: Set<string>
  /** 允许读取的媒体路径集合（仅对话框/自写文件来源） */
  media: Set<string>
  /** 已登记信任的插件目录（插件 id → 根目录绝对路径，规范化后）；仅导入流程写入 */
  pluginDirs: Map<string, string>
  /** M42 引擎渲染 DLC 的授权集合（DLC id → 授权时的入口指纹）；仅授权流程写入 */
  engineDlc: { enabled: Map<string, EngineDlcGrant> }
  /** 打包/优化/全局操作互斥（批量 IO，防并发互相覆盖） */
  packing: { active: boolean }
  /** 背景音乐源（会话内登记，mod:create 只接受集合内文件） */
  musicSources: Set<string>
  /** 本会话导入创建的目录（mod:discardImport 只清理这些） */
  importedDirs: Set<string>
  /** 退出/关闭流程共享状态 */
  lifecycle: {
    /** before-quit 已进入退出流程（installUpdate 不再弹框、close 直接放行） */
    quitting: boolean
    /** 渲染层落盘确认 resolve（app:flush-done 触发） */
    flushResolve: (() => void) | null
    /** before-quit 落盘确认超时兜底 */
    flushConfirmTimer: ReturnType<typeof setTimeout> | null
    /** 窗口 close 落盘兜底定时器 */
    closeFlushTimer: ReturnType<typeof setTimeout> | null
    /** 窗口 close 路径：渲染层 flush 完成后的销毁回调（仅 close 流程挂起，执行后置空） */
    closeFlushResolve: (() => void) | null
  }
  /** AI 流互斥与审批（ai:* 处理器共享；跨通道状态集中在 ctx 才能注入/断言） */
  ai: {
    pendingApproval: { id: string; resolve: (r: AiApprovalResponse) => void } | null
    pendingLspApproval: { id: string; resolve: (approved: boolean) => void } | null
    streamActive: boolean
    cancel: { current: boolean; abort?: () => void } | null
    /** M26-3 自纠闭环：当前流的质检反馈接收器（ai:feedback → 当前流；无流时返回 false） */
    feedbackReceiver: ((message: string, toolCallId?: string) => boolean) | null
    /** 当前运行的身份与权威完成边界；停止请求不会提前清除此对象 */
    activeRun: {
      requestId: string
      cancelled: { current: boolean; abort?: () => void }
      stopRequested: boolean
      completion: Promise<void>
      finish: () => void
    } | null
  }
  /** Electron 对话框（测试注入假实现） */
  dialog: Pick<Dialog, 'showOpenDialog' | 'showSaveDialog' | 'showMessageBox'>
  /** 系统能力（测试注入假实现）。openPath 用于「打开 DLC 目录」（只读操作，无写风险） */
  shell: Pick<Shell, 'trashItem' | 'openPath'>
  /** 应用信息（测试注入假实现） */
  app: Pick<App, 'getVersion' | 'getPath'>
  /** 自动更新（依赖 electron-updater，测试注入假实现） */
  updater: {
    checkForUpdates: () => Promise<void>
    downloadUpdate: () => Promise<void>
    quitAndInstall: () => void
    isPackaged: () => boolean
  }
  /** 窗口访问（app:flush-done 销毁窗口用；测试注入假实现） */
  windows: {
    getAllWindows: () => Array<{ isDestroyed(): boolean; destroy(): void; webContents?: Pick<WebContents, 'isDestroyed' | 'mainFrame' | 'getURL' | 'send'> }>
  }
  /**
   * M42：执行 .js/.mjs/.cjs 入口的引擎 DLC 时用的 JS 运行时。
   * 生产环境是 Electron 自己的二进制（配合 ELECTRON_RUN_AS_NODE=1 以纯 Node 方式运行）；
   * 测试可注入真实 node 路径——Android/Termux 上 process.execPath 指向动态链接器而非 node。
   */
  nodeRuntime: string
  /** 云书包恢复按项目根互斥（正在执行 cloudbag:restore 三阶段的规范化根集合）：
   * 同根并发恢复会让「备份→写盘→移走→失败回滚」交错，产出两棵远端树的混合工作树；
   * 不同根可并行（packing 是全局单布尔，覆盖不了多项目并行场景）。 */
  cloudbagRestores: Set<string>
  /** 设备配对认证（主进程私有令牌；渲染层只拿公开状态） */
  newApiCredentials: SecureCredentials | null
  communityAuth: CommunityAuthService | null
}

/** 组装上下文：外部传入真实/假能力，可变状态在此初始化 */
export function createIpcContext(deps: {
  store: JsonStore
  knowledgePack: ReturnType<typeof createKnowledgePack>
  dialog: IpcContext['dialog']
  shell: IpcContext['shell']
  app: IpcContext['app']
  updater: IpcContext['updater']
  windows: IpcContext['windows']
  /** M42：跑 .js 入口 DLC 的 JS 运行时；缺省用当前进程可执行文件（生产=Electron 二进制） */
  nodeRuntime?: string
  newApiCredentials?: SecureCredentials
  communityAuth?: CommunityAuthService | null
}): IpcContext {
  return {
    ...deps,
    nodeRuntime: deps.nodeRuntime ?? process.execPath,
    roots: new Set<string>(),
    media: new Set<string>(),
    pluginDirs: new Map<string, string>(),
    engineDlc: { enabled: new Map<string, EngineDlcGrant>() },
    packing: { active: false },
    musicSources: new Set<string>(),
    importedDirs: new Set<string>(),
    lifecycle: { quitting: false, flushResolve: null, flushConfirmTimer: null, closeFlushTimer: null, closeFlushResolve: null },
    ai: { pendingApproval: null, pendingLspApproval: null, streamActive: false, cancel: null, feedbackReceiver: null, activeRun: null },
    cloudbagRestores: new Set<string>(),
    newApiCredentials: deps.newApiCredentials ?? null,
    communityAuth: deps.communityAuth ?? null,
  }
}

export type { WebContents }
