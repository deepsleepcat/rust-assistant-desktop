/** 对话相关的纯函数，包括续聊所用的项目证据。 */
import type { AiContextReference, AiEditorReference, AiMessageReferences, Conversation, EditorTab, ToolEvent } from '../types/domain'
import { AI_CHAT_MAX_BODY_CHARS, AI_CHAT_MAX_MESSAGES, type AiChatMessage } from '../types/ai'
import { normalizeProjectPathSpelling, relativeProjectPath } from './projectPath'
import { isRustConfigFile } from './paths'
import { parseConfigIni } from '../services/configSyntax'

const HISTORY_CONTEXT_CHARS = 96 * 1024
export const MAX_AI_CONTEXT_REFERENCES = 4
const NO_REFERENCES: readonly AiContextReference[] = []

export function messageReferences(message: AiMessageReferences): readonly AiContextReference[] {
  return message.contextReferences?.length ? message.contextReferences
    : message.contextReference ? [message.contextReference] : NO_REFERENCES
}

export function activeEditorSection(rootPath: string, tab: EditorTab | undefined, cursor: { tabId?: string; line: number }) {
  if (!tab || tab.id !== cursor.tabId || !isRustConfigFile(tab.path)) return undefined
  const path = relativeProjectPath(rootPath, tab.path)
  if (!path) return undefined
  const { sections, lines } = parseConfigIni(tab.content)
  const section = sections.find(({ startLine, endLine }) => cursor.line >= startLine && cursor.line < endLine)
  if (!section?.name) return undefined
  const name = section.name.length > 180 ? `${section.name.slice(0, 179)}…` : section.name
  return { path, name, startLine: section.startLine, endLine: section.endLine - 1, lines }
}

const SECTION_REFERENCE_CHARS = 12_000

/** 附加时冻结正文；长节尽量停在完整行，行号只描述实际附加的范围。 */
export function editorSectionReference(section: NonNullable<ReturnType<typeof activeEditorSection>>): AiEditorReference {
  const { path, name, startLine, lines } = section
  let content = lines[startLine - 1]
  let endLine = startLine
  let partialHeading = false
  if (content.length > SECTION_REFERENCE_CHARS) {
    const next = content.charCodeAt(SECTION_REFERENCE_CHARS)
    content = content.slice(0, SECTION_REFERENCE_CHARS - Number(next >= 0xdc00 && next <= 0xdfff))
    partialHeading = true
  } else {
    while (endLine < section.endLine && content.length + 1 + lines[endLine].length <= SECTION_REFERENCE_CHARS) {
      content += `\n${lines[endLine++]}`
    }
  }
  return { path, startLine, endLine, content, section: { name, ...(endLine < section.endLine || partialHeading ? { truncated: true } : {}) } }
}

export interface AiTurnWrite {
  path: string
  count: number
  restoredAfter?: ToolEvent['restoredAfter']
}

/** 以本地成功回执为准，只合并同一轮中同一路径的历史写入。 */
export function groupAiTurnWrites(tools: readonly ToolEvent[]) {
  const turns = new Map<string, { lastResultId: string; files: Map<string, AiTurnWrite> }>()
  for (const tool of tools) {
    if (!tool.assistantMessageId || tool.type !== 'tool_end') continue
    const turn = turns.get(tool.assistantMessageId)
    if (turn) turn.lastResultId = tool.id
    if (!tool.ok || !tool.path || (tool.name !== 'writeFile' && tool.name !== 'applyDiff')) continue
    const path = normalizeProjectPathSpelling(tool.path)
    if (!path) continue
    const result = turn ?? { lastResultId: tool.id, files: new Map<string, AiTurnWrite>() }
    const key = path.toLowerCase()
    const count = (result.files.get(key)?.count ?? 0) + 1
    result.files.set(key, { path, count, restoredAfter: tool.restoredAfter })
    if (!turn) turns.set(tool.assistantMessageId, result)
  }
  return turns
}

/** 只为最新的中断轮次起草续聊；不修改历史，也不重放工具调用。 */
export function interruptedTurnDraft(conversation: Conversation | undefined) {
  const messages = conversation?.messages
  const last = messages?.at(-1)
  const request = messages?.at(-2)
  if (conversation?.archived || last?.role !== 'assistant' || (last.outcome !== 'stopped' && last.outcome !== 'error')
    || request?.role !== 'user' || !request.content.trim()) return undefined
  const writeResults = groupAiTurnWrites(conversation?.toolEvents ?? []).get(last.id)
  const writtenFiles = writeResults ? [...writeResults.files.values()].map(({ path, restoredAfter }) => path + (
    restoredAfter === 'deleted' ? '（随后恢复到创建前，当时已删除）' : restoredAfter === 'version' ? '（随后恢复过历史版本）' : ''
  )) : []
  return {
    assistantId: last.id,
    text: [
      '请继续上一轮未完成的部分。先根据上一轮的结果确认进度，不要重复已经完成的操作。',
      ...(writtenFiles.length ? [`上一轮已写入的文件：${writtenFiles.join('、')}。如需再改，先读取当前磁盘版本。`] : []),
      '',
      '原任务：',
      request.content,
    ].join('\n'),
    references: messageReferences(request).slice(0, MAX_AI_CONTEXT_REFERENCES),
  }
}

