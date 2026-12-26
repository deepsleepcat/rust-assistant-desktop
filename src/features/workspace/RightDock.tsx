import { Activity } from 'react'
import { AppIcon } from '../../components/AppIcon'
import type { WorkspaceStoreState } from '../../stores/types'
import { RightColumn } from '../conversation/RightColumn'
import { GitPanel } from '../git/GitPanel'
import { CodeTablePanel } from '../editor/CodeTablePanel'

type RightTab = NonNullable<WorkspaceStoreState['rightPanelTab']>

interface Props {
  /** Git 页签是否存在（有活动项目且 Git 面板开启） */
  gitOpen: boolean
  /** 代码表页签是否存在 */
  codeTableOpen: boolean
  /** store 里记录的活动页签 */
  activeTab: RightTab | null
  projectId: string | null
  onActivateTab: (tab: RightTab) => void
  onCloseGit: () => void
  onCloseCodeTable: () => void
  aiOpen: boolean
  onCloseAi: () => void
}

const TAB_META: Record<RightTab, { label: string; icon: 'code' | 'document' | 'message' }> = {
  git: { label: 'Git', icon: 'code' },
  codeTable: { label: '代码表', icon: 'document' },
  ai: { label: 'AI 对话', icon: 'message' },
}

export function RightDock({ gitOpen, codeTableOpen, aiOpen, activeTab, projectId, onActivateTab, onCloseGit, onCloseCodeTable, onCloseAi }: Props) {
  const tabs: RightTab[] = []
  if (gitOpen) tabs.push('git')
  if (codeTableOpen) tabs.push('codeTable')
  if (aiOpen) tabs.push('ai')
  if (tabs.length === 0) return null
  const current: RightTab = activeTab && tabs.includes(activeTab) ? activeTab : tabs[0]
  const close = { git: onCloseGit, codeTable: onCloseCodeTable, ai: onCloseAi }

  return (
    <section className="right-dock" aria-label="右侧面板">
      <div className="tabbar right-dock-tabs" role="tablist" aria-label="右侧面板标签">
        {tabs.map((tab) => (
          <div
            key={tab}
            className={`tab${current === tab ? ' active' : ''}`}
            role="tab"
            aria-selected={current === tab}
            tabIndex={current === tab ? 0 : -1}
            title={TAB_META[tab].label}
            onClick={() => onActivateTab(tab)}
            onKeyDown={(e) => {
              if (e.target !== e.currentTarget) return
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                onActivateTab(tab)
              }
            }}
          >
            <AppIcon name={TAB_META[tab].icon} size={13} />
            <span className="tab-name">{TAB_META[tab].label}</span>
            <button
              type="button"
              className="icon-btn tab-close"
              aria-label={`关闭${TAB_META[tab].label}`}
              title={`关闭${TAB_META[tab].label}`}
              onClick={(e) => {
                e.stopPropagation()
                close[tab]()
              }}
            >
              <AppIcon name="close" size={12} />
            </button>
          </div>
        ))}
      </div>
      <div className="right-dock-body">
        {current === 'git' && gitOpen && <GitPanel key={projectId ?? 'none'} />}
        {current === 'codeTable' && codeTableOpen && <CodeTablePanel onClose={onCloseCodeTable} />}
        {aiOpen && (
          <Activity mode={current === 'ai' ? 'visible' : 'hidden'}>
            <RightColumn />
          </Activity>
        )}
      </div>
    </section>
  )
}
