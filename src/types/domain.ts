/**
 * 领域模型：项目、文件、对话、设置的数据结构。
 * 这些类型是「整个应用的地基」，界面、存储、未来的 AI 接入都围绕它们展开。
 */

/** 主题模式 */
export type ThemeMode = 'light' | 'dark' | 'system'

/** 文件树排序方式 */
export type FileSort = 'name' | 'type' | 'size' | 'mtime'

/** 背景类型 */
export type BackgroundKind = 'none' | 'color' | 'gradient' | 'image'

export interface BackgroundSettings {
  kind: BackgroundKind
  /** 纯色背景的颜色 */
  color: string
  /** 渐变背景的 CSS 值 */
  gradient: string
  /** 图片背景的文件路径（由 Electron 读取并转成 data URL 显示） */
  imagePath: string | null
  imageCrop?: { x: number; y: number; zoom: number }
  /** 背景透明度 0-100 */
  opacity: number
  /** 背景模糊 0-40 */
  blur: number
}

/** M29：工作区布局持久化（可拖动分隔条的比例/折叠状态；左/右主栏宽度沿用 leftWidth/rightWidth） */
export interface WorkbenchLayoutSettings {
  /** 右栏内部「对话列表」比例（0-1；0.28 = 28%），消息区占剩余 */
  rightARatio: number
  /** 右栏「对话列表」折叠 */
  rightACollapsed: boolean
  /** 左栏整体折叠（重新展开恢复 leftWidth） */
  leftCollapsed: boolean
  /** 右栏整体折叠（重新展开恢复 rightWidth） */
  rightCollapsed: boolean
  /** 编辑器「大纲」面板高度 px */
  outlineHeight: number
  /** 大纲折叠 */
  outlineCollapsed: boolean
}

export type EditorColorKey = 'text' | 'label' | 'comment' | 'section' | 'key' | 'animation' | 'graphic'

/** 缺省的颜色项目跟随当前主题。 */
export type EditorColors = Partial<Record<EditorColorKey, string>>

export type ShortcutAction = 'save' | 'undo' | 'redo' | 'redoAlternative' | 'search' | 'gotoLine' | 'commandPalette' | 'settings'

/** 缺省使用原快捷键；空字符串表示停用该绑定。 */
export type KeyboardShortcuts = Partial<Record<ShortcutAction, string>>

export interface AppSettings {
  keyboardShortcuts: KeyboardShortcuts
  theme: ThemeMode
  background: BackgroundSettings
  /** 是否启用中文翻译显示层 */
  translateMode: boolean
  ai: {
    communityEndpoint: string
    newApiModel: string
  }
  /** 编辑器字体族名称 */
  fontFamily: string
  /** 编辑器字号 12-20 */
  fontSize: number
  /** 编辑器内容停止变化后是否自动保存到文件 */
  editorAutoSave: boolean
  /** 编辑器局部颜色覆盖；空对象表示全部跟随主题。 */
  editorColors: EditorColors
  /** 左侧项目栏宽度 */
  leftWidth: number
  /** 右侧对话栏宽度 */
  rightWidth: number
  /** M29：工作区布局（分隔条比例/折叠状态） */
  layout: WorkbenchLayoutSettings
  /** 文件树是否显示隐藏文件（以 . 开头） */
  showHiddenFiles: boolean
  /** M8：文件树排序方式（名称/类型/大小/修改时间；文件夹始终优先） */
  fileSort: FileSort
  /** M6：鼠标粒子特效开关 */
  cursorEffect: boolean
  /** M6：鼠标粒子特效强度 1-3（粒子数量） */
  cursorEffectIntensity: number
  /** M6：鼠标粒子特效颜色（hex，默认黑，可选樱花粉/浅海蓝等预设） */
  cursorEffectColor: string
  /** M8：铁锈战争安装目录（用户手动配置；自动检测作为兜底） */
  gamePath: string
  /** 实时对局数据自动采集；默认开启，记录保存在本机 */
  gameAutoCollect: boolean
  /** 游戏内被动语音提醒；启动游戏后自动附加只读探针并播放本地语音 */
  gameVoiceAdvisorEnabled: boolean
  /** M10：语义检查器开关（ruleId → 是否启用；缺省全部开启） */
  semanticCheckers: Record<string, boolean>
  /** M11：当前项目目标游戏版本（版本兼容提示用；空 = 跟随最新） */
  targetGameVersion: string
  /** M18：知识包数据源（http/https URL；空 = 未配置，用内置包） */
  knowledgeSourceUrl: string
  /** M18：可选镜像源列表（用户添加；下拉切换用） */
  knowledgeSources: string[]
  /** 鼠标指针可辨识度引导：上次提示过的应用版本（'' = 从未提示；应用升级后会再提示一次） */
  pointerHintVersion: string
}

/** 一个项目 = 一个铁锈战争模组目录 */
export interface ProjectInfo {
  id: string
  name: string
  rootPath: string
  createdAt: number
  lastOpenedAt: number
}

export type MessageRole = 'user' | 'assistant' | 'system'

export interface AiEditorDiagnostic {
  severity: 'error' | 'warning' | 'info' | 'hint'
  message: string
  ruleId?: string
  suggestion?: string
  evidence?: string
}

/** AI 消息携带的编辑器引用（附加时的选区或诊断快照，不代表磁盘状态）。 */
export interface AiEditorReference {
  kind?: undefined
  path: string
  startLine: number
  endLine: number
  content: string
  diagnostic?: AiEditorDiagnostic
  /** 显式引用光标所在节；过长时只附带开头，并保留实际行范围。 */
  section?: { name: string; truncated?: true }
}

