import { useRef, useState } from 'react'
import { useWorkspaceStore, useSortedConversations } from '../../stores/workspace'
import { AppIcon } from '../../components/AppIcon'
import { PromptModal } from '../../components/Modal'
import type { Conversation } from '../../types/domain'
import { ConversationHistory, ConversationHome, ConversationView } from './ConversationPanel'

export function RightColumn() {
  const projectId = useWorkspaceStore((s) => s.activeProjectId)
  return <ConversationWorkspace key={projectId} projectId={projectId} />
}

function ConversationWorkspace({ projectId }: { projectId: string | null }) {
  const activeId = useWorkspaceStore((s) => s.activeConversationId)
  const selectConversation = useWorkspaceStore((s) => s.selectConversation)
  const createConversation = useWorkspaceStore((s) => s.createConversation)
  const renameConversation = useWorkspaceStore((s) => s.renameConversation)
  const conversations = useSortedConversations(projectId)
  const active = conversations.find((conversation) => conversation.id === activeId)
  const composer = useWorkspaceStore((s) => s.aiComposerRequest)
  const [navigation, setNavigation] = useState({ showHome: false, historyOpen: false, composer })
  // 编辑器发来的新引用应直接显示输入区，即使助理原先停在首页或历史。
  const showHome = navigation.composer === composer && navigation.showHome
  const historyOpen = navigation.composer === composer && navigation.historyOpen
  const navigate = (home: boolean, history: boolean) => setNavigation({ showHome: home, historyOpen: history, composer })
  const [renaming, setRenaming] = useState<Conversation | null>(null)
  const historyButton = useRef<HTMLButtonElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const chatVisible = !historyOpen && !showHome && !!active
  const title = historyOpen ? '会话历史' : chatVisible ? active.title : '会话'

  const closeHistory = () => {
    navigate(showHome, false)
    requestAnimationFrame(() => historyButton.current?.focus())
  }

  const openConversation = (id: string) => {
    selectConversation(id)
    navigate(false, false)
    requestAnimationFrame(() => heading.current?.focus())
  }

  return (
    <div
      className="wb-right-inner"
      onKeyDown={(e) => {
        if (historyOpen && !renaming && !e.defaultPrevented && !e.nativeEvent.isComposing && e.key === 'Escape' && e.currentTarget.contains(e.target as Node)) {
          e.stopPropagation()
          closeHistory()
        }
      }}
    >
      <div className="conv-view-header">
        {(historyOpen || chatVisible) && (
          <button type="button" className="icon-btn conv-back" title={historyOpen ? '返回' : '回到会话首页'} aria-label={historyOpen ? '返回' : '回到会话首页'} onClick={() => {
            if (historyOpen) closeHistory()
            else {
              navigate(true, false)
              heading.current?.focus()
            }
          }} />
        )}
        <h2 className="title" tabIndex={-1} ref={heading} title={title}>{title}</h2>
        {chatVisible && (
          <button type="button" className="icon-btn" title="重命名对话" aria-label="重命名对话" onClick={() => setRenaming(active)}>
            <AppIcon name="rename" size={14} />
          </button>
        )}
        {!historyOpen && (
          <button type="button" className="icon-btn" ref={historyButton} title="会话历史" aria-label="会话历史" disabled={!projectId} onClick={() => navigate(showHome, true)}>
            <AppIcon name="clock" size={15} />
          </button>
        )}
        <button type="button" className="icon-btn" title="新建对话" aria-label="新建对话" disabled={!projectId} onClick={() => {
          createConversation()
          navigate(false, false)
          requestAnimationFrame(() => heading.current?.focus())
        }}>
          <AppIcon name="plus" size={16} />
        </button>
      </div>

      {historyOpen ? (
        <ConversationHistory conversations={conversations} activeId={activeId} onOpen={openConversation} onRename={setRenaming} />
      ) : !chatVisible && (
        <ConversationHome hasProject={!!projectId} conversations={conversations} onOpen={openConversation} onShowHistory={() => navigate(showHome, true)} />
      )}
      {active && (
        <div className="conv-slot" hidden={!chatVisible}>
          <ConversationView key={active.id} id={active.id} visible={chatVisible} />
        </div>
      )}
      {renaming && (
        <PromptModal
          title="重命名对话"
          initialValue={renaming.title}
          confirmText="重命名"
          onSubmit={(name) => {
            renameConversation(renaming.id, name)
            setRenaming(null)
          }}
          onClose={() => setRenaming(null)}
        />
      )}
    </div>
  )
}
