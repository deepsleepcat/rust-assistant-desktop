/**
 * 界面进程（React）与主进程（Electron）之间的通信契约。
 * 所有文件操作都必须携带 rootPath（项目根目录），主进程会校验路径范围。
 */
import type { AiChatParams, AiCheckResult, AiHistoryMeta, AiProviderInfo, AiSettings, AiStreamEvent } from './ai'
import type { PluginFile, PluginImportKind, PluginManifest } from '../features/plugins'

export interface CheckLocation {
  file: string
  line?: number
}

export interface ModCheckIssue {
  file: string
  level: 'error' | 'warning' | 'info'
  message: string
  locations?: CheckLocation[]
}

export interface GamePreflightIssue {
  severity: 'error' | 'warning'
  message: string
  file?: string
  locations?: CheckLocation[]
}

export interface GamePreflightResult {
  ok: boolean
  issues: GamePreflightIssue[]
}

export interface DirEntry {
  name: string
  path: string
  isDirectory: boolean
  size: number
  mtimeMs: number
}

export interface ReadFileResult {
  content: string
  hasBom: boolean
  mtimeMs: number
  size: number
}

/** 项目内文件名搜索结果（轻量路径，不传文件内容）。 */
export interface ProjectSearchResult {
  entries: Array<{ path: string; relativePath: string; name: string }>
  truncated: boolean
}

export interface ScanResourcesOptions {
  includeText?: boolean
}

export interface ScanResourcesResult {
  files: string[]
  unitNames: string[]
  contents?: Record<string, string>
}

/** M38：翻译损坏恢复预览中的单行变更。 */
export interface TranslationRepairChange {
  line: number
  kind: 'section' | 'key' | 'boolean' | 'logic'
  before: string
  after: string
}

/** M38：单个文件的翻译损坏恢复预览。 */
export interface TranslationRepairPreview {
  path: string
  digest: string
  changeCount: number
  changes: TranslationRepairChange[]
}

export interface TranslationRepairScanResult {
  files: TranslationRepairPreview[]
  scanned: number
  skipped: number
  truncated: boolean
}

export interface TranslationRepairSelection {
  path: string
  digest: string
}

export interface TranslationRepairApplyResult {
  done: number
  skipped: number
  failed: number
  changedPaths: string[]
}

export interface OpenedProject {
  rootPath: string
  name: string
}

/** 导入来源：压缩模组包或已有模组文件夹。 */
export type ModImportKind = 'archive' | 'folder'

