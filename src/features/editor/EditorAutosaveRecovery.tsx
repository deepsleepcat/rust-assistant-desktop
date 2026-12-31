import { useEffect } from 'react'
import { useWorkspaceStore } from '../../stores/workspace'
import type { EditorTab } from '../../types/domain'
import { getBridge } from '../../services/bridge'

const KEY = 'editorRecoveryDrafts'
const DRAFT_DELAY = 500
const SAVE_DELAY = 1500
const STORE_LIMIT = 10 * 1024 * 1024

type Draft = {
  version: 1
  projectId: string
  rootPath: string
  path: string
  content: string
  original: string
  hasBom: boolean
  size: number
  mtimeMs: number
  translationEnabled: boolean
  translationMap: Array<[string, string]>
  pendingRepair: boolean
  updatedAt: number
}
let flushCurrent: (() => Promise<void>) | null = null
let saveStatus = 'idle'
const listeners = new Set<() => void>()
function setSaveStatus(value: string) { if (value === saveStatus) return; saveStatus = value; listeners.forEach((fn) => fn()) }
export function subscribeEditorSaveStatus(fn: () => void) { listeners.add(fn); return () => listeners.delete(fn) }
export function getEditorSaveStatus() { return saveStatus }
export async function flushEditorRecovery() { await flushCurrent?.() }

function validDrafts(value: unknown): Draft[] {
  if (!Array.isArray(value)) return []
  return value.filter((v): v is Draft => {
    if (!v || typeof v !== 'object') return false
    const d = v as Partial<Draft>
    return d.version === 1 && typeof d.projectId === 'string' && typeof d.rootPath === 'string' && typeof d.path === 'string' && typeof d.content === 'string' && typeof d.original === 'string' && typeof d.hasBom === 'boolean' && typeof d.size === 'number' && typeof d.mtimeMs === 'number' && typeof d.translationEnabled === 'boolean' && Array.isArray(d.translationMap) && typeof d.updatedAt === 'number'
  })
}
function insideRoot(root: string, path: string) {
  const norm = (s: string) => s.replace(/\\/g, '/').replace(/\/$/, '').toLowerCase()
  const r = norm(root), p = norm(path)
  return p.startsWith(r + '/') && !p.includes('/../') && !p.endsWith('/..')
}
function draftFor(tab: EditorTab, projectId: string, rootPath: string): Draft {
  return { version: 1, projectId, rootPath, path: tab.path, content: tab.content, original: tab.original, hasBom: tab.hasBom, size: tab.size, mtimeMs: tab.mtimeMs, translationEnabled: tab.translationEnabled, translationMap: [...(tab.translationMap ?? new Map())], pendingRepair: Boolean(tab.pendingRepair), updatedAt: Date.now() }
}

