/**
 * AI 提供者层（AiProvider）——M4 的地基，也是社区后端预留的"插座"。
 *
 * 设计原则（用户已确认）：
 * - 只提供两种 AI 来源：DeepSeek（用户自己的 API Key）或 社区后端（我们提供的闭源服务）；
 * - 界面层只认识 AiProviderType / AiSettings / 事件流，永远不关心具体实现；
 * - 将来社区后端上线 = 新增 community 实现 + 设置里切换，界面与业务零改动；
 * - 社区协议采用 OpenAI 兼容接口，服务器实现成本最低。
 */
import type { DiffLine } from './diff'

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

/** 提供者类型：现在只有 DeepSeek；community 为将来社区后端预留 */
export type AiProviderType = 'deepseek' | 'community'

/** 用户可感知的提供者信息（设置面板展示用） */
export interface AiProviderInfo {
  type: AiProviderType
  name: string
  description: string
  /** 是否已配置（如 API Key 是否填写） */
  configured: boolean
  /** 是否可用（预留：社区后端上线后由服务器决定） */
  available: boolean
  /** 可用模型列表 */
  models: string[]
}

/** AI 设置（本地持久化；Key 本体只存主进程 safeStorage，这里只有「已配置」标志） */
export interface AiSettings {
  /** 当前使用的提供者 */
  provider: AiProviderType
  /** DeepSeek API Key 是否已保存进系统安全存储 */
  deepseekKeyConfigured: boolean
  /** DeepSeek 模型 */
  deepseekModel: string
  /** 社区后端地址（预留） */
  communityEndpoint: string
  /** 社区后端模型（预留） */
  communityModel: string
}

/** 对话消息（发给提供者的统一格式） */
export interface AiChatMessage {
  role: 'user' | 'assistant' | 'system'
  content: string
}

/** 流式对话参数 */
export interface AiChatParams {
  provider: AiProviderType
  model: string
  systemPrompt: string
  messages: AiChatMessage[]
}

/** 流式对话事件（从主进程推送到界面） */
export type AiStreamEvent =
  | { type: 'start'; requestId?: string }
  | { type: 'delta'; text: string; requestId?: string }
  | { type: 'reasoning'; text: string; requestId?: string }
  | { type: 'done'; fullText: string; requestId?: string }
  | { type: 'error'; message: string; requestId?: string }
  | { type: 'tool_start'; name: string; args: Record<string, unknown> }
  | { type: 'tool_end'; name: string; ok: boolean; summary: string; path?: string; snapshotId?: string; snapshotSkipped?: boolean }
  | { type: 'approval_request'; id: string; tool: string; path: string; contentPreview: string; contentLength?: number; diff?: DiffLine[] | null; diffSummary?: { added: number; deleted: number } | null; oldExists?: boolean; newFile?: boolean }
  | { type: 'approval_expired'; id: string }
  | { type: 'lsp_approval_request'; id: string; projectRoot: string; servers: AiLspApprovalServer[]; risk: string }
  | { type: 'lsp_approval_expired'; id: string }

/** 审批响应（界面 → 主进程） */
export interface AiApprovalResponse {
  id: string
  approved: boolean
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
}

/** 社区后端协议草案：将来服务器实现 OpenAI 兼容 /v1/chat/completions 即可接入 */
export const COMMUNITY_PROTOCOL_DRAFT = {
  /**
   * 社区后端推荐协议：OpenAI 兼容流式接口。
   * 服务器只需实现 POST {endpoint}/v1/chat/completions（stream: true），
   * 即可复用与 DeepSeek 相同的适配层，前端与 Pi 引擎零改动。
   */
  transport: 'https + sse',
  path: '/v1/chat/completions',
  auth: 'Authorization: Bearer <token>',
  streaming: true,
} as const
