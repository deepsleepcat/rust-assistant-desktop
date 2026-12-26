import { useWorkspaceStore } from '../stores/workspace'
import { AppIcon } from './AppIcon'
import { surfaceLabel } from './desktop/shellContract'
import { formatShortcut, resolveShortcuts } from '../utils/shortcuts'

export function TitleBar() {
  const activeSurface = useWorkspaceStore((s) => s.activeSurface)
  const setCommandOpen = useWorkspaceStore((s) => s.setCommandOpen)
  const aiActive = useWorkspaceStore((s) => s.activeSurface === 'editor' && s.aiPanelOpen && (
    s.rightPanelTab === 'ai' || !(s.codeTableOpen || (s.gitPanelOpen && s.projects.some((p) => p.id === s.activeProjectId)))
  ))
  const setAiPanelOpen = useWorkspaceStore((s) => s.setAiPanelOpen)
  const overrides = useWorkspaceStore((s) => s.settings.keyboardShortcuts)
  const shortcuts = resolveShortcuts(overrides)

  return (
    <header className="titlebar">
      <div className="titlebar-context">
        <span className="titlebar-app">铁锈工坊</span>
        <span className="titlebar-page">{surfaceLabel(activeSurface)}</span>
      </div>
      <button
        className="titlebar-search"
        type="button"
        onClick={() => setCommandOpen(true)}
        aria-label="打开命令面板"
      >
        <AppIcon name="search" size={16} />
        <span className="titlebar-search-label">搜索文件与命令</span>
        {shortcuts.commandPalette && <kbd>{formatShortcut(shortcuts.commandPalette)}</kbd>}
      </button>
      <div className="titlebar-actions">
        <button
          type="button"
          className="icon-btn titlebar-ai"
          aria-label="AI 对话"
          aria-pressed={aiActive}
          title={aiActive ? '关闭 AI 对话' : '打开 AI 对话'}
          onClick={() => setAiPanelOpen(!aiActive)}
        >
          <AppIcon name="message" size={18} />
        </button>
        {window.rustAssistant?.platform === 'win32' && (
          <div className="window-controls" aria-label="窗口控制">
            <button type="button" aria-label="最小化" title="最小化" onClick={() => window.rustAssistant?.windowControl?.('minimize')}>
              <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M2 6h8" /></svg>
            </button>
            <button type="button" aria-label="最大化或还原" title="最大化或还原" onClick={() => window.rustAssistant?.windowControl?.('maximize')}>
              <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true"><rect x="2" y="4" width="6" height="6" rx="1" /><path d="M4 2h5a1 1 0 0 1 1 1v5" /></svg>
            </button>
            <button className="window-close" type="button" aria-label="关闭窗口" title="关闭窗口" onClick={() => window.rustAssistant?.windowControl?.('close')}>
              <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="m2.5 2.5 7 7m0-7-7 7" /></svg>
            </button>
          </div>
        )}
      </div>
    </header>
  )
}