export function EditorAutosaveRecovery() {
  useEffect(() => {
    let alive = true
    let projectId: string | null = null
    let drafts: Draft[] = []
    let queue = Promise.resolve()
    const draftTimers = new Map<string, ReturnType<typeof setTimeout>>()
    const saveTimers = new Map<string, ReturnType<typeof setTimeout>>()
    const saving = new Map<string, Promise<boolean>>()
    const reported = new Set<string>()

    const persist = (next: Draft[]) => {
      const ordered = [...next].sort((a, b) => b.updatedAt - a.updatedAt)
      const kept: Draft[] = []
      for (const d of ordered) {
        const attempt = [...kept, d]
        if (JSON.stringify(attempt).length * 2 <= STORE_LIMIT) kept.push(d)
      }
      if (kept.length < ordered.length && !reported.has('limit')) {
        reported.add('limit')
        useWorkspaceStore.getState().notify('恢复草稿空间已满，较旧草稿可能无法保留')
      }
      drafts = kept
      queue = queue.then(() => getBridge().store.set(KEY, kept)).catch((err) => {
        console.error('[editor-recovery] 草稿写入失败', err)
        useWorkspaceStore.getState().notify('恢复草稿写入失败，最近编辑可能无法恢复')
      })
      return queue
    }
    const put = (tab: EditorTab, pid: string, root: string) => {
      const d = draftFor(tab, pid, root)
      const next = drafts.filter((old) => old.projectId !== pid || old.path.toLowerCase() !== tab.path.toLowerCase())
      void persist([...next, d])
    }
    const remove = (pid: string, path: string) => { void persist(drafts.filter((d) => d.projectId !== pid || d.path.toLowerCase() !== path.toLowerCase())) }
    const schedule = (tab: EditorTab, pid: string, root: string) => {
      if (draftTimers.has(tab.id)) clearTimeout(draftTimers.get(tab.id))
      if (saveTimers.has(tab.id)) clearTimeout(saveTimers.get(tab.id))
      draftTimers.set(tab.id, setTimeout(() => { draftTimers.delete(tab.id); put(tab, pid, root) }, DRAFT_DELAY))
      if (!useWorkspaceStore.getState().settings.editorAutoSave) return
      saveTimers.set(tab.id, setTimeout(() => {
        saveTimers.delete(tab.id)
        const task = useWorkspaceStore.getState().saveTab(tab.id)
        saving.set(tab.id, task)
        setSaveStatus('saving')
        void task.then((ok) => {
          if (!alive) return
          const current = useWorkspaceStore.getState().openTabs.find((t) => t.id === tab.id)
          if (ok && current && !current.dirty && !current.pendingRepair) remove(pid, tab.path)
          else if (!ok && current?.externalChanged && !reported.has(`external:${tab.id}`)) {
            reported.add(`external:${tab.id}`)
            put(current, pid, root)
          }
          if (!useWorkspaceStore.getState().settings.editorAutoSave) return
          if (current?.dirty && !current.externalChanged && useWorkspaceStore.getState().activeProjectId === pid) schedule(current, pid, root)
          else setSaveStatus(ok ? 'saved' : 'attention')
        }).finally(() => saving.delete(tab.id))
      }, SAVE_DELAY))
    }
    const captureDirty = (state = useWorkspaceStore.getState()) => {
      const project = state.projects.find((p) => p.id === state.activeProjectId)
      if (!project) return
      for (const tab of state.openTabs) if (tab.dirty || tab.pendingRepair) put(tab, project.id, project.rootPath)
    }

    flushCurrent = async () => {
      for (const timer of draftTimers.values()) clearTimeout(timer)
      draftTimers.clear()
      for (const timer of saveTimers.values()) clearTimeout(timer)
      saveTimers.clear()
      const state = useWorkspaceStore.getState()
      const project = state.projects.find((p) => p.id === state.activeProjectId)
      const pending = project && state.settings.editorAutoSave
        ? state.openTabs.filter((tab) => tab.dirty || tab.pendingRepair).map((tab) => {
            const existing = saving.get(tab.id)
            if (existing) return existing
            const task = state.saveTab(tab.id)
            saving.set(tab.id, task)
            return task.finally(() => saving.delete(tab.id))
          })
        : []
      await Promise.race([Promise.all([...saving.values(), ...pending]), new Promise<void>((resolve) => setTimeout(resolve, 4000))])
      captureDirty()
      await Promise.race([queue, new Promise<void>((resolve) => setTimeout(resolve, 2000))])
    }

    void getBridge().store.get(KEY).then((raw) => {
      if (!alive) return
      drafts = validDrafts(raw)
      projectId = useWorkspaceStore.getState().activeProjectId
      if (projectId) void restoreDrafts(projectId)
    }).catch((err) => { console.error('[editor-recovery] 草稿读取失败', err) })

    const unsubscribe = useWorkspaceStore.subscribe((state, prev) => {
      const project = state.projects.find((p) => p.id === state.activeProjectId)
      if (state.settings.editorAutoSave !== prev.settings.editorAutoSave) {
        for (const timer of saveTimers.values()) clearTimeout(timer)
        saveTimers.clear()
        if (!state.settings.editorAutoSave) setSaveStatus('idle')
        else if (project) {
          for (const tab of state.openTabs) if ((tab.dirty || tab.pendingRepair) && !tab.externalChanged) schedule(tab, project.id, project.rootPath)
        }
      }
      if (state.activeProjectId !== projectId) {
        captureDirty(prev)
        projectId = state.activeProjectId
        void restoreForActive()
        return
      }
      if (!project) return
      for (const tab of state.openTabs) {
        const old = prev.openTabs.find((t) => t.id === tab.id)
        if (tab.dirty && !tab.externalChanged && (!old || old.content !== tab.content || old.dirty !== tab.dirty || old.translationEnabled !== tab.translationEnabled)) schedule(tab, project.id, project.rootPath)
        if (old?.dirty && !tab.dirty) remove(project.id, tab.path)
      }
      for (const old of prev.openTabs) if (!state.openTabs.some((t) => t.id === old.id) && old.dirty) put(old, prev.activeProjectId ?? project.id, project.rootPath)
    })
    async function restoreForActive() {
      const pid = useWorkspaceStore.getState().activeProjectId
      if (!pid) return
      await restoreDrafts(pid)
    }
    async function restoreDrafts(pid: string) {
      const project = useWorkspaceStore.getState().projects.find((p) => p.id === pid)
      if (!project) return
      for (const d of drafts.filter((x) => x.projectId === pid)) {
        if (!insideRoot(project.rootPath, d.path) || d.rootPath.toLowerCase() !== project.rootPath.toLowerCase()) continue
        let disk
        try { disk = await getBridge().project.readFile(project.rootPath, d.path) } catch { continue }
        if (disk.content === d.content) { remove(pid, d.path); continue }
        if (!window.confirm(`发现「${d.path.split(/[\\/]/).pop()}」的未保存草稿。\n确定恢复到编辑器（仍需手动保存）；取消丢弃草稿？`)) { remove(pid, d.path); continue }
        await useWorkspaceStore.getState().openFile(d.path)
        const tab = useWorkspaceStore.getState().openTabs.find((t) => t.path.toLowerCase() === d.path.toLowerCase())
        if (!tab) continue
        const changed = disk.mtimeMs !== d.mtimeMs || disk.size !== d.size || disk.content !== d.original
        useWorkspaceStore.setState({ openTabs: useWorkspaceStore.getState().openTabs.map((t) => t.id === tab.id ? { ...t, content: d.content, original: d.original, hasBom: d.hasBom, size: d.size, mtimeMs: d.mtimeMs, translationEnabled: d.translationEnabled, translationMap: new Map(d.translationMap), pendingRepair: d.pendingRepair, dirty: true, externalChanged: changed } : t) })
        if (changed) useWorkspaceStore.getState().notify('文件磁盘内容已变化，已恢复草稿；请先核对后再保存')
        else schedule({ ...tab, ...d, translationMap: new Map(d.translationMap), dirty: true }, pid, project.rootPath)
      }
    }
    return () => { alive = false; unsubscribe(); flushCurrent = null; [...draftTimers.values()].forEach(clearTimeout); [...saveTimers.values()].forEach(clearTimeout) }
  }, [])
  return null
}
