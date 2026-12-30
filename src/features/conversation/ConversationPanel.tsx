import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { useWorkspaceStore } from '../../stores/workspace'
import { messageReferences, formatRelativeTime, groupAiTurnWrites, interruptedTurnDraft } from '../../utils/conversation'
import { isRustConfigFile } from '../../utils/paths'
import { AppIcon } from '../../components/AppIcon'
import { Modal } from '../../components/Modal'
import { joinProjectPath } from '../ai/aiQualityCheck'
import { validateRuleSet, runCustomRulesOnText, type CustomRuleSet } from '../editor/semanticChecks'
import { invalidateProjectRulesCache } from '../editor/rustLint'
import type { AiContextReference, Conversation, ToolEvent } from '../../types/domain'
import type { AiHistoryMeta, AiLintItem, AiRustDiagnostics } from '../../types/ai'

// 面板切换或暂时卸载时仍保留文字草稿，直到发送。
const conversationDrafts = new Map<string, string>()
const DIAGNOSTIC_QUESTION = '请解释这条编辑器诊断，并给出修正建议。'
const diagnosticLabels = { error: '错误', warning: '警告', info: '提示', hint: '提示' }

const searchReferenceLabels = { path: '文件搜索', text: '正文搜索', unitName: '单位声明搜索', unitReference: '单位引用搜索' }

function referenceLabel(reference: AiContextReference) {
  if (reference.kind === 'modCheck') {
    const first = reference.locations[0]
    return `${reference.source}：${first?.path ?? '未指定文件'}${first?.line ? ` 第 ${first.line} 行${first.column ? `，第 ${first.column} 列` : ''}` : ''}`
  }
  if (reference.kind === 'diskSearch') {
    return `${searchReferenceLabels[reference.mode]}：${reference.path}${reference.match ? ` 第 ${reference.match.line} 行` : ''}`
  }
  return `${reference.path}${reference.section ? ` [${reference.section.name}]` : ''} 第 ${reference.startLine} 行`
}

function ContextReferencePreview({ reference }: { reference: AiContextReference }) {
  if (reference.kind === 'modCheck') {
    const details = [
      '检查时的磁盘结果，不含文件正文。',
      `${diagnosticLabels[reference.severity]}：${reference.message}`,
      reference.ruleId && `规则：${reference.ruleId}`,
      reference.suggestion && `建议：${reference.suggestion}`,
      ...reference.locations.map(({ path, line, column }) => line ? `${path}:${line}${column ? `:${column}` : ''}` : path),
      reference.omittedLocations && `另有 ${reference.omittedLocations} 处位置未附加`,
    ].filter(Boolean).join('\n')
    return <details className="msg-context-reference">
      <summary title={reference.message}>{referenceLabel(reference)}</summary>
      <pre>{details}</pre>
    </details>
  }
  if (reference.kind === 'diskSearch') {
    const match = reference.match
    return <details className="msg-context-reference">
      <summary title={reference.path}>{referenceLabel(reference)}</summary>
      <pre>{`搜索词：${reference.query}\n${match ? '搜索时的磁盘摘录，不是文件全文。' : '搜索时的磁盘路径，不附带正文。'}`}
        {match && `\n${match.section ? `[${match.section}] ` : ''}${match.text}`}</pre>
    </details>
  }
  const { path, startLine, endLine, content, diagnostic, section } = reference
  const lines = startLine === endLine ? `第 ${startLine} 行` : `第 ${startLine}–${endLine} 行`
  const details = diagnostic ? [
    `${diagnosticLabels[diagnostic.severity]}：${diagnostic.message}`,
    diagnostic.ruleId && `规则：${diagnostic.ruleId}`,
    diagnostic.evidence && `证据：${diagnostic.evidence}`,
    diagnostic.suggestion && `建议：${diagnostic.suggestion}`,
  ].filter(Boolean).join('\n') : ''
  return <details className="msg-context-reference">
    <summary title={`${path} · ${lines}`}>{diagnostic ? '编辑器诊断' : section ? `配置节 [${section.name}]` : '引用选区'}：{path} · {lines}{section?.truncated ? '（已截断）' : ''}</summary>
    {diagnostic && <pre>{details}{content && `\n\n附加时的编辑器快照（可能未保存）：\n${content}`}</pre>}
    {!diagnostic && <pre>{'附加时的编辑器快照（可能未保存）：\n'}{content}</pre>}
  </details>
}

function renderAssistantText(text: string) {
  // 围栏代码块渲染（注意：[\s\S] 是「任意字符」，不能写成 [\\s\\S]——双重转义会匹配字面反斜杠导致围栏永不命中）
  const parts = text.split(/(```[\s\S]*?```)/g)
  return parts.map((part, index) =>
    part.startsWith('```') ? <pre key={index} className="assistant-code">{part.replace(/^```[^\n]*\n?/, '').replace(/```$/, '')}</pre> : <span key={index}>{part}</span>,
  )
}

const RECENT_LIMIT = 3

export function ConversationHome({ hasProject, conversations, onOpen, onShowHistory }: {
  hasProject: boolean
  conversations: Conversation[]
  onOpen: (id: string) => void
  onShowHistory: () => void
}) {
  const recent = conversations.filter((conversation) => !conversation.archived).slice(0, RECENT_LIMIT)

  return (
    <div className="conv-home">
      {recent.length > 0 && (
        <section aria-label="最近会话">
          <h3 className="conv-section-label">最近会话</h3>
          <ul className="conv-list">
            {recent.map((conv) => (
              <li key={conv.id} className="conv-item">
                <ConversationLink conv={conv} onOpen={onOpen} />
              </li>
            ))}
          </ul>
          {conversations.length > recent.length && (
            <button type="button" className="conv-link" onClick={onShowHistory}>查看全部（{conversations.length}）</button>
          )}
        </section>
      )}
      <div className="conv-empty">
        <AppIcon name="message" size={32} />
        <div>{hasProject ? (recent.length > 0 ? '选择会话，或开始新的对话' : '还没有近期会话') : '打开项目后即可创建 AI 对话'}</div>
      </div>
    </div>
  )
}

