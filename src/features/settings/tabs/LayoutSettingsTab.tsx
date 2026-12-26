import { useWorkspaceStore } from '../../../stores/workspace'
import { DEFAULT_LAYOUT, DEFAULT_SETTINGS } from '../../../utils/settings'

export function LayoutSettingsTab() {
  const settings = useWorkspaceStore((s) => s.settings)
  const updateSettings = useWorkspaceStore((s) => s.updateSettings)

  return (
    <div className="setting-section">
      <div className="setting-title">项目与文件</div>
      <div className="setting-row">
        <span className="label">
          显示隐藏文件
          <div className="desc">在文件树中显示以 . 开头的文件（如 .nomedia），默认隐藏</div>
        </span>
        <button
          className={`switch${settings.showHiddenFiles ? ' on' : ''}`}
          role="switch"
          aria-label="显示隐藏文件"
          aria-checked={settings.showHiddenFiles}
          onClick={() => {
            updateSettings({ showHiddenFiles: !settings.showHiddenFiles })
            void useWorkspaceStore.getState().refreshTree()
          }}
        >
          <span className="knob" />
        </button>
      </div>
      <details className="settings-layout-details">
        <summary>高级布局</summary>
        <div className="setting-row">
          <span className="label">
            左侧项目栏宽度
            <div className="desc">也可以在工作区拖动分隔线调整</div>
          </span>
          <input
            type="range"
            aria-label="左侧项目栏宽度"
            min={180}
            max={520}
            value={settings.leftWidth}
            onChange={(e) => updateSettings({ leftWidth: Number(e.target.value) })}
          />
          <span className="settings-layout-value">{settings.leftWidth}px</span>
        </div>
        <div className="setting-row">
          <span className="label">
            项目区整体折叠
            <div className="desc">折叠后可点击工作区的「项目」重新展开</div>
          </span>
          <button
            className={`switch${settings.layout.leftCollapsed ? ' on' : ''}`}
            role="switch"
            aria-label="项目区整体折叠"
            aria-checked={settings.layout.leftCollapsed}
            onClick={() => {
              const s = useWorkspaceStore.getState()
              updateSettings({ layout: { ...s.settings.layout, leftCollapsed: !s.settings.layout.leftCollapsed } })
            }}
          >
            <span className="knob" />
          </button>
        </div>
        <div className="setting-row">
          <span className="label">
            大纲面板高度
            <div className="desc">也可以在编辑器里拖动大纲上方的分隔线</div>
          </span>
          <input
            type="range"
            aria-label="大纲面板高度"
            min={80}
            max={560}
            value={settings.layout.outlineHeight}
            onChange={(e) => {
              const s = useWorkspaceStore.getState()
              updateSettings({ layout: { ...s.settings.layout, outlineHeight: Number(e.target.value) } })
            }}
          />
          <span className="settings-layout-value">{settings.layout.outlineHeight}px</span>
        </div>
        <div className="setting-row">
          <span className="label">展开大纲</span>
          <button
            className={`switch${!settings.layout.outlineCollapsed ? ' on' : ''}`}
            role="switch"
            aria-label="展开大纲"
            aria-checked={!settings.layout.outlineCollapsed}
            onClick={() => {
              const s = useWorkspaceStore.getState()
              updateSettings({ layout: { ...s.settings.layout, outlineCollapsed: !s.settings.layout.outlineCollapsed } })
            }}
          >
            <span className="knob" />
          </button>
        </div>
        <div className="setting-row">
          <span className="label">恢复默认布局</span>
          <button
            className="btn"
            onClick={() =>
              updateSettings({
                layout: { ...DEFAULT_LAYOUT },
                leftWidth: DEFAULT_SETTINGS.leftWidth,
                rightWidth: DEFAULT_SETTINGS.rightWidth,
              })
            }
          >
            恢复默认
          </button>
        </div>
      </details>
    </div>
  )
}