function messageChars(message: AiChatMessage): number {
  let chars = message.content.length
  for (const reference of messageReferences(message)) {
    if (reference.kind !== undefined) chars += JSON.stringify(reference).length
    else {
      chars += reference.path.length + reference.content.length + (reference.section?.name.length ?? 0)
      if (reference.diagnostic) chars += JSON.stringify(reference.diagnostic).length
    }
  }
  return chars
}

/** 只裁剪送给模型的上下文，不裁剪本地会话。保留当前输入和最近的完整轮次。 */
export function selectAiChatHistory(messages: AiChatMessage[]) {
  if (!messages.length) return { messages, omittedHistoryCount: 0 }
  const current = messages[messages.length - 1]
  const budget = Math.min(HISTORY_CONTEXT_CHARS, AI_CHAT_MAX_BODY_CHARS - messageChars(current))
  let remainingChars = budget
  let start = messages.length - 1
  while (start > 0) {
    let turnStart = start
    let turnChars = 0
    do {
      const message = messages[--turnStart]
      turnChars += messageChars(message)
      for (const action of message.toolActions ?? []) {
        turnChars += action.name.length + (action.path?.length ?? 0) + action.summary.length
      }
    } while (turnStart > 0 && messages[turnStart].role !== 'user')
    if (messages.length - turnStart > AI_CHAT_MAX_MESSAGES || turnChars > remainingChars) break
    start = turnStart
    remainingChars -= turnChars
  }
  return { messages: messages.slice(start), omittedHistoryCount: start }
}

export const DISK_EVIDENCE_LIMIT = 4
export const DISK_EVIDENCE_CHARS = 1400
const DISK_EVIDENCE_ROWS = 4

function compactEvidenceLine(text: string, limit = 320): string {
  const oneLine = text.replace(/[\r\n]/g, ' ')
  return oneLine.length > limit ? `${oneLine.slice(0, limit - 1)}…` : oneLine
}

