import { useEffect, useSyncExternalStore } from 'react'
import { getEditorSaveStatus, subscribeEditorSaveStatus } from '../features/editor/EditorAutosaveRecovery'
import { useWorkspaceStore } from '../stores/workspace'

export function StatusBar() {
  const project = useWorkspaceStore((s) => s.projects.find((item) => item.id === s.activeProjectId) ?? null)
  const dirtyCount = useWorkspaceStore((s) => s.openTabs.filter((tab) => tab.dirty).length)
  const activeTab = useWorkspaceStore((s) => s.openTabs.find((tab) => tab.id === s.activeTabId) ?? null)
  const editorPos = useWorkspaceStore((s) => s.editorPos)
  const version = useWorkspaceStore((s) => s.version)
  const isEditor = useWorkspaceStore((s) => s.activeSurface === 'editor')
  const isOnline = useWorkspaceStore((s) => s.communityAuth.status === 'signed_in')
  const gitSummary = useWorkspaceStore((s) => s.gitSummary)
  const gitPanelOpen = useWorkspaceStore((s) => s.gitPanelOpen)
  const setGitPanelOpen = useWorkspaceStore((s) => s.setGitPanelOpen)
  const refreshGitSummary = useWorkspaceStore((s) => s.refreshGitSummary)
  const saveStatus = useSyncExternalStore(subscribeEditorSaveStatus, getEditorSaveStatus, getEditorSaveStatus)
  const activePath = activeTab?.path ?? project?.rootPath

  useEffect(() => {
    if (isEditor) void refreshGitSummary()
  }, [isEditor, project?.id, refreshGitSummary])

  return (
    <footer className="statusbar" aria-label="应用状态">
      {isEditor && <>
        <span className={`sb-left${project?.name && activeTab ? ' has-file' : ''}`} title={activePath}>
          {project?.name && activeTab ? <>
            <span className="sb-project-name">{project.name}</span>
            <span className="sb-context-separator" aria-hidden="true">›</span>
            <span className="sb-file-name">{activeTab.name}</span>
          </> : (
            <span className={activeTab ? 'sb-file-name' : 'sb-project-name'}>
              {activeTab?.name ?? project?.name ?? '未打开项目'}
            </span>
          )}
        </span>
        {dirtyCount > 0 && <span className="sb-dirty">未保存 {dirtyCount}</span>}
        {saveStatus !== 'idle' && <span aria-live="polite">{saveStatus === 'saving' ? '自动保存中…' : saveStatus === 'saved' ? '已自动保存' : '保存失败或需处理外部改动'}</span>}
        {gitSummary?.available && (
          <button
            type="button"
            className="sb-git"
            aria-pressed={gitPanelOpen}
            title={gitSummary.isRepo
              ? `分支 ${gitSummary.branch}，${gitSummary.changedCount} 个未提交改动`
              : '打开 Git 面板以初始化仓库'}
            onClick={() => setGitPanelOpen(!gitPanelOpen)}
          >
            <span className="sb-git-label">{gitSummary.isRepo ? gitSummary.branch : 'Git 未初始化'}</span>
            {gitSummary.isRepo && gitSummary.changedCount > 0 && <span>{gitSummary.changedCount}</span>}
          </button>
        )}
        {activeTab && (
          <div className="sb-group">
            <span>行 {editorPos.line}，列 {editorPos.col}</span>
            <span className="sb-encoding">{activeTab.hasBom ? 'UTF-8 BOM' : 'UTF-8'}</span>
          </div>
        )}
      </>}
      <div className="sb-group sb-meta">
        <span className="sb-connection" title={isOnline ? '云仓库账号已连接' : '云仓库账号未连接'}>
          <span className={`sb-dot${isOnline ? ' online' : ''}`} aria-hidden="true" />
          {isOnline ? '已连接' : '离线可用'}
        </span>
        {version && <span className="sb-version">v{version}</span>}
      </div>
    </footer>
  )
}
