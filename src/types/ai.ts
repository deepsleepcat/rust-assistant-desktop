import type { DiffLine } from './diff'
import type { AiMessageReferences } from './domain'

export interface AiLspApprovalServer {
  name: string
  programPath: string
  args: string[]
  resolvedCommand: string
  resolvedArgs: string[]
  launcherPath: string
  launcherArgs: string[]
  cwd: string
  sourceFiles: string[]
  active: boolean
}

export interface AiLspApprovalRequest {
  id: string
  projectRoot: string
  servers: AiLspApprovalServer[]
  risk: string
}

/** 对话消息（发给提供者的统一格式） */
export interface AiChatMessage extends AiMessageReferences {
  role: 'user' | 'assistant' | 'system'
  content: string
  /** 上一轮助手消息的权威终态，续聊时避免把中断/失败误当完成。 */
  outcome?: AiStreamOutcome
  /** 与该助手消息关联的工具执行事实；不包含完整文件或补丁内容。 */
  toolActions?: Array<{ name: string; path?: string; ok: boolean; summary: string }>
}

export const AI_CHAT_MAX_MESSAGES = 200
export const AI_CHAT_MAX_BODY_CHARS = 2 * 1024 * 1024

/** 流式对话参数 */
export interface AiChatParams {
  /** 本轮唯一运行 ID；由工作区使用 assistant 消息 ID 传入 */
  requestId?: string
  /** New API /v1/models 中的模型 ID；缺省时主进程选列表首项。 */
  model?: string
  systemPrompt: string
  messages: AiChatMessage[]
  /** 因续聊长度预算未附在本轮的旧消息数，本地记录不受影响。 */
  omittedHistoryCount?: number
  /** 最近几次只读项目工具的简短磁盘证据，按时间由旧到新。 */
  recentDiskEvidence?: string[]
}

export type AiStreamOutcome = 'completed' | 'stopped' | 'error'
export interface AiStreamResult {
  requestId?: string
  outcome: AiStreamOutcome
  message?: string
  model?: string
}

/** 流式对话事件（从主进程推送到界面） */
export type AiStreamEvent =
  | { type: 'start'; requestId?: string }
  | { type: 'delta'; text: string; requestId?: string }
  | { type: 'reasoning'; text: string; requestId?: string }
  /** 本轮首批写入已结束，返回批量质检反馈后才可能进入唯一一次自动修正。 */
  | { type: 'review_writes'; requestId?: string }
  | { type: 'done'; fullText: string; requestId?: string }
  | { type: 'error'; message: string; requestId?: string }
  | { type: 'tool_start'; name: string; args: Record<string, unknown>; requestId?: string; toolCallId?: string }
  | { type: 'tool_end'; name: string; ok: boolean; summary: string; path?: string; snapshotId?: string; snapshotSkipped?: boolean; rustDiagnostics?: AiRustDiagnostics; unitAssetCheck?: AiUnitAssetCheck; projectFileSearch?: AiProjectFileSearch; projectTextSearch?: AiProjectTextSearch; unitTemplateTrace?: AiUnitTemplateTrace; sectionOutline?: AiSectionOutline; diskRead?: AiDiskRead; requestId?: string; toolCallId?: string }
  | { type: 'approval_request'; id: string; tool: string; path: string; contentPreview: string; contentLength?: number; diff?: DiffLine[] | null; diffSummary?: { added: number; deleted: number } | null; oldExists?: boolean; newFile?: boolean; requestId?: string }
  | { type: 'approval_expired'; id: string; requestId?: string }
  | { type: 'lsp_approval_request'; id: string; projectRoot: string; servers: AiLspApprovalServer[]; risk: string; requestId?: string }
  | { type: 'lsp_approval_expired'; id: string; requestId?: string }

/** 审批响应（界面 → 主进程） */
export interface AiApprovalResponse {
  id: string
  approved: boolean
  requestId?: string
}