function formatDiskEvidence(tool: ToolEvent): string | undefined {
  const location = (path: string, line?: number) => line && line > 0 ? `${path}:${line} ` : `${path} `
  const rows = <T>(items: readonly T[], format: (item: T) => string) => [
    ...items.slice(0, DISK_EVIDENCE_ROWS).map((item) => compactEvidenceLine(format(item))),
    ...(items.length > DISK_EVIDENCE_ROWS ? [`另有 ${items.length - DISK_EVIDENCE_ROWS} 条未随续聊带入`] : []),
  ]
  const { unitTemplateTrace: trace, projectFileSearch: files, projectTextSearch: search, unitAssetCheck: assets, rustDiagnostics: lint, sectionOutline: outline } = tool
  let lines: string[]
  if (trace?.source === 'disk') {
    const status = {
      found: '已定位原始声明', ignored: '选中 IGNORE', missing: '文件级配置未提供此字段',
      incomplete: '来源未确认', notLoaded: '单位不加载',
    }
    lines = [
      `模板追踪：${trace.path}${trace.field ? `；${trace.field.label}：${status[trace.field.status]}（仅原始声明）` : ''}${trace.truncated ? '；原结果已截断' : ''}`,
      ...rows(trace.entries, (entry) => `${entry.path ? location(entry.path, entry.line) : ''}${entry.message}`),
    ]
  } else if (files?.source === 'disk') {
    lines = [
      `文件名或路径「${files.query}」：${files.matches.length} 个文件${files.truncated ? '；原搜索结果不完整' : ''}（未查正文）`,
      ...rows(files.matches, (path) => path),
    ]
  } else if (search?.source === 'disk') {
    const subject = search.mode === 'unitName' ? '单位内部名' : search.mode === 'unitReference' ? '单位引用' : '搜索'
    const label = search.mode === 'unitName' ? '直接声明（未检查继承或别名）'
      : search.mode === 'unitReference' ? '字面引用（不代表运行时生效）' : '匹配'
    lines = [
      `${subject}「${search.query}」（${search.scope || '模组根目录'}）：${search.hits.length} 处${label}${search.moreMatches ? '；还有匹配未显示' : ''}${search.incomplete ? '；原扫描不完整' : ''}`,
      ...rows(search.hits, (hit) => `${location(hit.path, hit.line)}${hit.section ? `[${hit.section}] ` : ''}${hit.text}`),
    ]
  } else if (assets?.source === 'disk') {
    const { found, missing, unchecked } = assets.counts
    const section = typeof tool.args?.section === 'string' && tool.args.section.trim()
    lines = assets.parseError
      ? [`图片与音效检查未完成：${location(assets.path, assets.parseError.line)}${assets.parseError.message}`]
      : [
          `图片与音效（仅直接声明）：${assets.path}${section ? ` [${section}]` : ''}；${found} 个存在，${missing} 个缺失或无效，${unchecked} 个未核验${assets.truncated ? '；原结果已截断' : ''}`,
          ...rows(assets.issues, (issue) => `${location(assets.path, issue.line)}${issue.message}`),
        ]
  } else if (outline?.source === 'disk') {
    const { path, sections, startLine, nextStartLine, parseError } = outline
    lines = [
      `配置节大纲：${path}，从第 ${startLine} 行起；${sections.length} 个节${nextStartLine ? `；可从第 ${nextStartLine} 行继续` : ''}`,
      ...(parseError ? [compactEvidenceLine(`${location(path, parseError.line)}${parseError.message}，后续未解析`)] : []),
      ...rows(sections, (section) => `${location(path, section.line)}[${section.name}]`),
    ]
  } else if (lint?.source === 'disk') {
    const scope = lint.semantics === 'direct' ? '（含直接声明的数值检查，不展开模板或变量）'
      : lint.semantics === 'not-loaded' ? '（文件不加载，未查数值语义）' : ''
    lines = [
      `配置诊断${scope}：${lint.path}${lint.range ? ` 第 ${lint.range.startLine}–${lint.range.endLine} 行` : ''}；${lint.count} 条${lint.truncated ? '；原结果已截断' : ''}`,
      ...rows(lint.diagnostics, (item) => `${location(lint.path, item.line)}[${item.severity}] ${item.message}`),
    ]
  } else {
    return undefined
  }
  const summary = [compactEvidenceLine(lines[0]), ...lines.slice(1)].join('\n')
  return summary.length > DISK_EVIDENCE_CHARS ? `${summary.slice(0, DISK_EVIDENCE_CHARS - 1)}…` : summary
}

/** 只重放仍属于本会话的成功读取，不附带写入内容、审批或其他项目的证据。 */
export function recentDiskEvidence(conversation: Conversation | undefined): string[] {
  const messages = new Set(conversation?.messages.filter((message) => message.role === 'assistant').map((message) => message.id))
  const events = conversation?.toolEvents ?? []
  const evidence: string[] = []
  for (let i = events.length - 1; i >= 0 && evidence.length < DISK_EVIDENCE_LIMIT; i--) {
    const tool = events[i]
    if (tool.type !== 'tool_end' || !tool.ok || !tool.assistantMessageId || !messages.has(tool.assistantMessageId)) continue
    const summary = formatDiskEvidence(tool)
    if (summary) evidence.push(summary)
  }
  return evidence.reverse()
}

/** 自动生成下一个对话标题：对话 1、对话 2 … */
export function nextConversationTitle(conversations: Conversation[]): string {
  let max = 0
  for (const c of conversations) {
    const m = /^对话 (\d+)$/.exec(c.title)
    if (m) max = Math.max(max, Number(m[1]))
  }
  return `对话 ${max + 1}`
}

/** 按更新时间倒序（新的在前），归档的排最后 */
export function sortConversations(list: Conversation[]): Conversation[] {
  return [...list].sort((a, b) => {
    if (a.archived !== b.archived) return a.archived ? 1 : -1
    return b.updatedAt - a.updatedAt
  })
}

/** 恢复时只接受仍存在且属于该项目的会话；历史索引可能指向已删除会话。 */
export function lastConversationInProject(
  conversations: readonly Conversation[],
  lastActiveByProject: Readonly<Record<string, string | null>>,
  projectId: string | null,
): string | null {
  if (!projectId) return null
  const id = lastActiveByProject[projectId]
  return id && conversations.some((conversation) => conversation.id === id && conversation.projectId === projectId) ? id : null
}

export function formatRelativeTime(ts: number, now = Date.now()): string {
  const diff = Math.max(0, now - ts)
  const minute = 60_000
  const hour = 60 * minute
  const day = 24 * hour
  if (diff < minute) return '刚刚'
  if (diff < hour) return `${Math.floor(diff / minute)} 分钟前`
  if (diff < day) return `${Math.floor(diff / hour)} 小时前`
  if (diff < 7 * day) return `${Math.floor(diff / day)} 天前`
  const d = new Date(ts)
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`
}
