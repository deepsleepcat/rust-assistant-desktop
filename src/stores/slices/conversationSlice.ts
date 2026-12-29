/**
 * 对话管理切片（M26：从 createWorkspaceStore 拆出）：
 * 对话的创建/重命名/归档/删除/切换，以及「项目最后活跃对话」记录。
 */
import type { StoreApi } from 'zustand'
import type { WorkspaceStore } from '../types'
import type { AiContextReference, AiEditorReference, AiModCheckReference, Conversation } from '../../types/domain'
import { activeEditorSection, editorSectionReference, MAX_AI_CONTEXT_REFERENCES, nextConversationTitle } from '../../utils/conversation'

function sameReference(a: AiContextReference, b: AiContextReference) {
  if (a.kind !== undefined || b.kind !== undefined) return a.kind === b.kind && JSON.stringify(a) === JSON.stringify(b)
  return a.path === b.path && a.startLine === b.startLine && a.endLine === b.endLine && a.content === b.content
    && a.diagnostic?.severity === b.diagnostic?.severity && a.diagnostic?.message === b.diagnostic?.message
    && a.diagnostic?.ruleId === b.diagnostic?.ruleId && a.diagnostic?.suggestion === b.diagnostic?.suggestion
    && a.diagnostic?.evidence === b.diagnostic?.evidence
    && a.section?.name === b.section?.name && a.section?.truncated === b.section?.truncated
}

export interface ConversationSliceDeps {
  /** 持久化（由组合根注入：防抖写 settings + workspace） */
  persist: () => void
}

function openReferenceDraft(set: StoreApi<WorkspaceStore>['setState'], get: () => WorkspaceStore, reference: AiContextReference) {
  const state = get()
  const active = state.conversations.find((c) => c.id === state.activeConversationId && c.projectId === state.activeProjectId && !c.archived)
  const conversationId = active?.id ?? state.createConversation()
  if (!conversationId || !get().addAiContextDraft(conversationId, reference)) return false
  get().setAiPanelOpen(true)
  set({ aiComposerRequest: { conversationId } })
  return true
}