export function ConversationHistory({ conversations, activeId, onOpen, onRename }: {
  conversations: Conversation[]
  activeId: string | null
  onOpen: (id: string) => void
  onRename: (conv: Conversation) => void
}) {
  const [query, setQuery] = useState('')
  const searchRef = useRef<HTMLInputElement>(null)
  useEffect(() => { searchRef.current?.focus() }, [])

  const keyword = query.trim().toLowerCase()
  const matches = conversations.flatMap((conv) => {
    const userMessages = conv.messages.filter((message) => message.role === 'user')
    const matchingMessage = keyword && userMessages.find((message) => message.content.toLowerCase().includes(keyword))
    return !keyword || matchingMessage || conv.title.toLowerCase().includes(keyword)
      ? [{ conv, preview: (matchingMessage || userMessages[0])?.content }]
      : []
  })

  return (
    <div className="conv-history">
      <label className="conv-history-search">
        <AppIcon name="search" size={15} />
        <input ref={searchRef} type="search" aria-label="搜索会话" placeholder="搜索标题或提问" value={query} onChange={(e) => setQuery(e.target.value)} />
      </label>
      <div className="conv-history-results">
        {matches.length === 0 ? (
          <p className="conv-history-empty" role="status">{keyword ? '没有匹配的会话' : '这个项目还没有会话'}</p>
        ) : (
          [false, true].map((archived) => {
            const group = matches.filter(({ conv }) => conv.archived === archived)
            if (!group.length) return null
            return (
              <section className="conv-history-group" key={String(archived)} aria-label={archived ? '已归档' : '近期会话'}>
                <h3 className="conv-section-label">{archived ? '已归档' : '按最近更新'}</h3>
                <ul className="conv-list">
                  {group.map(({ conv, preview }) => (
                    <ConversationHistoryItem key={conv.id} conv={conv} preview={preview} current={conv.id === activeId} onOpen={onOpen} onRename={onRename} />
                  ))}
                </ul>
              </section>
            )
          })
        )}
      </div>
    </div>
  )
}

function ConversationLink({ conv, preview, current, onOpen }: { conv: Conversation; preview?: string; current?: boolean; onOpen: (id: string) => void }) {
  return (
    <button type="button" className="conv-item-link" aria-current={current || undefined} onClick={() => onOpen(conv.id)}>
      <span className="conv-info">
        <span className="conv-title" title={conv.title}>{conv.title}</span>
        {preview && <span className="conv-preview">{preview}</span>}
      </span>
      <time className="conv-time" dateTime={new Date(conv.updatedAt).toISOString()}>{formatRelativeTime(conv.updatedAt)}</time>
    </button>
  )
}

function ConversationHistoryItem({ conv, preview, current, onOpen, onRename }: {
  conv: Conversation
  preview?: string
  current: boolean
  onOpen: (id: string) => void
  onRename: (conv: Conversation) => void
}) {
  const toggleArchive = useWorkspaceStore((s) => s.toggleArchiveConversation)
  const requestConfirm = useWorkspaceStore((s) => s.requestConfirm)
  const [expanded, setExpanded] = useState(false)
  const moreRef = useRef<HTMLButtonElement>(null)

  return (
    <li
      className={`conv-item${current ? ' active' : ''}`}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setExpanded(false) }}
      onKeyDown={(e) => {
        if (!expanded || e.key !== 'Escape') return
        e.stopPropagation()
        setExpanded(false)
        moreRef.current?.focus()
      }}
    >
      <div className="conv-item-line">
        <ConversationLink conv={conv} preview={preview} current={current} onOpen={onOpen} />
        <button
          ref={moreRef}
          type="button"
          className="icon-btn conv-more"
          title="更多操作"
          aria-label={`更多操作：${conv.title}`}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
            <circle cx="3" cy="8" r="1" /><circle cx="8" cy="8" r="1" /><circle cx="13" cy="8" r="1" />
          </svg>
        </button>
      </div>
      {expanded && (
        <div className="conv-item-actions">
          <button type="button" className="conv-link" onClick={() => { setExpanded(false); onRename(conv) }}>重命名</button>
          <button type="button" className="conv-link" onClick={() => { setExpanded(false); toggleArchive(conv.id) }}>{conv.archived ? '取消归档' : '归档'}</button>
          <button type="button" className="conv-link danger" onClick={() => {
            setExpanded(false)
            requestConfirm({
              title: '删除对话',
              message: `确定删除「${conv.title}」吗？对话记录将被永久删除。`,
              danger: true,
              confirmText: '删除',
              onConfirm: () => {
                const deleted = useWorkspaceStore.getState().deleteConversation(conv.id)
                if (!deleted) return
                conversationDrafts.delete(conv.id)
              },
            })
          }}>删除</button>
        </div>
      )}
    </li>
  )
}

function toolLabel(name: string): string {
  const labels: Record<string, string> = {
    listProject: '查看项目结构',
    readFile: '读取文件',
    searchInProject: '搜索项目文件名',
    grepInProject: '搜索项目内容',
    codeTable: '查询代码表',
    queryReference: '查询模组参考资料',
    sectionOutline: '查看节大纲',
    traceUnitTemplates: '追踪单位模板',
    checkUnitAssets: '核对单位图片与音效',
    rustDiagnostics: '检查铁锈配置',
    writeFile: '写入文件',
    applyDiff: '应用文件修改',
    generateCheckCases: '生成检查用例',
  }
  return labels[name] ?? name
}