/** AI 写文件后的质检条目（任务 3：文件 + 行号 + 原因 + 修复建议） */
export interface AiLintItem {
  /** 行号（从 1 起；0 = 汇总条目，无定位） */
  line: number
  message: string
  severity: 'error' | 'warning'
  suggestion: string
  /** 语义检查器规则 id（M10；基础 lint 无此字段） */
  ruleId?: string
  /** 证据（触发问题的原文，语义检查器带） */
  evidence?: string
}

/** 磁盘读取回执；未指定行参数时不为文件头预览推测结束行。 */
export interface AiDiskRead {
  source: 'disk'
  path: string
  truncated: boolean
  range?: { startLine: number; endLine: number; totalLines: number; partialLine?: true }
}

/** 只读 rustDiagnostics 的磁盘诊断，与写后自动质检分开。 */
export interface AiRustDiagnostics {
  source: 'disk'
  path: string
  /** 仅列出起始位置在该磁盘行范围内的诊断（含两端）。缺省表示整文件。 */
  range?: { startLine: number; endLine: number }
  /** 额外检查直接声明的数值，或因显式不加载而跳过。缺省为基础检查。 */
  semantics?: 'direct' | 'not-loaded'
  count: number
  truncated: boolean
  diagnostics: Array<Omit<AiLintItem, 'severity'> & {
    source: 'disk'
    column: number
    severity: AiLintItem['severity'] | 'info'
  }>
}

/** 只读检查图片与音效声明。文件存在不等于已验证可解码。 */
export interface AiUnitAssetCheck {
  source: 'disk'
  path: string
  counts: { found: number; missing: number; unchecked: number }
  truncated: boolean
  issues: Array<{ line: number; status: 'missing' | 'unchecked'; message: string }>
  /** 确认存在且格式有编辑器预览入口的资源，沿用声明的配置行号。 */
  previews?: Array<{ line: number; message: string; targetPath: string }>
  parseError?: { line: number; message: string }
}

/** 文件名或路径搜索只包含项目相对路径，没有内容匹配或行号。 */
export interface AiProjectFileSearch {
  source: 'disk'
  query: string
  matches: string[]
  truncated: boolean
}

/** 模组磁盘内容搜索。确认还有命中与扫描未完成是两回事。 */
export interface AiProjectTextSearch {
  source: 'disk'
  /** 未提供时是普通文本匹配；unitName 查直接声明，unitReference 查字段内的原始字面引用。 */
  mode?: 'unitName' | 'unitReference'
  query: string
  scope?: string
  hits: Array<{ path: string; line: number; text: string; section?: string }>
  moreMatches: boolean
  incomplete: boolean
}

/** 磁盘大纲的一页；所有节和语法提示都保留原始行号。 */
export interface AiSectionOutline {
  source: 'disk'
  path: string
  startLine: number
  sections: Array<{ name: string; line: number }>
  nextStartLine?: number
  parseError?: { line: number; message: string }
}

/** 模板声明的磁盘位置；自动目录模板等无显式声明的条目没有行号。 */
export interface AiUnitTemplateTrace {
  source: 'disk'
  path: string
  truncated: boolean
  /** targetPath 是已读到的模板目标，不是声明位置。找不到或未读取的目标不提供打开入口。 */
  entries: Array<{ message: string; targetPath?: string } & ({ path: string; line: number } | { path?: never; line?: never })>
  field?: { label: string; status: 'found' | 'ignored' | 'missing' | 'incomplete' | 'notLoaded' }
}

/** AI 修改历史条目元数据（列表用；内容在恢复时由主进程读取，不经过 IPC 搬运） */
export interface AiHistoryMeta {
  id: string
  at: number
  relPath: string
  size: number
}

/** M6：自动更新事件（主进程 → 界面，设置 → 关于 展示） */
export type UpdateEvent =
  | { type: 'update_available'; version: string }
  | { type: 'update_not_available'; currentVersion: string }
  | { type: 'download_progress'; percent: number }
  | { type: 'downloaded'; version: string }
  | { type: 'update_error'; message: string }

/** 健康检查结果 */
export interface AiCheckResult {
  ok: boolean
  message: string
  models?: string[]
  model?: string
}