/** 已完成的一条模组磁盘检查。不含源码摘录，也不补造未知行号。 */
export interface AiModCheckReference {
  kind: 'modCheck'
  source: '单位检查' | '运行前检查' | '质量报告' | '配置诊断'
  severity: 'error' | 'warning' | 'info'
  message: string
  locations: readonly { path: string; line?: number; column?: number }[]
  omittedLocations?: number
  ruleId?: string
  suggestion?: string
}

/** 用户选中的一条磁盘搜索结果，只代表搜索当时的证据。 */
export type AiDiskSearchReference = {
  kind: 'diskSearch'
  query: string
  path: string
} & (
  | { mode: 'path'; match?: never }
  | { mode: 'text' | 'unitName' | 'unitReference'; match: { line: number; text: string; section?: string } }
)

export type AiContextReference = AiEditorReference | AiModCheckReference | AiDiskSearchReference

export interface AiMessageReferences {
  /** 单条引用，兼容此前保存的对话。 */
  contextReference?: AiContextReference
  /** 同一消息明确附加的多个引用，按加入顺序。 */
  contextReferences?: readonly AiContextReference[]
}

/** 对话中的一条消息；可引用一个或多个文件的具体行。 */
export interface ConversationMessage extends AiMessageReferences {
  id: string
  role: MessageRole
  content: string
  /** AI 思考过程（DeepSeek V4 思考型模型的 reasoning，界面灰色显示） */
  reasoning?: string
  /** 终态由主进程确认后写入；停止时仍保留已生成的部分回复 */
  outcome?: 'completed' | 'stopped' | 'error'
  /** 有部分回复时单独保存失败原因，不拼进回复正文或转发给模型。 */
  outcomeDetail?: string
  refPath?: string
  refStartLine?: number
  refEndLine?: number
  createdAt: number
}

/** AI 工具调用记录（显示在对话里） */
export interface ToolEvent {
  id: string
  type: 'tool_start' | 'tool_end'
  name: string
  /** 工具参数（界面展示路径等信息） */
  args?: Record<string, unknown>
  /** oh-my-pi RPC 的工具调用 ID，用于精确配对 start/end */
  toolCallId?: string
  /** 所属 assistant 消息 ID，用于跨工具分组 */
  assistantMessageId?: string
  summary?: string
  ok?: boolean
  createdAt: number
  /** writeFile 目标相对路径（质检/历史入口用，仅 tool_end） */
  path?: string
  /** writeFile 写盘前快照 id（撤销入口用；新文件/快照超限时不存在） */
  snapshotId?: string
  /** 快照被跳过（文件过大等）：本次写入不可撤销 */
  snapshotSkipped?: boolean
  /** 用户随后恢复过同一文件。保留原写入事实，不将其视为当前磁盘状态。 */
  restoredAfter?: 'version' | 'deleted'
  /** 写盘后自动质检结果（仅 writeFile 成功且发现问题时填充） */
  lint?: import('./ai').AiLintItem[]
  /** 只读配置检查返回的可定位磁盘诊断。 */
  rustDiagnostics?: import('./ai').AiRustDiagnostics
  /** 图片与音效检查的计数及配置行号。 */
  unitAssetCheck?: import('./ai').AiUnitAssetCheck
  /** 按文件名搜索得到的项目相对路径。 */
  projectFileSearch?: import('./ai').AiProjectFileSearch
  /** 搜索磁盘文本得到的项目文件及行号。 */
  projectTextSearch?: import('./ai').AiProjectTextSearch
  unitTemplateTrace?: import('./ai').AiUnitTemplateTrace
  sectionOutline?: import('./ai').AiSectionOutline
  /** 真正返回给模型的磁盘读取范围，不含文件正文。 */
  diskRead?: import('./ai').AiDiskRead
}

/** 一段 AI 对话，永远属于某一个项目 */
export interface Conversation {
  id: string
  projectId: string
  title: string
  createdAt: number
  updatedAt: number
  archived: boolean
  messages: ConversationMessage[]
  /** AI 工具调用历史（按对话保存，界面展示卡片） */
  toolEvents?: ToolEvent[]
}

/** 编辑器中打开的标签页 */
export interface EditorTab {
  id: string
  path: string
  name: string
  /** 当前显示内容（翻译模式下为中文显示层） */
  content: string
  /** 磁盘上的英文原文快照（保存基准） */
  original: string
  hasBom: boolean
  dirty: boolean
  /** 是否启用中文显示层（显示中文、保存转英文） */
  translationEnabled: boolean
  /** 翻译追踪表（中文显示串 → 原始英文串）：保存时精确还原，未追踪中文保留 */
  translationMap?: Map<string, string>
  /** 打开时只在内存规范化了已知中文键；必须用户明确保存才写回磁盘。 */
  pendingRepair?: boolean
  /** 读取文件时的大小（仅供展示） */
  size: number
  /** 磁盘快照时间与外部修改标记 */
  mtimeMs: number
  externalChanged?: boolean
}

/** 文件树节点 */
export interface TreeNode {
  name: string
  path: string
  isDirectory: boolean
  size: number
  mtimeMs: number
  expanded: boolean
  /** children === undefined 表示尚未加载（懒加载） */
  children?: TreeNode[]
  loading?: boolean
  error?: string
}

/** 工作区状态（持久化到本地） */
export interface WorkspaceState {
  projects: ProjectInfo[]
  activeProjectId: string | null
  conversations: Conversation[]
  /** 每个项目记住上次选中的对话 */
  lastActiveConversationByProject: Record<string, string | null>
}