export function ConversationView({ id, visible }: { id: string; visible: boolean }) {
  const conversation = useWorkspaceStore((s) => s.conversations.find((c) => c.id === id))
  const messages = useMemo(() => conversation?.messages ?? [], [conversation])
  const toolEvents = useMemo(() => conversation?.toolEvents ?? [], [conversation])
  // 时间线：消息与工具事件按时间穿插渲染（工具卡片不该堆在消息上方）
  const timeline = useMemo(() => {
    const items: Array<
      | { key: string; at: number; kind: 'msg'; msg: (typeof messages)[number] }
      | { key: string; at: number; kind: 'tool'; tool: (typeof toolEvents)[number] }
    > = [
      ...messages.map((m) => ({ key: `m-${m.id}`, at: m.createdAt, kind: 'msg' as const, msg: m })),
      ...toolEvents.map((t) => ({ key: `t-${t.id}`, at: t.createdAt, kind: 'tool' as const, tool: t })),
    ]
    items.sort((a, b) => a.at - b.at)
    return items
  }, [messages, toolEvents])
  const writeSummaries = useMemo(() => {
    const summaries = new Map<string, { title: string; items: FileFinding[] }>()
    const writes = groupAiTurnWrites(toolEvents)
    for (const message of messages) {
      if (message.role !== 'assistant' || !message.outcome) continue
      const turn = writes.get(message.id)
      if (!turn) continue
      summaries.set(turn.lastResultId, {
        title: `本轮曾写入 ${turn.files.size} 个文件${message.outcome === 'stopped' ? '（已停止）' : message.outcome === 'error' ? '（本轮失败）' : ''}`,
        items: [...turn.files.values()].map(({ path, count, restoredAfter }) => ({
          path, line: 0,
          message: `${count} 次成功写入${restoredAfter === 'deleted' ? '；随后恢复到创建前，当时已删除' : restoredAfter === 'version' ? '；随后恢复过历史版本' : ''}`,
          ...(restoredAfter !== 'deleted' && isRustConfigFile(path) ? { targetPath: path } : {}),
        })),
      })
    }
    return summaries
  }, [messages, toolEvents])
  const sendAiMessage = useWorkspaceStore((s) => s.sendAiMessage)
  const toggleArchiveConversation = useWorkspaceStore((s) => s.toggleArchiveConversation)
  const aiStreaming = useWorkspaceStore((s) => s.aiStreamingConversationId === id)
  const aiStopping = useWorkspaceStore((s) => s.aiStopping)
  const stopAiMessage = useWorkspaceStore((s) => s.stopAiMessage)
  // 旧会话的相对路径不能在另一个项目里打开或执行。
  const projectRootPath = useWorkspaceStore((s) => s.activeProjectId === conversation?.projectId
    ? s.projects.find((p) => p.id === s.activeProjectId)?.rootPath ?? '' : '')
  // P3：全局流锁（任何对话正在流式回复时都不能发送，与 store 的全局锁一致——
  // 否则切到另一个对话发送会清空输入框却被 store 拒绝，草稿丢失）
  const anyStreaming = useWorkspaceStore((s) => s.aiStreamingConversationId !== null)
  const openSettings = useWorkspaceStore((s) => s.openSettings)
  const [providerReady, setProviderReady] = useState(false)

  useEffect(() => {
    let alive = true
    const refreshStatus = () => {
      void import('../../services/bridge').then(({ getBridge }) => getBridge().ai.keyStatus())
        .then((status) => { if (alive) setProviderReady(status.configured) })
        .catch(() => { if (alive) setProviderReady(false) })
    }
    refreshStatus()
    window.addEventListener('new-api-key-status-changed', refreshStatus)
    return () => {
      alive = false
      window.removeEventListener('new-api-key-status-changed', refreshStatus)
    }
  }, [visible])
  const activeTabId = useWorkspaceStore((s) => s.activeTabId)
  const editorSelection = useWorkspaceStore((s) => s.editorSelection)
  const references = useWorkspaceStore((s) => s.aiContextDrafts[id])
  const addAiContextDraft = useWorkspaceStore((s) => s.addAiContextDraft)
  const addAiActiveSectionDraft = useWorkspaceStore((s) => s.addAiActiveSectionDraft)
  const addAiToolFindingDraft = useWorkspaceStore((s) => s.addAiToolFindingDraft)
  const canReferenceSection = useWorkspaceStore((s) => s.activeTabId === s.editorPos.tabId
    && s.openTabs.some((tab) => tab.id === s.activeTabId && isRustConfigFile(tab.path)))
  const removeAiContextDraft = useWorkspaceStore((s) => s.removeAiContextDraft)
  const composer = useWorkspaceStore((s) => s.aiComposerRequest?.conversationId === id ? s.aiComposerRequest : null)
  const [input, setInput] = useState(() => conversationDrafts.get(id) ?? '')
  const messagesRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const shouldStickToBottomRef = useRef(true)
  const imeEnterGuardRef = useRef(0)

  // 输入法弹起（可视视口底部上移/收缩）时把输入框保持在可视区内：
  // 键盘 overlay 模式下布局视口不变，只有 visualViewport 变化能感知；
  // 桌面 Electron 的 visualViewport 高度恒等于布局视口，此守卫不会触发滚动
  useEffect(() => {
    const vv = window.visualViewport
    const keepInputVisible = () => {
      if (!vv || vv.height >= window.innerHeight) return // 键盘未弹起：不打扰桌面滚动
      inputRef.current?.scrollIntoView({ block: 'nearest' })
    }
    vv?.addEventListener('resize', keepInputVisible)
    vv?.addEventListener('scroll', keepInputVisible)
    return () => {
      vv?.removeEventListener('resize', keepInputVisible)
      vv?.removeEventListener('scroll', keepInputVisible)
    }
  }, [])

  const providerHint = '请先在 AI 设置中保存 New API Key'
  const issueReferences = references?.filter((reference) => reference.kind === 'modCheck' || (reference.kind === undefined && reference.diagnostic)) ?? []
  const diagnosticQuestion = issueReferences.length > 1 ? '请解释这些检查结果，并分别给出修正建议。'
    : issueReferences.length === 1 ? issueReferences[0].kind === 'modCheck'
      ? '请解释这条模组检查结果，并给出修正建议。'
      : DIAGNOSTIC_QUESTION
    : ''
  const messageText = input.trim() || diagnosticQuestion
  const focusedComposer = useRef<typeof composer>(null)

  useEffect(() => {
    if (!composer || !visible || !providerReady || !diagnosticQuestion || focusedComposer.current === composer) return
    focusedComposer.current = composer
    inputRef.current?.focus()
  }, [composer, visible, providerReady, diagnosticQuestion])

  // 用户停在底部附近时才跟随新消息；向上阅读历史时保持当前位置。
  useEffect(() => {
    const el = messagesRef.current
    if (!visible || !el || !shouldStickToBottomRef.current) return
    el.scrollTop = el.scrollHeight
  }, [timeline, visible])

  const continuation = useMemo(() => interruptedTurnDraft(conversation), [conversation])
  const draftOccupied = input.length > 0 || !!references?.length
  const prepareContinuation = () => {
    if (!continuation || draftOccupied || anyStreaming || !providerReady || !projectRootPath) return
    setInput(continuation.text)
    conversationDrafts.set(id, continuation.text)
    continuation.references.forEach((reference) => addAiContextDraft(id, reference))
    inputRef.current?.focus()
  }

  const send = () => {
    if (!messageText || !providerReady || aiStreaming || anyStreaming) return
    const run = sendAiMessage(id, messageText, references)
    if (!run) return
    // 只清理已入历史的草稿；项目切换等原因拒收时，原文字和引用都留在输入区。
    setInput('')
    conversationDrafts.delete(id)
    removeAiContextDraft(id)
    void run
  }

  return (
    <div className="conversation-view">
      <div
        className="conv-messages"
        ref={messagesRef}
        onScroll={() => {
          const el = messagesRef.current
          if (!el) return
          shouldStickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
        }}
      >
        {messages.length === 0 ? (
          <div className="conv-empty">
            <AppIcon name="message" size={32} />
            <div>{conversation?.archived ? '暂无对话消息' : providerReady ? '要做什么模组？' : providerHint}</div>
            {!conversation?.archived && providerReady && <div className="stage-hint">可以问代码，也可以让 AI 帮你修改模组。</div>}
            {!conversation?.archived && !providerReady && <button type="button" className="conv-link" onClick={() => openSettings('ai')}>打开 AI 设置</button>}
          </div>
        ) : (
          timeline.map((item) =>
            item.kind === 'tool' ? (
              <Fragment key={item.key}>
                <ToolCard tool={item.tool} rootPath={projectRootPath}
                  onReferenceFinding={providerReady && projectRootPath && !conversation?.archived ? (index) => {
                    if (addAiToolFindingDraft(id, item.tool.id, index)) inputRef.current?.focus()
                  } : undefined} />
                {writeSummaries.has(item.tool.id) && (
                  <FileFindings {...writeSummaries.get(item.tool.id)!} rootPath={projectRootPath}
                    targetLabel="打开配置" summary="仅汇总这一轮实际成功的写入，不代表文件当前仍是该版本。" />
                )}
              </Fragment>
            ) : (
              <div key={item.key} className={`msg msg-${item.msg.role}`}>
                {item.msg.role === 'assistant' && item.msg.reasoning && (
                  <details className="msg-reasoning" open={item.msg.content === ''}>
                    <summary>{item.msg.content === '' ? 'AI 思考中…' : '思考过程'}</summary>
                    <div className="msg-reasoning-body">{item.msg.reasoning}</div>
                  </details>
                )}
                <div className="msg-bubble">
                  {item.msg.role === 'assistant' ? renderAssistantText(item.msg.content) : item.msg.content}
                  {/* 仅流式进行中且内容为空时显示「正在思考…」：done 后为空内容不再挂着占位符 */}
                  {item.msg.role === 'assistant' && item.msg.content === '' && !item.msg.reasoning && aiStreaming && <span className="msg-streaming">正在思考…</span>}
                </div>
                {item.msg.role === 'user' && messageReferences(item.msg).map((reference, index) => (
                  <ContextReferencePreview key={`${referenceLabel(reference)}:${index}`} reference={reference} />
                ))}
                {item.msg.role === 'assistant' && item.msg.outcome && (
                  <span className={`msg-outcome${item.msg.outcome === 'error' ? ' msg-outcome-error' : ''}`}>
                    {item.msg.outcome === 'completed' ? '已完成' : item.msg.outcome === 'stopped' ? '已停止'
                      : item.msg.outcomeDetail ? `请求失败：${item.msg.outcomeDetail}` : '请求失败'}
                  </span>
                )}
                {continuation?.assistantId === item.msg.id && (
                  <button
                    type="button"
                    className="conv-link"
                    disabled={draftOccupied || anyStreaming || !providerReady || !projectRootPath}
                    title={draftOccupied ? '先发送或清空当前草稿，不会覆盖它' : '把原任务和引用放回输入框，不会自动发送'}
                    onClick={prepareContinuation}
                  >
                    准备续聊
                  </button>
                )}
                {/* M29：AI 回复可直接复制（全局禁选下鼠标拖选不便，给显式按钮） */}
                {item.msg.role === 'assistant' && item.msg.content !== '' && <CopyMessageButton text={item.msg.content} />}
              </div>
            ),
          )
        )}
      </div>

      <div className="conv-input-area">
        {conversation?.archived ? (
          <div className="conv-input-row">
            <span className="hint">已归档，取消归档后可继续对话。</span>
            <button type="button" className="btn" onClick={() => toggleArchiveConversation(id)}>取消归档</button>
          </div>
        ) : (
          <>
            <div className="conv-context-row">
              <button
                type="button"
                className="conv-link"
                disabled={!providerReady || editorSelection?.tabId !== activeTabId}
                onClick={() => {
                  if (editorSelection?.tabId === activeTabId) addAiContextDraft(id, editorSelection.reference)
                }}
              >
                引用当前选区
              </button>
              <button
                type="button"
                className="conv-link"
                title="将光标所在的配置节加入草稿，不会立即发送"
                disabled={!providerReady || !canReferenceSection}
                onClick={() => {
                  if (addAiActiveSectionDraft(id)) inputRef.current?.focus()
                }}
              >
                引用当前节
              </button>
            </div>
            {references && <div className="conv-draft-references" role="group" aria-label="待发送的引用">
              {references.map((reference, index) => (
                <div className="conv-draft-reference" key={`${referenceLabel(reference)}:${index}`}>
                  <ContextReferencePreview reference={reference} />
                  <button type="button" className="conv-link" aria-label={`移除第 ${index + 1} 条引用：${referenceLabel(reference)}`} onClick={() => removeAiContextDraft(id, reference)}>移除</button>
                </div>
              ))}
            </div>}
            <textarea
              ref={inputRef}
              className="conv-input"
              value={input}
              // 低-5：textarea 不禁用（流式中允许起草下一条；发送守卫已覆盖全部流式场景）
              disabled={!providerReady}
              placeholder={providerReady ? diagnosticQuestion || '输入你的模组需求…' : providerHint}
              aria-label="对话输入框"
              onFocus={() => inputRef.current?.scrollIntoView({ block: 'nearest' })}
              onChange={(e) => {
                setInput(e.target.value)
                conversationDrafts.set(id, e.target.value)
              }}
              onCompositionEnd={() => {
                // 中文输入法确认候选词后，浏览器有时会紧接着补发一次 Enter。
                imeEnterGuardRef.current = Date.now()
              }}
              onKeyDown={(e) => {
                // 低-2：IME 组合输入（拼音/五笔候选确认）的 Enter 不触发发送。
                // keyCode 229 兼容部分 Windows 输入法在 isComposing 已经变为 false 后的事件。
                const nativeEvent = e.nativeEvent
                if (e.key === 'Enter' && !e.shiftKey) {
                  if (
                    nativeEvent.isComposing ||
                    nativeEvent.keyCode === 229 ||
                    Date.now() - imeEnterGuardRef.current < 500
                  ) {
                    e.preventDefault()
                    return
                  }
                  e.preventDefault()
                  send()
                }
              }}
            />
            <div className="conv-input-row">
              <span className="hint">
                {aiStreaming
                  ? 'AI 正在回复…'
                  : anyStreaming
                    ? 'AI 正在其他对话回复，请稍候'
                    : !providerReady
                      ? providerHint
                      : 'Enter 发送，Shift+Enter 换行'}
              </span>
              <button
                type="button"
                className="btn primary conv-send"
                disabled={aiStopping || (!aiStreaming && (!providerReady || anyStreaming || !messageText))}
                onClick={() => {
                  if (aiStreaming) {
                    void stopAiMessage(id)
                  } else {
                    send()
                  }
                }}
                aria-label={aiStreaming ? (aiStopping ? '停止中' : '停止 AI 回复') : '发送消息'}
              >
                {aiStreaming ? (aiStopping ? '停止中' : '停止') : anyStreaming ? '等待中' : '发送'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

/** 工具卡片：writeFile 成功后提供「撤销此修改 / 修改历史」入口（任务 2），
 * 质检发现问题时下方展示可操作清单（任务 3）；
 * generateCheckCases（M19）提供「试运行 / 保存为项目规则」。 */
function ToolCard({ tool, rootPath, onReferenceFinding }: { tool: ToolEvent; rootPath: string; onReferenceFinding?: (index: number) => void }) {
  const aiRestoreFileVersion = useWorkspaceStore((s) => s.aiRestoreFileVersion)
  const notify = useWorkspaceStore((s) => s.notify)
  const [historyOpen, setHistoryOpen] = useState(false)
  const done = tool.type === 'tool_end'
  const isWrite = done && (tool.name === 'writeFile' || tool.name === 'applyDiff')
  const isCases = done && tool.name === 'generateCheckCases'
  const diskRead = done && tool.ok && tool.name === 'readFile' ? tool.diskRead : undefined
  if (diskRead) {
    const { path, range, truncated } = diskRead
    const canOpen = isRustConfigFile(path)
    const nextLine = truncated && range && range.endLine < range.totalLines ? range.endLine + 1 : undefined
    return <FileFindings rootPath={rootPath} path={path} title={tool.summary ?? '读取磁盘配置'}
      summary={`这是读取时的磁盘版本，不包含编辑器中未保存的修改。${nextLine ? `可从第 ${nextLine} 行继续读取后续内容。` : ''}`}
      items={canOpen ? [range ? { line: range.startLine, message: '片段起始行' } : { line: 0, message: '', targetPath: path }] : []}
      targetLabel="打开配置" />
  }
  const diagnostics = done && tool.ok && tool.name === 'rustDiagnostics' ? tool.rustDiagnostics : undefined
  if (diagnostics) return <LintBox tool={tool} rootPath={rootPath} diagnostics={diagnostics} onReferenceFinding={onReferenceFinding} />
  const assetCheck = done && tool.ok && tool.name === 'checkUnitAssets' ? tool.unitAssetCheck : undefined
  if (assetCheck) {
    const { counts, parseError, path, truncated, issues, previews = [] } = assetCheck
    const title = parseError
      ? '配置语法不完整，未核对资源'
      : counts.found + counts.missing + counts.unchecked === 0 ? '未找到图片或音效声明' : `图片与音效：${counts.missing} 个缺失或无效，${counts.unchecked} 个未核验`
    const items: FileFinding[] = parseError
      ? [{ ...parseError, severity: 'error' }]
      : [...issues.map(({ status, ...issue }): FileFinding => ({ ...issue, severity: status === 'missing' ? 'error' : 'info' })), ...previews]
    return (
      <FileFindings rootPath={rootPath} path={path} title={title} items={items} targetLabel="预览资源"
        summary={`${parseError ? '' : `${counts.found} 个资源文件存在。${previews.length ? '可打开下方资源预览；检查未验证文件能否解码。' : ''}`}${truncated ? '结果已截断，可按节重新检查。' : ''}仅核对磁盘配置中的直接声明，不包含继承或未保存的内容。`}
        suffix={truncated ? '（已截断）' : ''} />
    )
  }
  const fileSearch = done && tool.ok && tool.name === 'searchInProject' ? tool.projectFileSearch : undefined
  if (fileSearch) {
    const { query, matches, truncated } = fileSearch
    const title = `文件名或路径「${query}」：${matches.length ? `${matches.length} 个文件` : truncated ? '已扫描部分无匹配' : '未找到文件'}`
    return <FileFindings rootPath={rootPath} title={title} suffix={truncated ? '（结果不完整）' : ''}
      summary={`仅按磁盘文件名或相对路径匹配，不搜索正文。${truncated ? '可用更具体的文件名或路径缩小范围。' : ''}`}
      items={matches.map((path) => ({ line: 0, message: '', path, ...(isRustConfigFile(path) && { targetPath: path }) }))}
      targetLabel="打开配置" onReference={onReferenceFinding} />
  }
  const search = done && tool.ok && tool.name === 'grepInProject' ? tool.projectTextSearch : undefined
  if (search) {
    const { hits, query, scope, moreMatches, incomplete, mode } = search
    const byUnitName = mode === 'unitName'
    const byUnitReference = mode === 'unitReference'
    const label = byUnitName ? '直接声明' : byUnitReference ? '字面引用' : '匹配'
    const subject = byUnitName ? '单位内部名' : byUnitReference ? '单位引用' : '搜索'
    const title = `${subject}「${query}」：${hits.length ? `${hits.length} 处${label}` : `${incomplete ? '已扫描部分无' : '未找到'}${label}`}`
    const summary = [
      moreMatches && '还有匹配未显示，可缩小搜索范围。',
      incomplete && '扫描不完整，部分文件或声明未检查。',
      byUnitName && '仅核对 .ini 中直接声明的 [core] name，不核对继承、别名或游戏注册结果。',
      byUnitReference && '仅核对 .ini/.template 的常见建造、转换和生成字段，不判断继承、别名或运行时是否生效。',
      '仅搜索磁盘内容；未保存的编辑可能改变行号。',
    ].filter(Boolean).join('')
    return <FileFindings rootPath={rootPath} path={scope} title={title} summary={summary} onReference={onReferenceFinding}
      items={hits.map(({ path, line, text, section }) => ({ path, line, message: section ? `[${section}] ${text}` : text }))} />
  }
  const outline = done && tool.ok && tool.name === 'sectionOutline' ? tool.sectionOutline : undefined
  if (outline) {
    const { path, sections, startLine, nextStartLine, parseError } = outline
    const title = sections.length ? `配置节大纲：${sections.length} 个节`
      : parseError ? '配置语法不完整，未找到可定位的节' : '未找到配置节'
    const items: FileFinding[] = sections.map(({ name, line }) => ({ message: `[${name}]`, line }))
    if (parseError) items.push({ ...parseError, severity: 'error' })
    return <FileFindings rootPath={rootPath} path={path} title={title} items={items}
      suffix={nextStartLine ? '（还有节）' : ''}
      summary={`磁盘大纲，从第 ${startLine} 行起；未保存的编辑可能改变行号。${nextStartLine ? `可从第 ${nextStartLine} 行继续查节。` : ''}${parseError ? '多行字符串未闭合，后续未解析。' : ''}`} />
  }
  const templates = done && tool.ok && tool.name === 'traceUnitTemplates' ? tool.unitTemplateTrace : undefined
  if (templates) {
    const { path, entries, truncated, field } = templates
    const fieldStatus = field && {
      found: '已定位原始声明', ignored: '选中 IGNORE', missing: '文件级配置未提供此字段',
      incomplete: '来源未确认', notLoaded: '单位不加载',
    }[field.status]
    return <FileFindings rootPath={rootPath} path={path}
      title={field ? `${field.label}：${fieldStatus}` : entries.length ? `模板追踪：${entries.length} 条` : '未发现模板依赖声明'}
      suffix={truncated ? '（已截断）' : ''}
      summary={`${truncated ? '可选一个模板继续追踪。' : ''}仅追踪磁盘声明，不计算游戏中的最终字段值；未保存的编辑可能改变行号。`}
      items={entries.map(({ path, line, message, targetPath }) => ({ path, line: line ?? 0, message, targetPath }))}
      targetLabel="打开模板" />
  }
  return (
    <>
      <div className={`tool-card${done && !tool.ok ? ' tool-card-error' : ''}`}>
        {!done ? (
          <>
            <AppIcon name="tools" size={13} className="tool-icon" />
            <span>正在{toolLabel(tool.name)}…</span>
            {typeof tool.args?.path === 'string' && <code className="tool-path">{tool.args.path}</code>}
          </>
        ) : (
          <>
            <AppIcon name={tool.ok ? 'check' : 'cross'} size={13} className="tool-icon" />
            <span>{tool.summary ?? toolLabel(tool.name)}{isWrite && tool.ok && tool.restoredAfter && (
              tool.restoredAfter === 'deleted' ? '（随后恢复到创建前，文件当时已删除）' : '（随后恢复过历史版本）'
            )}</span>
          </>
        )}
        {isWrite && tool.ok && rootPath && (
          <span className="tool-card-actions">
            {tool.path && tool.snapshotId && (
              <button
                className="btn"
                style={{ padding: '1px 8px', fontSize: 12 }}
                title="撤销这次写入，把文件恢复到写盘前的版本"
                onClick={() => void aiRestoreFileVersion(tool.path!, tool.snapshotId!)}
              >
                <AppIcon name="undo" size={11} /> 撤销此修改
              </button>
            )}
            {tool.path && tool.snapshotSkipped && (
              <span className="tool-snapshot-skipped" title="文件过大等原因未存档，本次修改不可撤销">
                ⚠ 本次修改不可撤销
              </span>
            )}
            {tool.path && (
              <button
                className="btn"
                style={{ padding: '1px 8px', fontSize: 12 }}
                title="查看该文件的历史版本，可恢复到任意版本"
                onClick={() => setHistoryOpen(true)}
              >
                <AppIcon name="clock" size={11} /> 修改历史
              </button>
            )}
          </span>
        )}
      </div>
      {isWrite && tool.ok && tool.lint && tool.lint.length > 0 && <LintBox tool={tool} rootPath={rootPath} />}
      {isCases && tool.ok && rootPath && <CheckCasesBox tool={tool} rootPath={rootPath} notify={notify} />}
      {historyOpen && rootPath && tool.path && <HistoryModal rootPath={rootPath} relPath={tool.path} onClose={() => setHistoryOpen(false)} />}
    </>
  )
}

/** AI 生成的检查用例（M19）：试运行验证 + 保存为项目规则（写入 rules/ 目录）。
 * 规则来自工具参数（AI 生成，主进程已用同一 schema 校验）。 */
function CheckCasesBox({ tool, rootPath, notify }: { tool: ToolEvent; rootPath: string; notify: (m: string) => void }) {
  const [open, setOpen] = useState(false)
  const [runState, setRunState] = useState<'idle' | 'running' | 'done' | 'error'>('idle')
  const [runResult, setRunResult] = useState<Array<{ rule: string; hits: Array<{ line: number; message: string }> }> | null>(null)
  const [saved, setSaved] = useState(false)
  // 卸载守卫：试运行/保存是异步的，对话被删除/切换时组件卸载，不再 setState
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // 从工具参数还原规则集（AI 生成 + 主进程校验通过；渲染层再校验一次防御）
  const set = useMemo<CustomRuleSet | null>(() => {
    const raw = tool.args?.rules
    if (!Array.isArray(raw)) return null
    const v = validateRuleSet({ formatVersion: 1, name: 'AI 生成规则', rules: raw })
    return v.ok ? v.set : null
  }, [tool.args?.rules])
  const targetPath = typeof tool.args?.targetPath === 'string' ? tool.args.targetPath : null
  const totalHits = runResult?.reduce((sum, r) => sum + r.hits.length, 0) ?? 0

  /** 试运行：把用例跑在目标单位文件上，展示命中结果 */
  const trialRun = async () => {
    if (!set || !targetPath) return
    setOpen(true)
    setRunState('running')
    setRunResult(null)
    try {
      const { getBridge } = await import('../../services/bridge')
      const { content } = await getBridge().project.readFile(rootPath, joinProjectPath(rootPath, targetPath))
      const issues = runCustomRulesOnText(content, set)
      // 按规则分组展示
      const byRule = new Map<string, Array<{ line: number; message: string }>>()
      for (const it of issues) {
        const key = it.ruleId
        if (!byRule.has(key)) byRule.set(key, [])
        byRule.get(key)!.push({ line: it.line, message: it.message })
      }
      if (!mountedRef.current) return
      setRunResult([...byRule.entries()].map(([rule, hits]) => ({ rule: rule.replace(/^custom:/, ''), hits })))
      setRunState('done')
    } catch (err) {
      if (!mountedRef.current) return
      setRunState('error')
      setRunResult(null)
      notify(`试运行失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** 保存为项目规则：写入 rules/ai-rules.json（用户点击触发，非 AI 直接写盘）；
   * rules/ 目录可能不存在，先建目录再写（与 AI writeFile 的 mkdir 语义对齐） */
  const saveRules = async () => {
    if (!set) return
    try {
      const { getBridge } = await import('../../services/bridge')
      // rules/ 目录可能不存在：先建目录（已存在时报错，忽略继续）
      await getBridge().project.createFolder(rootPath, rootPath, 'rules').catch(() => undefined)
      const payload = JSON.stringify({ ...set, name: `AI 生成规则（${new Date().toLocaleDateString()}）` }, null, 2)
      await getBridge().project.writeFile(rootPath, joinProjectPath(rootPath, 'rules/ai-rules.json'), payload, { hasBom: false })
      invalidateProjectRulesCache(rootPath)
      // 磁盘内容变了：Git 面板/状态栏摘要自动刷新
      useWorkspaceStore.getState().bumpGitChangeTick()
      if (!mountedRef.current) return
      setSaved(true)
      notify(`已保存 ${set.rules.length} 条规则到 rules/ai-rules.json，编辑器/质检/报告即时生效`)
    } catch (err) {
      if (!mountedRef.current) return
      notify(`保存失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  if (!set) return null // 参数缺失/校验失败：交给 AI 文本说明（工具返回里已有错误）
  return (
    <div className={`lint-box${runResult && totalHits > 0 ? ' has-error' : ''}`}>
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', paddingRight: 8 }}>
        <button type="button" className="lint-toggle" style={{ flex: '1 1 140px', minWidth: 0 }}
          aria-expanded={open} onClick={() => setOpen(!open)}>
          <span className="lint-toggle-mark" aria-hidden="true">{open ? '▾' : '▸'}</span>
          <span className="lint-toggle-title">
            <AppIcon name="tools" size={11} />
            检查用例 {set.rules.length} 条
            {targetPath && <code className="tool-path">{targetPath}</code>}
          </span>
        </button>
        <span className="tool-card-actions">
          <button type="button" className="btn" style={{ padding: '1px 8px', fontSize: 12 }}
            disabled={runState === 'running' || !targetPath}
            title={targetPath ? '检查目标单位文件的磁盘版本' : 'AI 未指定目标文件，无法试运行'}
            onClick={() => void trialRun()}>
            <AppIcon name="search" size={11} /> {runState === 'running' ? '运行中…' : runState === 'done' ? '重新试运行' : '试运行'}
          </button>
          {saved ? <span className="lint-suggestion">已保存</span> : (
            <button type="button" className="btn" style={{ padding: '1px 8px', fontSize: 12 }} onClick={() => void saveRules()}>
              <AppIcon name="check" size={11} /> 保存为项目规则
            </button>
          )}
        </span>
      </div>
      {open && (
        <div className="lint-list" style={{ padding: '4px 8px' }}>
          {!targetPath && <div className="lint-evidence">AI 未指定目标文件：试运行需要目标单位文件（提示 AI 使用 generateCheckCases 时带上 targetPath）</div>}
          {runState === 'done' && runResult && (
            <>
              <div className="lint-evidence">试运行使用当时的磁盘内容，不包含未保存的编辑。</div>
              {totalHits === 0 ? (
                <div className="lint-suggestion">目标文件没有命中本次试运行的规则。</div>
              ) : runResult.map((r) => (
                <div key={r.rule} className="lint-item lint-warning">
                  <div className="lint-msg">
                    <span className="lint-rule" title="规则 id">{r.rule}</span>
                    命中 {r.hits.length} 处
                  </div>
                  {r.hits.slice(0, 10).map((h, i) => (
                    <div key={i} className="lint-msg">
                      {targetPath && h.line > 0 && <FileLineButton rootPath={rootPath} path={targetPath} line={h.line} />}
                      <span className="lint-evidence">第 {h.line} 行：{h.message}</span>
                    </div>
                  ))}
                  {r.hits.length > 10 && <div className="lint-evidence">…还有 {r.hits.length - 10} 处</div>}
                </div>
              ))}
            </>
          )}
          {runState === 'error' && <div className="lint-evidence">试运行失败，见上方提示</div>}
          {runState === 'idle' && <div className="lint-evidence">点击「试运行」把用例跑在目标单位文件上；验证通过后可保存为项目规则。</div>}
          <div className="lint-evidence">安全说明：规则是声明式的（数值/枚举/正则/必需键），不执行任何脚本。</div>
        </div>
      )}
    </div>
  )
}

type FileFinding = Omit<AiLintItem, 'severity' | 'suggestion'> & {
  severity?: AiLintItem['severity'] | 'info'
  path?: string
  targetPath?: string
  column?: number
  suggestion?: string
}

function LintBox({ tool, rootPath, diagnostics, onReferenceFinding }: { tool: ToolEvent; rootPath: string; diagnostics?: AiRustDiagnostics; onReferenceFinding?: (index: number) => void }) {
  const path = diagnostics?.path ?? tool.path
  const items = diagnostics?.diagnostics ?? tool.lint ?? []
  const errors = items.filter((item) => item.severity === 'error').length
  const scope = diagnostics?.range ? `磁盘第 ${diagnostics.range.startLine}–${diagnostics.range.endLine} 行` : '磁盘配置'
  const title = diagnostics
    ? diagnostics.count === 0 ? `${scope}未发现问题` : `${scope}诊断：${diagnostics.count} 条`
    : `质检发现 ${items.length} 个问题`
  const suffix = diagnostics?.truncated ? `（仅显示 ${items.length} 条）` : errors > 0 ? `（${errors} 个错误）` : ''
  const semanticNote = diagnostics?.semantics === 'direct' ? '数值语义仅检查直接声明，不展开模板或变量。'
    : diagnostics?.semantics === 'not-loaded' ? '文件声明不加载，已跳过数值语义检查。' : ''
  return <FileFindings rootPath={rootPath} path={path} title={title} suffix={suffix} items={items}
    onReference={diagnostics ? onReferenceFinding : undefined}
    summary={diagnostics && `${semanticNote}未检查编辑器中的未保存内容，定位行号可能与当前编辑内容不同。`} />
}

function navigateToFinding(rootPath: string, file: string, line?: number) {
  const { projects, activeProjectId, jumpToFileLine, openFile } = useWorkspaceStore.getState()
  if (!rootPath || !projects.some((project) => project.id === activeProjectId && project.rootPath === rootPath)) return
  const absolute = joinProjectPath(rootPath, file)
  if (line) jumpToFileLine(absolute, line)
  else void openFile(absolute)
}

function FileLineButton({ rootPath, path, line }: { rootPath: string; path: string; line: number }) {
  return <button type="button" className="btn" style={{ padding: '1px 8px', fontSize: 12, alignSelf: 'flex-start', flexShrink: 0 }}
    title={`打开 ${path} 并跳到第 ${line} 行`} aria-label={`定位 ${path} 第 ${line} 行`}
    onClick={() => navigateToFinding(rootPath, path, line)}>
    <AppIcon name="search" size={11} /> 定位
  </button>
}

/** 检查结果共用可展开、可跳回配置原行的清单。 */
function FileFindings({ rootPath, path, title, suffix, items, summary, targetLabel, onReference }: {
  rootPath: string
  path?: string
  title: string
  suffix?: string
  items: readonly FileFinding[]
  summary?: string
  targetLabel?: string
  onReference?: (index: number) => void
}) {
  const [open, setOpen] = useState(false)
  return (
    <div className={`lint-box${items.some((item) => item.severity === 'error') ? ' has-error' : ''}`}>
      <button type="button" className="lint-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="lint-toggle-mark" aria-hidden="true">{open ? '▾' : '▸'}</span>
        <span className="lint-toggle-title">
          {title}{suffix}
          {path && <code className="tool-path">{path}</code>}
        </span>
      </button>
      {open && summary && (
        <div className="lint-evidence" style={{ padding: '4px 10px' }}>{summary}</div>
      )}
      {open && items.length > 0 && (
        <ul className="lint-list">
          {items.map((item, i) => {
            const file = item.path ?? path
            const target = item.targetPath
            return (
              <li key={i} className={`lint-item${item.severity ? ` lint-${item.severity}` : ''}`}>
                {item.path && <code className="tool-path">{item.path}</code>}
                {(item.message || item.line > 0) && <div className="lint-msg">
                  {item.line > 0 && <span className="lint-line">第 {item.line} 行{item.column ? `，第 ${item.column} 列` : ''}</span>}
                  {item.severity === 'info' && <span className="lint-rule">信息</span>}
                  {item.ruleId && <span className="lint-rule" title="语义检查器规则">{item.ruleId}</span>}
                  {item.message}
                </div>}
                {item.evidence && <div className="lint-evidence">证据：{item.evidence}</div>}
                {item.suggestion && <div className="lint-suggestion">建议：{item.suggestion}</div>}
                {rootPath && file && item.line > 0 && <FileLineButton rootPath={rootPath} path={file} line={item.line} />}
                {rootPath && file && onReference && (
                  <button type="button" className="btn" style={{ padding: '1px 8px', fontSize: 12, alignSelf: 'flex-start', flexShrink: 0 }}
                    title="加入当前对话草稿，不会发送"
                    aria-label={`引用结果 ${i + 1}：${file}${item.line > 0 ? ` 第 ${item.line} 行` : ''}${item.column ? `，第 ${item.column} 列` : ''}`}
                    onClick={() => onReference(i)}>引用</button>
                )}
                {rootPath && target && targetLabel && (
                  <button
                    type="button"
                    className="btn"
                    style={{ padding: '1px 8px', fontSize: 12, alignSelf: 'flex-start' }}
                    title={`打开 ${target}`}
                    aria-label={`${targetLabel}：${target}`}
                    onClick={() => navigateToFinding(rootPath, target)}
                  >
                    {targetLabel}
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

/** 修改历史弹窗（任务 2）：列出该文件的历史版本（时间/大小），可恢复到任意版本 */
function HistoryModal({ rootPath, relPath, onClose }: { rootPath: string; relPath: string; onClose: () => void }) {
  const aiRestoreFileVersion = useWorkspaceStore((s) => s.aiRestoreFileVersion)
  const [entries, setEntries] = useState<AiHistoryMeta[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const { getBridge } = await import('../../services/bridge')
        const list = await getBridge().ai.historyList(rootPath, relPath)
        if (alive) setEntries(list)
      } catch (err) {
        if (alive) setError(err instanceof Error ? err.message : String(err))
      }
    })()
    return () => {
      alive = false
    }
  }, [rootPath, relPath])
  return (
    <Modal title={`修改历史：${relPath}`} onClose={onClose}>
      {error ? (
        <p style={{ color: 'var(--danger)', fontSize: 13 }}>加载失败：{error}</p>
      ) : entries === null ? (
        <p style={{ color: 'var(--text-2)', fontSize: 13 }}>加载中…</p>
      ) : entries.length === 0 ? (
        <p style={{ color: 'var(--text-2)', fontSize: 13, lineHeight: 1.7 }}>
          暂无历史版本。AI 每次写文件前会自动保存前一版本（每文件最多 20 份，超出上限的旧版本会被清理），供你随时撤销。
        </p>
      ) : (
        <ul className="history-list">
          {entries.map((e) => (
            <li key={e.id} className="history-item">
              <span className="history-time">{new Date(e.at).toLocaleString()}</span>
              <span className="history-size">{formatSize(e.size)}</span>
              <span className="grow" />
              <button
                className="btn"
                style={{ padding: '2px 10px', fontSize: 12 }}
                onClick={() => {
                  void aiRestoreFileVersion(relPath, e.id)
                  onClose()
                }}
              >
                恢复到此时
              </button>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  )
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/** M29：复制 AI 消息内容（含代码块原文；成功后短暂显示「已复制」） */
function CopyMessageButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    },
    [],
  )
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      if (timerRef.current) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => setCopied(false), 1200)
    } catch {
      /* 剪贴板不可用：静默（不影响消息展示） */
    }
  }
  return (
    <button className="btn msg-copy-btn" title="复制消息内容" aria-label="复制消息内容" onClick={() => void copy()}>
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
        <AppIcon name={copied ? 'check' : 'copy'} size={11} />
        {copied ? '已复制' : '复制'}
      </span>
    </button>
  )
}
