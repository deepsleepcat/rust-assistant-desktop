export const COMMUNITY_MODEL_PROVIDER = 'ohmytx-community'
export const COMMUNITY_MODEL_ALIAS = 'assigned'

export interface CommunityModel {
  id: string
  contextWindow?: number
  maxTokens?: number
  reasoning: boolean
}

export interface CommunityModelRuntime {
  baseUrl: string
  capability: string
  model: CommunityModel
}

export interface RpcToolDefinition {
  name: string
  label: string
  description: string
  parameters: object
  hidden?: boolean
  loadMode?: 'essential' | 'discoverable'
}

export interface RpcToolResult {
  content: Array<{ type: 'text'; text: string }>
  details?: object
}

export type RpcCommand =
  | { id: string; type: 'set_host_tools'; tools: RpcToolDefinition[] }
  | { id: string; type: 'set_model'; provider: string; modelId: string }
  | { id: string; type: 'prompt'; message: string }
  | { id: string; type: 'abort' }
  | { id: string; type: 'host_tool_result'; result: RpcToolResult; isError?: boolean }

export interface RpcReadyFrame {
  type: 'ready'
  protocolVersion: number
  supportedProtocolVersions?: number[]
  maxFrameBytes?: number
}

export interface RpcResponseFrame {
  type: 'response'
  id?: string
  command: string
  success: boolean
  data?: { agentInvoked?: boolean; [key: string]: unknown }
  error?: string
  code?: string
}

export interface RpcPromptResultFrame {
  type: 'prompt_result'
  id: string
  agentInvoked: boolean
  status: string
  sessionSettled?: boolean
}

export interface RpcMessageUpdateFrame {
  type: 'message_update'
  messageId?: string
  assistantMessageEvent?: { type?: string; delta?: string }
  message?: unknown
}

export interface RpcToolStartFrame {
  type: 'tool_execution_start'
  toolCallId: string
  toolName: string
  args?: Record<string, unknown>
}

export interface RpcToolEndFrame {
  type: 'tool_execution_end'
  toolCallId: string
  toolName: string
  result?: RpcToolResult
  isError?: boolean
}

export interface RpcHostToolCallFrame {
  type: 'host_tool_call'
  id: string
  toolCallId: string
  toolName: string
  arguments: unknown
}

export interface RpcExtensionUiRequestFrame {
  type: 'extension_ui_request'
  id: string
  method: string
  title?: string
  message?: string
  options?: string[]
  approval?: boolean
  toolCallId?: string
}

export interface RpcExtensionUiResponse {
  type: 'extension_ui_response'
  id: string
  cancelled: true
}

export interface OhMyPiLspServer {
  name: string
  command: string
  resolvedCommand: string
  args: string[]
  fileTypes: string[]
  rootMarkers: string[]
  sourceFiles: string[]
  active: boolean
  languageId?: string
  initOptions?: Record<string, unknown>
  settings?: Record<string, unknown>
  warmupTimeoutMs?: number
  workspaceReadyTimings?: Record<string, number>
  capabilities?: Record<string, boolean>
  isLinter?: boolean
  watchFiles?: boolean
}

export interface OhMyPiLspLaunch {
  name: string
  programPath: string
  args: string[]
  resolvedCommand: string
  resolvedArgs: string[]
  cwd: string
  sourceFiles: string[]
  active: boolean
}

export interface OhMyPiLspInspection {
  cwd: string
  sourceFiles: string[]
  defaultServerNames: string[]
  servers: OhMyPiLspServer[]
  unresolved: Array<{ name: string; command: string; args: string[]; active: boolean }>
}

export type RpcFrame =
  | RpcReadyFrame
  | RpcResponseFrame
  | RpcPromptResultFrame
  | RpcMessageUpdateFrame
  | RpcToolStartFrame
  | RpcToolEndFrame
  | { type: 'agent_start' }
  | { type: 'agent_end'; messages?: unknown[]; isTerminal?: boolean; yielded?: boolean }
  | { type: 'session_settled' }
  | RpcHostToolCallFrame
  | RpcExtensionUiRequestFrame
  | { type: 'notice'; level?: string; message: string; source?: string }
  | { type: 'error'; message: string }

export interface OhMyPiRpc {
  ready: Promise<RpcReadyFrame>
  request(command: RpcCommand): Promise<RpcResponseFrame>
  prompt(message: string): Promise<RpcPromptResultFrame>
  sendHostToolResult(id: string, result: RpcToolResult, isError?: boolean): void
  sendExtensionUiResponse(response: RpcExtensionUiResponse): void
  abort(): Promise<void>
  close(error?: Error): void
}

export interface ProjectTool extends RpcToolDefinition {
  execute(id: string, args: unknown, signal?: AbortSignal): Promise<RpcToolResult>
}