export function createConversationSlice(deps: ConversationSliceDeps) {
  return (set: StoreApi<WorkspaceStore>['setState'], get: () => WorkspaceStore) => ({
    createConversation() {
      const projectId = get().activeProjectId
      if (!projectId) return
      const projectConversations = get().conversations.filter((c) => c.projectId === projectId)
      const now = Date.now()
      const conversation: Conversation = {
        id: crypto.randomUUID(),
        projectId,
        title: nextConversationTitle(projectConversations),
        createdAt: now,
        updatedAt: now,
        archived: false,
        messages: [],
      }
      set({
        conversations: [...get().conversations, conversation],
        activeConversationId: conversation.id,
        lastActiveConversationByProject: { ...get().lastActiveConversationByProject, [projectId]: conversation.id },
      })
      deps.persist()
      get().notify(`已创建「${conversation.title}」`)
      return conversation.id
    },

    addAiContextDraft(conversationId: string, reference: AiContextReference) {
      const { aiContextDrafts } = get()
      const current = aiContextDrafts[conversationId] ?? []
      if (current.some((item) => sameReference(item, reference))) return true
      if (current.length >= MAX_AI_CONTEXT_REFERENCES) {
        get().notify(`最多引用 ${MAX_AI_CONTEXT_REFERENCES} 处内容，请移除一条后再添加`)
        return false
      }
      set({ aiContextDrafts: { ...aiContextDrafts, [conversationId]: [...current, reference] } })
      return true
    },

    addAiActiveSectionDraft(conversationId: string) {
      const state = get()
      const project = state.projects.find((p) => p.id === state.activeProjectId)
      if (!project || !state.conversations.some((c) => c.id === conversationId && c.projectId === project.id && !c.archived)) return false
      const tab = state.openTabs.find((item) => item.id === state.activeTabId)
      const section = activeEditorSection(project.rootPath, tab, state.editorPos)
      if (!section) {
        state.notify('请先把光标移到模组配置节内')
        return false
      }
      return state.addAiContextDraft(conversationId, editorSectionReference(section))
    },

    addAiToolFindingDraft(conversationId: string, toolEventId: string, index: number) {
      const state = get()
      const conversation = state.conversations.find((c) => c.id === conversationId && c.projectId === state.activeProjectId && !c.archived)
      const tool = conversation?.toolEvents?.find((event) => event.id === toolEventId)
      if (tool?.type !== 'tool_end' || !tool.ok || !Number.isInteger(index) || index < 0) return false
      const lint = tool.name === 'rustDiagnostics' ? tool.rustDiagnostics : undefined
      if (lint?.source === 'disk') {
        const item = lint.diagnostics[index]
        if (!item) return false
        const { severity, line, column, message, ruleId, suggestion } = item
        return state.addAiContextDraft(conversationId, {
          kind: 'modCheck', source: '配置诊断', severity, message,
          locations: [{ path: lint.path, line, column }],
          ...(ruleId && { ruleId }), ...(suggestion && { suggestion }),
        })
      }
      const files = tool.name === 'searchInProject' ? tool.projectFileSearch : undefined
      if (files?.source === 'disk') {
        const path = files.matches[index]
        return !!path && state.addAiContextDraft(conversationId, { kind: 'diskSearch', mode: 'path', query: files.query, path })
      }
      const search = tool.name === 'grepInProject' ? tool.projectTextSearch : undefined
      const hit = search?.source === 'disk' ? search.hits[index] : undefined
      if (!search || !hit) return false
      const { path, ...match } = hit
      return state.addAiContextDraft(conversationId, { kind: 'diskSearch', mode: search.mode ?? 'text', query: search.query, path, match })
    },

    removeAiContextDraft(conversationId: string, reference?: AiContextReference) {
      const { aiContextDrafts } = get()
      const current = aiContextDrafts[conversationId]
      if (!current) return
      const remaining = reference ? current.filter((item) => !sameReference(item, reference)) : []
      if (remaining.length === current.length) return
      const drafts = { ...aiContextDrafts }
      if (remaining.length) drafts[conversationId] = remaining
      else delete drafts[conversationId]
      set({ aiContextDrafts: drafts })
    },

    askAiAboutEditorDiagnostic(tabId: string, reference: AiEditorReference) {
      const state = get()
      if (!state.activeProjectId || state.activeTabId !== tabId || !reference.diagnostic) return
      openReferenceDraft(set, get, reference)
    },

    askAiAboutModCheck(projectId: string, reference: AiModCheckReference) {
      if (!projectId || get().activeProjectId !== projectId) return false
      // 重名检查可能附带大量文件，只带首批证据并明确省略数。
      const locations = reference.locations.slice(0, 12)
      const omittedLocations = reference.locations.length - locations.length
      return openReferenceDraft(set, get, {
        ...reference,
        locations,
        ...(omittedLocations ? { omittedLocations } : {}),
      })
    },

    renameConversation(id: string, title: string) {
      const trimmed = title.trim()
      if (!trimmed) return
      set({
        conversations: get().conversations.map((c) => (c.id === id ? { ...c, title: trimmed, updatedAt: Date.now() } : c)),
      })
      deps.persist()
    },

    toggleArchiveConversation(id: string) {
      const s = get()
      if (s.aiStreamingConversationId === id) {
        get().notify('AI 正在回复中，请先停止并等待结束后再归档对话')
        return false
      }
      const target = s.conversations.find((c) => c.id === id)
      if (!target) return false
      const archived = !target.archived
      set({
        conversations: s.conversations.map((c) => (c.id === id ? { ...c, archived, updatedAt: Date.now() } : c)),
      })
      if (archived && s.activeConversationId === id) {
        const projectConvs = get().conversations.filter((c) => c.projectId === target.projectId && !c.archived)
        const next = projectConvs[0]?.id ?? null
        set({
          activeConversationId: next,
          lastActiveConversationByProject: { ...get().lastActiveConversationByProject, [target.projectId]: next },
        })
      }
      deps.persist()
      return true
    },

    deleteConversation(id: string) {
      const s = get()
      if (s.aiStreamingConversationId === id) {
        get().notify('AI 正在回复中，请先停止并等待结束后再删除对话')
        return false
      }
      const target = s.conversations.find((c) => c.id === id)
      set({ conversations: s.conversations.filter((c) => c.id !== id) })
      get().removeAiContextDraft(id)
      if (target && s.activeConversationId === id) {
        // 与 toggleArchive 一致：只落到未归档的对话上（归档对话在「已归档」分组，
        // 激活它主视图会显示归档内容而列表里看不到，像串了数据）
        const projectConvs = get().conversations.filter((c) => c.projectId === target.projectId && !c.archived)
        const next = projectConvs[0]?.id ?? null
        set({
          activeConversationId: next,
          lastActiveConversationByProject: { ...get().lastActiveConversationByProject, [target.projectId]: next },
        })
      }
      deps.persist()
      return true
    },

    selectConversation(id: string) {
      const projectId = get().activeProjectId
      if (!projectId) return
      set({
        activeConversationId: id,
        lastActiveConversationByProject: { ...get().lastActiveConversationByProject, [projectId]: id },
      })
      deps.persist()
    },
  })
}