export interface StoreApi {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

export interface PluginImportSelection {
  source: PluginImportKind
  manifest: PluginManifest
  files: ReadonlyArray<PluginFile>
}

/** 插件自带资源内容：图片给 data URL（可直接喂 <img>/Canvas），文本给原文 */
export interface PluginResourceImage {
  kind: 'image'
  dataUrl: string
}
export interface PluginResourceText {
  kind: 'text'
  text: string
}
export type PluginResourcePayload = PluginResourceImage | PluginResourceText

export interface PluginApi {
  /** 对话框选择后由主进程验证、检查冲突并原子提交安装与资源授权；用户取消返回 null */
  importLocal(): Promise<PluginImportSelection | null>
  /** 卸载插件时注销主进程的目录信任锚（未登记视为幂等） */
  forgetLocal(pluginId: string): Promise<void>
  /** 读取导入时已逐项验证的声明资源；白名单与真实路径守卫同时限制访问 */
  readResource(pluginId: string, relPath: string): Promise<PluginResourcePayload>
}

// ── M42 引擎渲染 DLC ──────────────────────────────────────────────────
// 宿主只提供「插座」：用户自己把渲染 DLC 放进 <userData>/engine-dlc/，
// 授权后可被单位预览调用。以下接口没有任何字段能让渲染层指定可执行文件或路径。

/** 目录里一个 DLC 的展示与可用状态（不含任何路径：路径只存在于主进程） */
export interface EngineDlcEntry {
  id: string
  name: string
  version: string
  description: string
  /** 用户是否已授权运行（授权记录存在且入口指纹仍匹配） */
  enabled: boolean
  /** 授权记录仍存在（损坏或已移除的 DLC 也能撤销）。 */
  granted?: boolean
  /** 是否可直接用于渲染（清单合法 + 入口存在 + 已授权） */
  runnable: boolean
  /** 0.2.3+：支持按任意角度（degree）原生渲染；缺省 false 时宿主用贴图残余旋转兜底 */
  angle?: boolean
  /** 不可用原因（仅当 runnable=false） */
  problem?: string
}

export interface EngineDlcListResult {
  /** 指定目录的绝对路径（用于界面展示「把 DLC 放到这里」） */
  dir: string
  dlcs: EngineDlcEntry[]
}

/** 引擎渲染请求：只描述「要画什么」，不含任何可执行文件信息 */
export interface EngineDlcRenderRequest {
  requestId?: string
  unitFile: string
  /** 缺省时读取磁盘；显式空字符串表示编辑器里的空文档。 */
  unitContent?: string
  projectRoot: string
  gamePath: string
  frame: number
  /** 动画时间轴（毫秒）：设置后按时间轴渲染，与 frame 互斥；null/缺省 = 静态帧 */
  timeMs?: number | null
  /** 队伍号：-1 = 默认贴图，0..9 = 原版十色（0 绿 1 红 2 蓝…） */
  team?: number
  /** 请求回传炮塔锚点/坐标映射元数据（会话路径才有；旧 DLC 冷路径无） */
  includeMeta?: boolean
  direction: number
  /** 0.2.3+：任意机体角度（度，顺时针，0 = 贴图原始朝向）。给定后引擎按该角度原生渲染，direction 仅作旧版兼容。 */
  angle?: number | null
  animationState: 'idle' | 'moving' | 'attack'
  showWreck: boolean
  width: number
  height: number
}

export interface EngineDlcRenderMeta {
  /** 炮塔锚点（像素坐标，imageX/imageY 直接可用于叠加层定位） */
  turrets?: EngineDlcSessionFrame['turrets']
  /** 引擎相机坐标映射（imageX = originX + pixelsPerUnit * worldX） */
  coordinateMapping?: EngineDlcSessionFrame['coordinateMapping']
  /** 0.2.3+：本帧实际生效的机体角度（度）；缺省 = 旧 DLC/冷路径未应用 angle */
  bodyAngle?: number
}

export type EngineDlcRenderResult =
  | ({ ok: true; dataUrl: string } & EngineDlcRenderMeta)
  | { ok: false; reason: string }

// ── 0.2.2 常驻会话（炮塔拖动实时预览）─────────────────────────────────
// 会话只收「要画什么/怎么改」；DLC 的选择与可执行路径全部由主进程决定。

/** DLC 会话返回的一帧（RGBA8 top-down 直 alpha，stride = width*4） */
export interface EngineDlcSessionFrame {
  ok: true
  status: 'rendered' | 'stale' | 'superseded'
  generation: number
  latestGeneration?: number
  size: { width: number; height: number }
  stride?: number
  pixelFormat?: string
  rowOrder?: string
  premultipliedAlpha?: boolean
  coordinateMapping?: { originX: number; originY: number; pixelsPerUnit: number; yDirection: number }
  worldBounds?: { x: number; y: number; width: number; height: number }
  turrets?: Array<{
    index: number
    iniX: number
    iniY: number
    worldX: number
    worldY: number
    imageX: number
    imageY: number
    directionDegrees: number
  }>
  animation?: unknown
  timing?: Record<string, number>
  /** 0.2.3+：本帧实际生效的机体角度（度） */
  bodyAngle?: number
  /** RGBA 原始像素（顶层向下、紧密行）；superseded/stale 帧可能为空 */
  pixels: Uint8Array
  bytes: number
  sha256?: string
}

export type EngineDlcSessionResult = { ok: true; frame: EngineDlcSessionFrame } | { ok: false; reason: string }

/** 会话视图（编辑器固定静态模式；不接受 frame/timeMs/turretAngle） */
export interface EngineDlcSessionView {
  direction?: number
  /** 0.2.3+：任意机体角度（度）；缺省 = 按 direction 档位 */
  angle?: number | null
  animationState?: 'idle' | 'moving' | 'attack'
  showWreck?: boolean
  team?: number
  position?: { x: number; y: number }
}

/** 炮塔位置覆盖：把 DLC 返回的炮塔锚点移动到目标世界坐标（INI 逆映射在 DLC 内完成） */
export interface EngineDlcTurretOverride {
  index: number
  worldX: number
  worldY: number
}

/** 由 DLC 提供的背景贴图种类（0.2.4+；主进程只接受这几个白名单值） */
export type EngineDlcBackgroundKind = 'grass' | 'sand' | 'sea' | 'snow' | 'stone'

export interface EngineDlcApi {
  /** 列出指定目录里的 DLC 及各自状态 */
  list(): Promise<EngineDlcListResult>
  /** 在系统文件管理器里打开指定目录（不存在则创建） */
  openDir(): Promise<{ ok: boolean; message?: string; dir: string }>
  /** 0.2.4+：读取 DLC 提供的背景贴图（草/沙/海/雪/石），无则 ok:false */
  background?(kind: EngineDlcBackgroundKind): Promise<{ ok: true; dataUrl: string } | { ok: false; reason: string }>
  /** 授权/撤销某个 DLC 的运行许可（授权会弹主进程系统确认框） */
  grant(dlcId: string, enabled: boolean): Promise<{ ok: boolean; enabled?: boolean; name?: string; message?: string }>
  /** 调用已授权的引擎 DLC 渲染一张单位预览图 */
  render(request: EngineDlcRenderRequest): Promise<EngineDlcRenderResult>
  cancel(requestId: string): Promise<EngineDlcRenderResult>
  /** 打开常驻渲染会话（0.2.2+；每个编辑器窗口最多一个，重复打开会先关旧会话） */
  sessionOpen?(request: {
    unitFile: string
    unitContent?: string
    projectRoot: string
    view?: EngineDlcSessionView
    size?: { width: number; height: number }
  }): Promise<EngineDlcSessionResult>
  /** 会话增量更新（视图/尺寸/炮塔覆盖） */
  sessionUpdate?(request: {
    view?: EngineDlcSessionView
    size?: { width: number; height: number }
    turretOverrides?: EngineDlcTurretOverride[]
    turretOverridesReset?: boolean
  }): Promise<EngineDlcSessionResult>
  /** 关闭当前窗口的常驻会话（幂等） */
  sessionClose?(): Promise<{ ok: boolean }>
}

/** 受限社区 HTTP 代理：仅 Electron 真桥提供，用于跨域部署未配置 CORS 时的桌面端访问。 */
export interface CommunityRequest {
  url: string
  method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  headers?: Record<string, string>
  /** Main process injects its encrypted community credential when true. */
  authenticated?: boolean
  body?: string
  /** multipart 附件上传（仅白名单上传端点）；fields 为附加表单字段（如云书包 blobs 的 sha256/session_id） */
  upload?: { name: string; type: string; bytes: ArrayBuffer; fields?: Record<string, string> }
}

export interface CommunityResponse {
  status: number
  headers: Record<string, string>
  body: ArrayBuffer
}

export interface CommunityAuthUser {
  id: number
  username: string
  displayName?: string
  avatarUrl?: string
  email?: string
  emailVerified?: boolean
  role?: number
  status?: number
}

export type CommunityAuthState = 'unavailable' | 'signed-out' | 'signed-in'

export interface CommunityAuthStatus {
  state: CommunityAuthState
  user?: CommunityAuthUser
}

export interface AuthApi {
  status(): Promise<CommunityAuthStatus>
  /** 账号密码登录：密码透传给主进程换取会话，明文与令牌都不会出现在返回值里。 */
  login(username: string, password: string): Promise<CommunityAuthStatus>
  /** 邮箱验证码注册：成功即登录（注册响应与登录同构，令牌进主进程 safeStorage）。 */
  register(input: { username: string; password: string; email?: string; verificationCode?: string }): Promise<CommunityAuthStatus>
  /** 请求注册邮箱验证码（服务端限频 3 次/10 分钟/IP+邮箱）。 */
  requestEmailVerification(email: string): Promise<void>
  logout(): Promise<CommunityAuthStatus>
}

export type GameRunState = 'idle' | 'starting' | 'running' | 'exited' | 'failed' | 'log-unavailable'

export interface GameLogError {
  id: string
  severity: 'error' | 'warning' | 'unknown'
  message: string
  rawText: string
  filePath: string | null
  displayPath: string | null
  line: number | null
  column: number | null
  sourceLogPath: string
  canJump: boolean
}

export interface GameRunSession {
  sessionId: string
  state: GameRunState
  pid: number | null
  startedAt: number
  endedAt: number | null
  exitCode: number | null
  logPath: string | null
  logStale: boolean
  errors: GameLogError[]
  lastReadAt: number | null
  projectRoot: string | null
  collection: {
    status: 'disabled' | 'attaching' | 'recording' | 'stopped' | 'failed'
    errorCode: string | null
    recordDir: string | null
  }
}

export interface GameEvent {
  type: 'status' | 'errors'
  session: GameRunSession
}

export interface ModCreateInput {
  name?: string
  title: string
  description?: string
  author?: string
  version?: string
  thumbnail?: string
  musicFiles?: string[]
  musicExclusive?: boolean
  updateUrl?: string
}

export interface BridgeApi {
  platform: string
  windowControl?(action: 'minimize' | 'maximize' | 'close'): void
  appInfo(): Promise<{ version: string; platform: string }>
  /** M6 自动更新（更新包托管在 GitHub Releases） */
  app: {
    checkUpdate(): Promise<{ skipped: boolean; message?: string }>
    downloadUpdate(): Promise<{ skipped: boolean }>
    installUpdate(): Promise<boolean>
    onUpdateEvent(callback: (event: import('./ai').UpdateEvent) => void): () => void
    /** LOW-3b：窗口关闭前事件（渲染层借此立即落盘） */
    onBeforeClose(callback: () => void): () => void
    /** LOW-3b：渲染层落盘完成确认（主进程收到后销毁窗口） */
    confirmClose(): Promise<boolean>
  }
  store: StoreApi
  plugins?: PluginApi
  /** M42 引擎渲染 DLC（单位预览的画面只由引擎渲染产生；DLC 安装到指定目录并授权后使用） */
  engineDlc?: EngineDlcApi
  community?: {
    request(request: CommunityRequest): Promise<CommunityResponse>
  }
  /** Optional browser-auth integration; absent in the current Electron build. */
  auth?: AuthApi
  /** 云书包（社区模组仓库）受限主进程能力：把服务端打包的 .rwmod 安全恢复进已登记项目。 */
  cloudbag?: {
    /** 上传专用 .wav 字节：主进程从已登记根读取，MP4/M4A 伪 WAV 在临时目录转码，不改源文件。 */
    readWavForUpload?(rootPath: string, filePath: string): Promise<{ bytes: ArrayBuffer; size: number }>
    /** 有限大小 .rwmod 包另存为；路径仅来自原生对话框，写盘完成才返回成功。 */
    saveRwmod?(filename: string, bytes: ArrayBuffer): Promise<{ canceled: true } | { canceled: false; filePath: string; size: number }>
    /** 用 export.rwmod 覆盖本地项目树（拉取版本 / 冲突「放弃本地改动」出口）。
     * 主进程负责：已存在文件的本地备份（.ohmytx/backup/<versionNo>/，同版本重复拉取改用
     * 唯一后缀目录，绝不覆盖旧备份）→ 全量校验 → 逐文件写盘 → 把 zip 外的本地多余文件
     * 移入备份（删除语义；锚点目录与云书包无法表示的文件除外）→ 失败回滚；.ohmytx 锚点永不覆盖。
     * movedList = 被移入备份的路径清单（逐条回显用，与 removed 同长）。 */
    watch?(rootPath: string, enabled: boolean): Promise<void>
    onChanged?(listener: (event: { rootPath: string; error?: string }) => void): () => void
    snapshot?(rootPath: string): Promise<string>
    restore(rootPath: string, rwmodBytes: ArrayBuffer, versionNo: number, expectedSnapshot?: string): Promise<{ written: number; backedUp: number; removed: number; movedList: string[]; skipped: string[]; backupDir: string }>
  }
  project: {
    openFolderDialog(): Promise<OpenedProject | null>
    openImageDialog(): Promise<string | null>
    /** M13：另存为文本（质量报告导出；保存位置由系统对话框决定） */
    saveText(title: string, defaultName: string, content: string): Promise<{ ok: boolean; canceled?: boolean; path?: string; message?: string }>
    registerRoots(roots: string[]): Promise<void>
    readDir(rootPath: string, dirPath: string, showHidden?: boolean): Promise<DirEntry[]>
    /** M37：全项目文件名/相对路径搜索（不读文件内容；受主进程递归上限保护） */
    searchFiles(rootPath: string, query: string, showHidden?: boolean): Promise<ProjectSearchResult>
    /** 只读元数据（mtimeMs/size）：外部修改轮询用，不传输文件内容 */
    stat(rootPath: string, filePath: string): Promise<{ mtimeMs: number; size: number }>
    readFile(rootPath: string, filePath: string): Promise<ReadFileResult>
    /** 原始字节读取（不做任何解码；路径/大小守卫与 readFile 相同，上限 64MB）。
     *  云书包上传/哈希用它读取文本候选：非严格 UTF-8 解码会静默改写非法序列。 */
    readFileBytes(rootPath: string, filePath: string): Promise<{ bytes: ArrayBuffer; size: number; mtimeMs: number }>
    writeFile(rootPath: string, filePath: string, content: string, opts: { hasBom: boolean }): Promise<void>
    /** 同步锚点条件写（仅 .ohmytx/cloud.json）：expectedContent 非 null 时仅当现有内容
     *  完全一致才写入；主进程内串行，返回是否真正写入（false=CAS 未命中）。 */
    writeAnchor(rootPath: string, filePath: string, content: string, expectedContent: string | null): Promise<{ written: boolean }>
    createFile(rootPath: string, dirPath: string, name: string): Promise<void>
    createFolder(rootPath: string, dirPath: string, name: string): Promise<void>
    rename(rootPath: string, oldPath: string, newPath: string): Promise<void>
    delete(rootPath: string, targetPath: string): Promise<void>
    readImageAsDataUrl(rootPath: string, imagePath: string): Promise<string>
    /** M6.5 音频预览：读音频为 data URL（限项目内） */
    readAudioAsDataUrl(rootPath: string, audioPath: string): Promise<string>
  }
  /** M18 知识包更新器（仅 Electron 真桥提供；浏览器预览回退内置 fetch） */
  knowledge?: {
    /** 读数据文件：已更新的知识包优先，否则内置包（name 为白名单内文件名） */
    readDataFile(name: string): Promise<{ content: string; source: 'builtin' | 'updated'; version: string | null }>
    /** 本地知识包状态（当前版本/已下载版本目录/内置文件数） */
    info(): Promise<{ currentVersion: string | null; updatedAt: number; availableVersions: string[]; builtinFileCount: number }>
    /** 版本检查：拉取远端清单与本地对比（增量变更文件列表） */
    checkUpdate(sourceUrl: string): Promise<{ hasUpdate: boolean; latestVersion: string; currentVersion: string | null; changedFiles: string[]; error?: string }>
    /** 增量更新：下载变更文件 + sha256 校验 + 原子切换；失败自动保留旧版 */
    update(sourceUrl: string): Promise<{ ok: boolean; version?: string; updatedFiles?: number; error?: string }>
    /** 回滚到上一版本（保留最近两个版本目录） */
    rollback(): Promise<{ ok: boolean; version?: string; error?: string }>
  }
  /** M5 模组工具 */
  mod: {
    create(rootPath: string, params: ModCreateInput): Promise<{ files: string[]; musicFailed?: string[] }>
    createProject(params: ModCreateInput): Promise<{ rootPath: string; name: string; musicFailed: string[] } | null>
    /** M6.5 选择背景音乐（多选，返回绝对路径列表；取消返回空数组） */
    chooseMusic(): Promise<string[]>
    /** 导入模组：文件夹直接注册，rwmod/zip 自动解压；取消返回 null */
    import(kind: ModImportKind): Promise<{ rootPath: string; name: string; files?: number } | null>
    /** 撤销导入：删除本次会话刚解压但未被使用的目录（导入确认被取消时调用） */
    discardImport(rootPath: string): Promise<{ ok: boolean }>
    createUnit(rootPath: string, params: { name: string; displayName?: string; folder?: string }): Promise<{ path: string }>
    /** 订阅后再发起调用；取消订阅只解除该订阅。旧桥可不实现进度事件。 */
    onPackProgress?(callback: (progress: import('./modPack').ModPackProgressEvent) => void): () => void
    pack(rootPath: string, options?: { removeEmptyFiles?: boolean; removeEmptyFolders?: boolean; removeEmptyLines?: boolean; removeComments?: boolean; formatCode?: boolean }, requestId?: string): Promise<{ canceled: true } | { canceled: false; filePath: string; size: number; files: number; skippedLinks?: number }>
    /** M35 F3：打包并部署到游戏 mods/units 目录（跳过另存为对话框）。
     * 同名已存在且未 overwrite 时返回 code:'EXISTS'，UI 确认后带 overwrite 重试。 */
    packAndDeploy(
      rootPath: string,
      options: { removeEmptyFiles?: boolean; removeEmptyFolders?: boolean; removeEmptyLines?: boolean; removeComments?: boolean; formatCode?: boolean },
      gamePath: string,
      overwrite: boolean,
      requestId?: string,
    ): Promise<{ ok: true; filePath: string; size: number; files: number; skippedLinks: number; overwritten: boolean } | { ok: false; code?: 'EXISTS'; filePath?: string; message: string }>
    check(rootPath: string): Promise<{ issues: ModCheckIssue[]; unitCount: number; fileCount: number }>
    /** 读取模组自述文件（不存在返回 null） */
    readModInfo(rootPath: string): Promise<{ title: string; description?: string; author?: string; version?: string; thumbnail?: string; minVersion?: string; musicFiles: string[]; musicExclusive: boolean; mapsFiles: string[]; mapsExtra: boolean; musicSourceFolder?: string; mapsSourceFolder?: string; updateUrl?: string } | null>
    /** 写回模组自述文件（覆盖式） */
    writeModInfo(rootPath: string, data: { title: string; description?: string; author?: string; version?: string; thumbnail?: string; minVersion?: string; musicFiles: string[]; musicExclusive: boolean; mapsFiles: string[]; mapsExtra: boolean; musicSourceFolder?: string; mapsSourceFolder?: string; updateUrl?: string }): Promise<{ ok: boolean }>
    /** 扫描项目资源（文件相对路径列表 + 单位名列表），供编辑器补全 */
    scanResources(rootPath: string, options?: ScanResourcesOptions): Promise<ScanResourcesResult>
    /** 扫描项目内全部单位概要（单位库浏览） */
    scanUnits(rootPath: string): Promise<Array<{ path: string; name: string; description?: string; image?: string; modified: number }>>
    /** 优化工具：扫描可优化项（空文件/空文件夹/.bak/空行/注释） */
    optimizeScan(rootPath: string): Promise<Array<{ id: string; kind: 'emptyFile' | 'emptyFolder' | 'backupFile' | 'emptyLine' | 'comment'; rel: string; detail?: string }>>
    /** 优化工具：按 id 执行优化 */
    optimizeApply(rootPath: string, ids: string[]): Promise<{ done: number; failed: number }>
    /** 全局操作：对整个模组源文件批量替换/头部附加/尾部附加 */
    globalOp(rootPath: string, params: { kind: 'replace' | 'prepend' | 'append'; find?: string; text?: string }): Promise<{ files: number; changed: number; skipped: number }>
    /** M6.5 模板系统 */
    listTemplates(): Promise<import('./mod').TemplateMeta[]>
    /** M7 模板制作：把单位文件保存为模板（自动生成输入项）；content 为当前编辑内容（可能未落盘） */
    saveFileAsTemplate(rootPath: string, filePath: string, templateName: string, content?: string): Promise<{ key: string }>
    /** M23 模板库：导入模板文件（系统对话框选择 .json → 复制进用户模板目录；取消返回 null） */
    importTemplate(): Promise<import('./mod').TemplateMeta | null>
    /** M23 模板库：删除用户模板（只允许用户目录；内置模板不可删） */
    deleteUserTemplate(key: string): Promise<{ ok: boolean; message?: string }>
    /** M23 模板库：用户模板目录的 key 列表（分类展示用） */
    listUserTemplateKeys(): Promise<string[]>
    createUnitFromTemplate(rootPath: string, params: { name: string; folder?: string; templateKey: string; values: Record<string, string> }): Promise<{ path: string }>
    /** M34 单位复制：从其它/同模组复制单位配置到目标项目。
     * 源/目标项目根都须已登记；仅复制单位文本（不含图片/音频等外部资源），
     * 目标同名文件已存在时拒绝覆盖。返回新文件相对目标项目根的路径。 */
    copyUnit(params: {
      sourceRoot: string
      sourceFilePath: string
      targetRoot: string
      targetName: string
      targetFolder?: string
    }): Promise<{ path: string }>
    /** M38：扫描项目中可确定的翻译损坏预览（只读） */
    translationRepairScan(rootPath: string): Promise<TranslationRepairScanResult>
    /** M38：对选定的扫描结果执行恢复（写前重新读取并比对摘要，外部修改会跳过） */
    translationRepairApply(rootPath: string, selections: TranslationRepairSelection[]): Promise<TranslationRepairApplyResult>
  }
  /** M8 游戏集成：铁锈战争安装目录检测 / 官方单位示例 / 游戏内模组导入 */
  game: {
    detect(configuredPath?: string): Promise<{ found: boolean; gamePath: string | null; units: string[]; mods: string[] }>
    /** 导入官方单位示例到已登记的目标目录（targetRoot 需先经 dialog:openFolder 选择） */
    importSample(gamePath: string, targetRoot: string, opts?: { title?: string; description?: string }): Promise<{ rootPath: string; units: number; files: number }>
    /** 解压游戏 mods/units 下的 .rwmod 到已登记的目标目录 */
    importMod(gamePath: string, fileName: string, targetRoot: string): Promise<{ rootPath: string; files: number }>
    /** M12：启动游戏并开始读取运行日志；projectRoot 用于把日志路径映射回当前模组 */
    launch(gamePath: string, projectRoot?: string): Promise<{
      ok: boolean
      message?: string
      pid?: number
      session?: GameRunSession
      voiceAdvisor?: { enabled: boolean; running: boolean; message?: string }
    }>
    status(): Promise<GameRunSession | null>
    readLog(): Promise<GameRunSession | null>
    setAutoCollect(enabled: boolean): Promise<GameRunSession | null>
    setVoiceAdvisor(enabled: boolean): Promise<{ enabled: boolean; running: boolean; message?: string }>
    onEvent(callback: (event: GameEvent) => void): () => void
    /** M12：打开已登记的项目根目录（系统文件管理器） */
    openDir(rootPath: string): Promise<{ ok: boolean; message?: string }>
    /** M12：运行前检查清单（mod-info 完整性 + 引用文件存在 + 单位完整性） */
    preflight(rootPath: string): Promise<GamePreflightResult>
    /** M22：读游戏资产图片为 data URL（单位预览的官方贴图；路径限制在游戏目录内） */
    readAssetImage(gamePath: string, relPath: string): Promise<string>
  }
  /** M25 本地 git 辅助 + feat/git-visual-center 写操作（非 git 仓库或未装 git 时返回不可用） */
  git: {
    info(rootPath: string): Promise<{ available: boolean; isRepo: boolean; branch: string; ahead: number; behind: number; changedCount: number; branches: string[]; hasIdentity: boolean; hasCommits: boolean; message?: string }>
    log(rootPath: string, limit?: number): Promise<Array<{ hash: string; short: string; author: string; at: number; subject: string }>>
    status(rootPath: string): Promise<Array<{ status: string; path: string }>>
    /** 双列状态（X=暂存区 / Y=工作区 / ??=未跟踪），Git 面板改动列表用 */
    statusDetailed(rootPath: string): Promise<Array<{ staged: string; unstaged: string; untracked: boolean; path: string }>>
    /** 行数统计（工作区 vs 暂存区 / 暂存区 vs HEAD；二进制文件 add/del 为 null） */
    numstat(rootPath: string): Promise<{ unstaged: Array<{ path: string; add: number | null; del: number | null }>; staged: Array<{ path: string; add: number | null; del: number | null }> }>
    conflicts(rootPath: string): Promise<string[]>
    diff(rootPath: string, a: string, b: string, file?: string): Promise<string>
    restore(rootPath: string, file: string, commit?: string): Promise<{ ok: boolean; message?: string }>
    /** 暂存指定文件（未跟踪文件也会加入） */
    stage(rootPath: string, paths: string[]): Promise<{ ok: boolean; message?: string }>
    /** 暂存全部改动（含新增与删除） */
    stageAll(rootPath: string): Promise<{ ok: boolean; message?: string }>
    /** 取消暂存（改动保留在工作区） */
    unstage(rootPath: string, paths: string[]): Promise<{ ok: boolean; message?: string }>
    /** 丢弃单文件工作区改动（未跟踪文件直接删除） */
    discard(rootPath: string, file: string): Promise<{ ok: boolean; message?: string }>
    /** 提交暂存内容；缺提交者身份时 code='identity' */
    commit(rootPath: string, message: string): Promise<{ ok: boolean; hash?: string; message?: string; code?: 'identity' }>
    /** 切换分支（工作区冲突由 git 拒绝并透报原因） */
    checkout(rootPath: string, branch: string): Promise<{ ok: boolean; message?: string }>
    /** 新建分支（checkout=true 时立即切换） */
    createBranch(rootPath: string, branch: string, checkout?: boolean): Promise<{ ok: boolean; message?: string }>
    /** 删除分支（force=true 强删未合并分支） */
    deleteBranch(rootPath: string, branch: string, force?: boolean): Promise<{ ok: boolean; message?: string }>
    /** 一键初始化仓库（已存在时幂等成功） */
    init(rootPath: string): Promise<{ ok: boolean; message?: string }>
    /** 读仓库级配置（仅 user.name / user.email；未设置返回 null） */
    configGet(rootPath: string, key: string): Promise<string | null>
    /** 写仓库级配置（仅 user.name / user.email） */
    configSet(rootPath: string, key: string, value: string): Promise<{ ok: boolean; message?: string }>
  }
  ai: {
    /** 健康检查：验证 Key/连接 */
    check(settings: AiSettings): Promise<AiCheckResult>
    /** DeepSeek API Key 保管：Key 只写主进程 safeStorage，任何响应不回传 Key 本体 */
    deepSeekKey: {
      save(key: string): Promise<{ ok: boolean }>
      status(): Promise<{ configured: boolean }>
      clear(): Promise<{ ok: boolean }>
    }
    /** 提供者信息列表（设置面板展示） */
    info(): Promise<{ providers: AiProviderInfo[] }>
    /** 开始流式对话；返回事件通道，通过 onAiEvent 订阅 */
    stream(params: AiChatParams, settings: AiSettings, projectRoot: string): Promise<string>
    approve(response: { id: string; approved: boolean }): Promise<boolean>
    /** 中止当前 AI 流（渲染层看门狗超时用）：拒绝在途审批 + 释放主进程 AI 锁 */
    streamAbort(): Promise<{ aborted: boolean }>
    /** 某文件的 AI 修改历史（元数据：id/时间/大小；内容在恢复时由主进程读取） */
    historyList(rootPath: string, relPath: string): Promise<AiHistoryMeta[]>
    /** 恢复到指定历史版本（写回磁盘；快照为「新建」时删除文件并返回 deleted） */
    historyRestore(rootPath: string, relPath: string, snapshotId: string): Promise<{ ok: boolean; message?: string; deleted?: boolean }>
    /** M26-3 自纠闭环：把写后质检结果回传给主进程（空串 = 无问题，立即释放等待；返回是否被当前流接收） */
    feedbackLint(message: string): Promise<boolean>
    onAiEvent(callback: (event: AiStreamEvent) => void): () => void
  }
}
