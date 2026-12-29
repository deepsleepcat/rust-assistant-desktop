/**
 * 中间「编辑器」区域：
 * - 顶部多标签栏（脏标记、关闭、未保存确认）
 * - 无标签时显示欢迎页（最近项目 + 快捷操作）
 * - 有标签时显示简易代码编辑区（行号 + 文本编辑 + 保存）
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useWorkspaceStore } from '../../stores/workspace'
import { getEnToZhDict, getKeyZhToEnDict, getLogicIdentifierEnToZhDict, getLogicIdentifierZhToEnDict, getLogicValueKeys, getPreserveValueKeys, getSectionZhToEnDict, getZhToEnDict, isPreserveValueKey, normalizeValueForEngine } from '../../services/codeData'
import { makeDict, zhToEn } from '../../services/translation'
import { TurretEditorView } from '../modTools/TurretEditorView'
import { formatRelativeTime } from '../../utils/conversation'
import { truncateMiddle } from '../../utils/paths'
import { FileTypeIcon, IconChevronRight, IconClose } from '../../components/icons'
import { AppIcon } from '../../components/AppIcon'
import { LogoR } from '../../components/LogoR'
import { ConfirmBox, PromptModal } from '../../components/Modal'
import { EditorMirror } from './EditorMirror'
import { PointerVisibilityHint } from './PointerVisibilityHint'
import { isUnitFile, UnitFormPanel } from './unitForm/UnitFormPanel'
import { UnitPreviewModal } from './unitPreview/UnitPreviewModal'
import { isMapFile, MapViewer, type MapCamera } from '../map/MapViewer'
import { ImageViewer } from './ImageViewer'
import { AudioViewer } from './AudioViewer'
import { isPreviewableAudio, isPreviewableImage } from '../../utils/paths'
import { normPath } from '../../stores/slices/projectSlice'
import { formatIni } from './iniFormatter'
import { scanSections, sectionAtLine } from './outline'
import { OverflowToolbar, type ToolbarAction } from '../../components/OverflowToolbar'
import { FloatingWindow } from '../../components/FloatingWindow'
import { SplitHandle } from '../../components/SplitHandle'
import { formatShortcut, resolveShortcuts } from '../../utils/shortcuts'

interface MapSession {
  editMode: boolean
  camera?: MapCamera
}

function keepMapSession(previous: Record<string, MapSession>, id: string, session: MapSession): Record<string, MapSession> {
  const next = { ...previous, [id]: session }
  const ids = Object.keys(next)
  // UUID 键按插入顺序枚举；最多保留 32 个最近用过的地图会话。
  if (ids.length > 32) delete next[ids[0]]
  return next
}

export function EditorArea() {
  const tabs = useWorkspaceStore((s) => s.openTabs)
  const activeTabId = useWorkspaceStore((s) => s.activeTabId)
  const setActiveTabId = useWorkspaceStore((s) => s.setActiveTabId)
  // 炮塔编辑器弹窗（M12：可视化调整 [turret_N] 坐标），状态在 store（编辑器按钮跨组件调用）
  const turretEditorOpen = useWorkspaceStore((s) => s.turretEditorOpen)
  // M22：单位合成预览弹窗（本地状态——只服务于当前标签）
  const [previewOpen, setPreviewOpen] = useState(false)
  // M36：地图代码/预览模式与镜头是每标签会话状态，不写入 workspace 持久化协议。
  // 记录只在本次 Electron 会话存在，并在写入时限制 32 个，防反复开关地图标签累积。
  const [mapSessions, setMapSessions] = useState<Record<string, MapSession>>({})

  const activeId = activeTabId ?? tabs[0]?.id
  const activeSession = activeId ? mapSessions[activeId] : undefined

  // 标签栏横向溢出：滚动条被刻意隐藏（见 .tabbar），溢出不可见，
  // 前面的标签会被「卷」出屏幕外——两端显示翻页箭头提示还有隐藏标签
  const tabbarRef = useRef<HTMLDivElement>(null)
  const [tabOverflow, setTabOverflow] = useState({ left: false, right: false })

  const updateTabOverflow = useCallback(() => {
    const el = tabbarRef.current
    if (!el) return
    setTabOverflow({
      left: el.scrollLeft > 1,
      right: el.scrollLeft + el.clientWidth < el.scrollWidth - 1,
    })
  }, [])

  useEffect(() => {
    const el = tabbarRef.current
    if (!el) return
    updateTabOverflow()
    // 容器尺寸变化（拖窗口/拖分栏）重新检测；标签增减本身不改变容器盒尺寸，靠 tabs.length 触发
    const ro = new ResizeObserver(updateTabOverflow)
    ro.observe(el)
    return () => ro.disconnect()
  }, [updateTabOverflow, tabs.length])

  const scrollTabbar = (dir: 1 | -1) => {
    const el = tabbarRef.current
    if (!el) return
    el.scrollBy({ left: dir * Math.round(el.clientWidth * 0.6), behavior: 'smooth' })
  }

  return (
    <section className="editor-panel panel" style={{ flex: 1, minWidth: 0 }}>
      {tabs.length > 0 && (
        <div className="tabbar-row">
          <div
            ref={tabbarRef}
            className={`tabbar${tabs.length > 12 ? ' tabbar-many' : ''}`}
            role="tablist"
            aria-label="打开的文件"
            onScroll={updateTabOverflow}
            onKeyDown={(e) => {
              // 方向键在标签间移动（ARIA tabs 模式）：←/→ 切换相邻标签
              const dir = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0
              if (dir === 0) return
              const idx = tabs.findIndex((t) => t.id === activeTabId)
              if (idx < 0) return
              e.preventDefault()
              const next = tabs[Math.min(Math.max(idx + dir, 0), tabs.length - 1)]
              if (next) setActiveTabId(next.id)
            }}
          >
            {tabs.map((tab) => (
              <EditorTabChip key={tab.id} tabId={tab.id} active={tab.id === activeTabId} onActivate={() => setActiveTabId(tab.id)} />
            ))}
          </div>
          {/* 箭头放在 tablist 外层（tablist 的子元素只应是 tab），绝对定位盖在两端 */}
          {tabOverflow.left && (
            <button className="tabbar-nav left" aria-label="向前翻动标签页" onClick={() => scrollTabbar(-1)}>
              <IconChevronRight size={14} style={{ transform: 'scaleX(-1)' }} />
            </button>
          )}
          {tabOverflow.right && (
            <button className="tabbar-nav right" aria-label="向后翻动标签页" onClick={() => scrollTabbar(1)}>
              <IconChevronRight size={14} />
            </button>
          )}
        </div>
      )}
      {tabs.length === 0 ? (
        <WelcomeView />
      ) : (
        // key=tabId：每个标签独立挂载编辑器实例，撤销/重做历史互不串扰
        // （共享单实例时，跨标签 Ctrl+Z 会撤销「标签切换替换」而把 A 的内容写进 B，损坏数据）
        // key=tabId：每个标签独立挂载编辑器实例，撤销/重做历史互不串扰
        // （共享单实例时，跨标签 Ctrl+Z 会撤销「标签切换替换」而把 A 的内容写进 B，损坏数据）
        <EditorPane
          key={activeId!}
          tabId={activeId!}
          onOpenPreview={() => setPreviewOpen(true)}
          mapEditMode={activeSession?.editMode ?? false}
          mapCamera={activeSession?.camera}
          onMapEditModeChange={(editMode) => {
            if (!activeId) return
            setMapSessions((previous) => keepMapSession(previous, activeId, { ...previous[activeId], editMode }))
          }}
          onMapCameraChange={(camera) => {
            if (!activeId) return
            setMapSessions((previous) => {
              const old = previous[activeId]?.camera
              if (old?.x === camera.x && old.y === camera.y && old.zoom === camera.zoom) return previous
              return keepMapSession(previous, activeId, { ...previous[activeId], editMode: previous[activeId]?.editMode ?? false, camera })
            })
          }}
        />
      )}
      {/* 炮塔编辑器：悬浮窗（不再独占内容区，可与代码并排看）；按标签 key 挂载，
          切标签/关文件自动卸载并关闭 DLC 渲染会话 */}
      {turretEditorOpen && activeId && (
        <FloatingWindow
          title="炮塔编辑器"
          width={600}
          height={470}
          minWidth={480}
          minHeight={380}
          onClose={() => useWorkspaceStore.getState().setTurretEditorOpen(false)}
        >
          <TurretEditorView key={activeId} tabId={activeId} onClose={() => useWorkspaceStore.getState().setTurretEditorOpen(false)} />
        </FloatingWindow>
      )}
      {previewOpen && <PreviewModalForActiveTab onClose={() => setPreviewOpen(false)} />}
    </section>
  )
}

/** M22：为当前活动标签渲染单位合成预览弹窗。
 * 订阅当前标签/项目/游戏路径（切换设置或内容变化实时生效）；
 * 标签或项目消失时自动关闭，避免停留在失效快照。 */
function PreviewModalForActiveTab({ onClose }: { onClose: () => void }) {
  const tabs = useWorkspaceStore((s) => s.openTabs)
  const activeTabId = useWorkspaceStore((s) => s.activeTabId)
  const projects = useWorkspaceStore((s) => s.projects)
  const activeProjectId = useWorkspaceStore((s) => s.activeProjectId)
  const gamePath = useWorkspaceStore((s) => s.settings.gamePath)
  const tab = tabs.find((t) => t.id === activeTabId) ?? tabs[0]
  const project = projects.find((p) => p.id === activeProjectId)

  useEffect(() => {
    if (!tab || !project) onClose()
  }, [tab, project, onClose])

  if (!tab || !project) return null
  return (
    <UnitPreviewModal
      floating
      file={tab.path}
      content={tab.content}
      rootPath={project.rootPath}
      gamePath={gamePath || undefined}
      // 中文显示层：传键名回译函数（节名由 recipe 的节名词典优先处理），英文模式不传
      zhToEn={tab.translationEnabled ? (k: string) => getZhToEnDict().get(k) : undefined}
      onClose={onClose}
    />
  )
}

function EditorTabChip({ tabId, active, onActivate }: { tabId: string; active: boolean; onActivate: () => void }) {
  const tab = useWorkspaceStore((s) => s.openTabs.find((t) => t.id === tabId))
  const closeTab = useWorkspaceStore((s) => s.closeTab)
  const saveTab = useWorkspaceStore((s) => s.saveTab)
  const [pendingClose, setPendingClose] = useState(false)
  const chipRef = useRef<HTMLDivElement>(null)

  // M34：活动标签变化时自动滚入可视区（标签多到横向溢出时，键盘切换/
  // 打开文件/切换项目后活动标签不再藏在意料外的位置）
  useEffect(() => {
    if (active && chipRef.current) {
      chipRef.current.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
  }, [active])

  if (!tab) return null

  const handleClose = (e: React.MouseEvent) => {
    e.stopPropagation()
    if (tab.dirty || tab.pendingRepair) {
      setPendingClose(true)
      return
    }
    closeTab(tab.id)
  }

  return (
    <>
      {/* div+role=tab（不是 button 嵌 button）：关闭按钮是独立 button，
          键盘可聚焦、读屏可识别——此前 button 内嵌 span role=button 属非法嵌套 */}
      <div
        ref={chipRef}
        className={`tab${active ? ' active' : ''}`}
        role="tab"
        aria-selected={active}
        aria-controls={active ? 'editor-pane' : undefined}
        tabIndex={active ? 0 : -1}
        onClick={onActivate}
        onKeyDown={(e) => {
          // 只在标签本身聚焦时处理 Enter/Space：关闭按钮（子元素）的按键
          // 冒泡到这里不能吞掉（否则键盘无法关闭标签）
          if (e.target !== e.currentTarget) return
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onActivate()
          }
        }}
        title={tab.path}
      >
        <FileTypeIcon name={tab.name} size={13} />
        <span className="tab-name">{tab.name}</span>
        {tab.dirty ? (
          <span className="dirty-dot" role="img" aria-label="有未保存的修改" title="有未保存的修改" />
        ) : tab.pendingRepair && (
          <span className="dirty-dot pending-repair" role="img" aria-label="有待保存的中文键修复" title="已修复中文键，保存后才会写入文件" />
        )}
        <button className="icon-btn tab-close" onClick={handleClose} aria-label="关闭标签页">
          <IconClose size={12} />
        </button>
      </div>
      {pendingClose && (
        <ConfirmBox
          title={tab.pendingRepair && !tab.dirty ? '有待写回的翻译修复' : '有未保存的修改'}
          message={`「${tab.name}」${tab.pendingRepair && !tab.dirty ? '包含尚未写回磁盘的中文键修复。' : '的修改尚未保存。'}`}
          danger
          confirmText="直接关闭"
          cancelText="取消"
          onCancel={() => setPendingClose(false)}
          onConfirm={() => {
            setPendingClose(false)
            closeTab(tab.id)
          }}
          extra={
            <button
              className="btn primary"
              onClick={() => {
                setPendingClose(false)
                // 保存成功才关闭：保存被外部修改拦截或失败时保留标签，防止丢未保存修改
                void saveTab(tab.id).then((ok) => {
                  if (ok) closeTab(tab.id)
                })
              }}
            >
              保存并关闭
            </button>
          }
        />
      )}
    </>
  )
}

/** 欢迎屏按时段返回一句问候（进入欢迎页时取一次，不做定时刷新） */
function welcomeGreeting(now = new Date()): string {
  const h = now.getHours()
  if (h >= 5 && h < 8) return '早上好呀，今天也元气满满'
  if (h >= 8 && h < 11) return '早上好，开工顺利吗'
  if (h >= 11 && h < 14) return '中午好呀，要不要先休息一下'
  if (h >= 14 && h < 18) return '下午好，来推进一点小目标'
  if (h >= 18 && h < 23) return '晚上好，今天进展如何'
  return '夜深了，记得早点休息'
}

function WelcomeView() {
  const projects = useWorkspaceStore((s) => s.projects)
  const selectProject = useWorkspaceStore((s) => s.selectProject)
  const importModProject = useWorkspaceStore((s) => s.importModProject)
  const setSettingsOpen = useWorkspaceStore((s) => s.setSettingsOpen)

  return (
    <div className="welcome">
      <div className="stagger" style={{ display: 'contents' }}>
        <div className="welcome-logo"><LogoR size="welcome" /></div>
        <h1>
          <span>{welcomeGreeting()}</span>
        </h1>
        <div className="welcome-actions">
          <button className="btn primary" onClick={() => useWorkspaceStore.getState().setModDialog('newMod')}>
            新建模组
          </button>
          <button className="btn" onClick={() => void importModProject()}>
            导入模组
          </button>
          <button className="btn" onClick={() => setSettingsOpen(true)}>
            外观设置
          </button>
        </div>
        {projects.length > 0 && (
          <div className="welcome-recent">
            <div className="label">最近模组</div>
            {projects.slice(0, 4).map((p) => (
              <div key={p.id} className="recent-card" onClick={() => void selectProject(p.id)}>
                <FileTypeIcon name={p.name} size={16} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="rc-name">{p.name}</div>
                  <div className="rc-path">{truncateMiddle(p.rootPath, 48)}</div>
                </div>
                <span style={{ fontSize: 12, color: 'var(--text-3)' }}>{formatRelativeTime(p.lastOpenedAt)}</span>
              </div>
            ))}
          </div>
        )}
        <div className="welcome-footer">打开一个模组项目，开始编辑</div>
      </div>
    </div>
  )
}

function EditorPane({
  tabId,
  onOpenPreview,
  mapEditMode,
  mapCamera,
  onMapEditModeChange,
  onMapCameraChange,
}: {
  tabId: string
  onOpenPreview?: () => void
  mapEditMode: boolean
  mapCamera?: MapCamera
  onMapEditModeChange: (editMode: boolean) => void
  onMapCameraChange: (camera: MapCamera) => void
}) {
  const tab = useWorkspaceStore((s) => s.openTabs.find((t) => t.id === tabId))
  const updateTabContent = useWorkspaceStore((s) => s.updateTabContent)
  const undoTab = useWorkspaceStore((s) => s.undoTab)
  const redoTab = useWorkspaceStore((s) => s.redoTab)
  const canUndoTab = useWorkspaceStore((s) => s.canUndoTab)
  const canRedoTab = useWorkspaceStore((s) => s.canRedoTab)
  const saveTab = useWorkspaceStore((s) => s.saveTab)
  const project = useWorkspaceStore((s) => s.projects.find((p) => p.id === s.activeProjectId) ?? null)
  const semanticCheckers = useWorkspaceStore((s) => s.settings.semanticCheckers)
  const targetVersionName = useWorkspaceStore((s) => s.settings.targetGameVersion)
  const setEditorPos = useWorkspaceStore((s) => s.setEditorPos)
  // 代码表停靠右栏（与 Git 面板同位）：按钮做成开关，打开时高亮
  const codeTableOpen = useWorkspaceStore((s) => s.codeTableOpen)
  const rightPanelTab = useWorkspaceStore((s) => s.rightPanelTab)
  // M29：大纲开合的唯一状态来源是 settings.layout.outlineCollapsed（大纲按钮 = 切换它），
  // 高度来源是 settings.layout.outlineHeight；拖动期间用本地 state 暂存 live 值
  const outlineHeight = useWorkspaceStore((s) => s.settings.layout.outlineHeight)
  const outlineCollapsed = useWorkspaceStore((s) => s.settings.layout.outlineCollapsed)
  const [liveOutlineH, setLiveOutlineH] = useState<number | null>(null)
  // M14：表单模式（仅单位文件；表单与代码实时双向同步）
  const [formMode, setFormMode] = useState(false)
  // M36：地图模式由 EditorArea 按标签保存，切换标签后不重置。
  // 保存为模板：弹窗输入模板名（null 表示关闭）
  const [templateName, setTemplateName] = useState<string | null>(null)
  // 文件被外部修改后「重新加载」的确认（有未保存修改时才需要）
  const [reloadConfirm, setReloadConfirm] = useState(false)
  // 文件被外部修改后「覆盖保存」的确认（覆盖会丢掉磁盘上的外部修改）
  const [forceSaveConfirm, setForceSaveConfirm] = useState(false)
  // 大纲跳转请求：{ line, seq }，seq 递增触发 EditorMirror 定位
  const [jumpRequest, setJumpRequest] = useState<{ line: number; seq: number } | null>(null)
  // M9：质检清单「定位」按钮的外部跳转请求（store.editorJump）。
  // 外部跳转优先于大纲跳转；EditorMirror 处理完（含失败）回传来源，只有 external
  // 来源才消费请求（置 null）并清掉本地大纲跳转——防止：① 切标签重挂载后陈旧跳转
  // 重复触发；② 外部跳转执行后回弹到大纲位置；③ 大纲跳转误消费未执行的待跳文件
  const editorJump = useWorkspaceStore((s) => s.editorJump)
  const consumeEditorJump = useWorkspaceStore((s) => s.consumeEditorJump)
  const jumpTo = useMemo<{ line: number; seq: number; external?: boolean } | null>(() => {
    // 路径归一化比较：外部跳转（质检清单/关系图）传的是 joinProjectPath 混合分隔符路径，
    // 标签路径是树打开的全反斜杠绝对路径——严格 === 会永不命中（点击「定位」无反应）
    if (editorJump && tab && normPath(editorJump.path) === normPath(tab.path)) {
      return { line: editorJump.line, seq: editorJump.seq, external: true }
    }
    return jumpRequest
  }, [editorJump, tab, jumpRequest])
  const handleJumpDone = (executed: { line: number; seq: number; external?: boolean }) => {
    if (!executed.external) return
    consumeEditorJump()
    setFormMode(false)
    // 外部跳转已消费：清掉本地大纲跳转（否则 memo 回落后旧大纲请求会再跳一次）
    setJumpRequest(null)
  }
  const fontFamily = useWorkspaceStore((s) => s.settings.fontFamily)
  const fontSize = useWorkspaceStore((s) => s.settings.fontSize)
  const editorColors = useWorkspaceStore((s) => s.settings.editorColors)
  const keyboardShortcuts = useWorkspaceStore((s) => s.settings.keyboardShortcuts)

  // 大纲/格式化结果按内容缓存：光标移动等重渲染不再全量重算（大文件每键 O(全文) 会卡）
  const tabContent = tab?.content ?? ''
  const sections = useMemo(() => scanSections(tabContent), [tabContent])
  const showMapViewer = tab && project && isMapFile(tab.path) && !mapEditMode
  const showUnitForm = formMode && !jumpTo?.external && project && isUnitFile(tabContent)
  const currentSectionLine = useWorkspaceStore((s) =>
    outlineCollapsed || showMapViewer || showUnitForm ? undefined : sectionAtLine(sections, s.editorPos.line)?.line,
  )
  const formatted = useMemo(() => formatIni(tabContent), [tabContent])
  // M36：TMX 解析必须使用当前编辑中的英文 XML。中文显示层仅供编辑器展示，
  // 这里用 tracker 精确回译，既保留未保存修改也不会把用户原有中文数据误改为英文。
  const mapContent = useMemo(() => {
    if (!tab || !tab.translationEnabled) return tabContent
    return zhToEn(tabContent, makeDict(
      getEnToZhDict(),
      getZhToEnDict(),
      getKeyZhToEnDict(),
      getSectionZhToEnDict(),
      getLogicIdentifierZhToEnDict(),
      getLogicIdentifierEnToZhDict(),
      getPreserveValueKeys(),
      getLogicValueKeys(),
      isPreserveValueKey,
      normalizeValueForEngine,
    ), tab.translationMap)
  }, [tab, tabContent])

  // M29：第二行操作行动作。useMemo 保持数组引用稳定——OverflowToolbar 的 useLayoutEffect
  // 依赖 actions 身份重测宽度，每次渲染新建数组会陷入 setState 无限循环。
  // group：相邻不同分组的动作之间用留白隔开（撤销历史 / 编辑 / 视图 / 单位工具 / 保存）。
  const actions = useMemo<ToolbarAction[]>(() => {
    if (!tab) return []
    const shortcuts = resolveShortcuts(keyboardShortcuts)
    const redoKeys = [shortcuts.redo, shortcuts.redoAlternative].filter(Boolean).map(formatShortcut).join(' 或 ')
    const list: ToolbarAction[] = [
      {
        key: 'undo',
        group: 'history',
        label: '撤销',
        icon: <AppIcon name="undo" size={12} />,
        title: shortcuts.undo ? `撤销（${formatShortcut(shortcuts.undo)}）` : '撤销',
        disabled: !canUndoTab(tab.id),
        onClick: () => undoTab(tab.id),
      },
      {
        key: 'redo',
        group: 'history',
        label: '重做',
        icon: <AppIcon name="redo" size={12} />,
        title: redoKeys ? `重做（${redoKeys}）` : '重做',
        disabled: !canRedoTab(tab.id),
        onClick: () => redoTab(tab.id),
      },
      {
        key: 'format',
        group: 'edit',
        label: '格式化',
        icon: <AppIcon name="text" size={12} />,
        title: '格式化当前文件',
        onClick: () => useWorkspaceStore.getState().updateTabContent(tab.id, formatted, { history: true }),
      },
      {
        key: 'outline',
        group: 'view',
        label: `大纲 (${sections.length})`,
        icon: <AppIcon name="expand" size={12} />,
        active: !outlineCollapsed,
        onClick: () => {
          const s = useWorkspaceStore.getState()
          s.updateSettings({ layout: { ...s.settings.layout, outlineCollapsed: !s.settings.layout.outlineCollapsed } })
        },
      },
      {
        key: 'code-table',
        group: 'view',
        label: '代码表',
        icon: <AppIcon name="document" size={12} />,
        title: !codeTableOpen ? '在右侧打开代码表：字段说明 / 值类型 / 所属节' : rightPanelTab === 'codeTable' ? '关闭右侧代码表页签' : '切换到右侧代码表页签',
        active: codeTableOpen,
        onClick: () => {
          const state = useWorkspaceStore.getState()
          if (!state.codeTableOpen) state.setCodeTableOpen(true)
          else if (state.rightPanelTab === 'codeTable') state.setCodeTableOpen(false)
          else state.setRightPanelTab('codeTable')
        },
      },
    ]
    // M22：单位合成预览（帧切片/炮塔叠加/阴影，纯本地 Canvas 渲染）
    if (/\.(ini|template)$/i.test(tab.path) && /^\s*\[(core|核心)\]\s*$/m.test(tab.content)) {
      list.push({
        key: 'save-template',
        group: 'unit',
        label: '存为模板',
        icon: <AppIcon name="box" size={12} />,
        title: '把当前单位文件保存为模板，可在「新建单位」中复用',
        onClick: () => setTemplateName(tab.name.replace(/\.(ini|template)$/i, '')),
      })
    }
    if (/\.ini$/i.test(tab.path) && (/^\s*\[turret_.+\]\s*(?:#.*)?$/im.test(tab.content) || /^\s*\[炮塔_.+\]\s*(?:#.*)?$/im.test(tab.content))) {
      list.push({
        key: 'turret',
        group: 'unit',
        label: '炮塔',
        icon: <AppIcon name="tower" size={12} />,
        title: '可视化编辑 [turret_*] 炮塔坐标（数字或名称命名均可）',
        onClick: () => useWorkspaceStore.getState().setTurretEditorOpen(true),
      })
    }
    if (isUnitFile(tab.content)) {
      list.push(
        {
          key: 'preview',
          group: 'unit',
          label: '预览',
          icon: <AppIcon name="image" size={12} />,
          title: '按 [graphics] 配方合成单位预览图（帧切换/炮塔叠加）',
          onClick: () => onOpenPreview?.(),
        },
        {
          key: 'form-mode',
          group: 'unit',
          label: formMode ? '代码模式' : '表单模式',
          icon: <AppIcon name="edit" size={12} />,
          title: '表单模式：可视化编辑 Core/Graphics/Attack/Movement/炮塔 字段，实时同步代码',
          active: formMode,
          onClick: () => setFormMode((v) => !v),
        },
      )
    }
    if (isMapFile(tab.path)) {
      list.push({
        key: 'map-mode',
        group: 'unit',
        label: mapEditMode ? '预览模式' : '代码编辑',
        icon: <AppIcon name="edit" size={12} />,
        title: '地图查看器只读；切换到代码模式可手改 XML',
        active: mapEditMode,
        onClick: () => onMapEditModeChange(!mapEditMode),
      })
    }
    list.push({
      key: 'save',
      group: 'save',
      label: '保存',
      title: shortcuts.save ? `保存（${formatShortcut(shortcuts.save)}）` : '保存',
      icon: <AppIcon name="save" size={12} />,
      alwaysVisible: true,
      onClick: () => void saveTab(tab.id),
    })
    return list
  }, [tab, formatted, sections, outlineCollapsed, formMode, mapEditMode, onMapEditModeChange, onOpenPreview, saveTab, undoTab, redoTab, canUndoTab, canRedoTab, keyboardShortcuts, codeTableOpen, rightPanelTab])

  if (!tab) return null
  if (isPreviewableImage(tab.path) && project) {
    return <ImageViewer path={tab.path} rootPath={project.rootPath} />
  }
  // M6.5：音频文件走播放器（不再当文本打开显示乱码）
  if (isPreviewableAudio(tab.path) && project) {
    return <AudioViewer rootPath={project.rootPath} path={tab.path} />
  }

  return (
    <div className="editor-workspace" id="editor-pane" role="tabpanel">
      <div className="editor-head">
        {tab.externalChanged && (
          <div className="editor-head-row editor-conflict">
            <span className="editor-conflict-message" role="status">
              <AppIcon name="warn" size={14} />
              文件已被外部修改
            </span>
            <button
              className="btn"
              title="丢弃本地修改，重新读取磁盘上的最新内容"
              onClick={() => {
                if (tab.dirty) setReloadConfirm(true)
                else void useWorkspaceStore.getState().reloadTab(tab.id)
              }}
            >
              重新加载
            </button>
            <button
              className="btn"
              title="用编辑器当前内容覆盖磁盘（外部修改会丢失）"
              onClick={() => setForceSaveConfirm(true)}
            >
              覆盖保存
            </button>
          </div>
        )}
        <div className="editor-head-row actions">
          <OverflowToolbar actions={actions} />
        </div>
      </div>
      {/* 新版本首次进入代码区：浅色白底上系统指针可能看不清，引导一次（记录版本后不再出现） */}
      <PointerVisibilityHint />
      {!outlineCollapsed && sections.length > 0 && (
        <nav className="editor-outline" aria-label="文件大纲" style={{ height: liveOutlineH ?? outlineHeight }}>
          {sections.map((section) => (
            <button
              key={`${section.line}-${section.name}`}
              type="button"
              className="editor-outline-item"
              aria-current={section.line === currentSectionLine ? 'location' : undefined}
              title={`[${section.name}]`}
              onClick={() => {
                // 大纲跳转：更新状态栏位置 + 触发编辑器滚动定位（seq 递增保证重复点击同节也生效）
                setEditorPos({ line: section.line, col: 1 })
                setJumpRequest((prev) => ({ line: section.line, seq: (prev?.seq ?? 0) + 1 }))
              }}
            >
              <span>[{section.name}]</span><small>第 {section.line} 行</small>
            </button>
          ))}
        </nav>
      )}
      {!outlineCollapsed && sections.length > 0 && (
        <SplitHandle
          orientation="horizontal"
          value={liveOutlineH ?? outlineHeight}
          min={80}
          max={560}
          label="调整大纲高度"
          onDrag={setLiveOutlineH}
          onDragEnd={(v) => {
            setLiveOutlineH(null)
            const s = useWorkspaceStore.getState()
            s.updateSettings({ layout: { ...s.settings.layout, outlineHeight: v } })
          }}
          onReset={() => {
            setLiveOutlineH(null)
            const s = useWorkspaceStore.getState()
            s.updateSettings({ layout: { ...s.settings.layout, outlineHeight: 180 } })
          }}
        />
      )}
      <div className="editor-body">
        {isMapFile(tab.path) && project ? (
          mapEditMode ? (
            <EditorMirror
              value={tab.content}
              tabId={tab.id}
              onChange={(content) => updateTabContent(tab.id, content)}
              onCursor={(line, col) => setEditorPos({ line, col, tabId: tab.id })}
              onSave={() => void saveTab(tab.id)}
              onUndo={() => undoTab(tab.id)}
              onRedo={() => redoTab(tab.id)}
              fontFamily={fontFamily}
              fontSize={fontSize}
              editorColors={editorColors}
              chineseMode={tab.translationEnabled}
              translationMap={tab.translationMap}
              jumpTo={jumpTo}
              onJumpDone={handleJumpDone}
              rootPath={project?.rootPath}
              semanticCheckers={semanticCheckers}
              targetVersionName={targetVersionName}
              fileName={tab.path}
            />
          ) : (
            <MapViewer path={tab.path} rootPath={project.rootPath} content={mapContent} initialCamera={mapCamera} onCameraChange={onMapCameraChange} />
          )
        ) : showUnitForm ? (
          <UnitFormPanel tab={tab} rootPath={project.rootPath} />
        ) : (
        <EditorMirror
          value={tab.content}
          tabId={tab.id}
          onChange={(content) => updateTabContent(tab.id, content)}
          onCursor={(line, col) => setEditorPos({ line, col, tabId: tab.id })}
          onSave={() => void saveTab(tab.id)}
          onUndo={() => undoTab(tab.id)}
          onRedo={() => redoTab(tab.id)}
          fontFamily={fontFamily}
          fontSize={fontSize}
          editorColors={editorColors}
          chineseMode={tab.translationEnabled}
          translationMap={tab.translationMap}
          jumpTo={jumpTo}
          onJumpDone={handleJumpDone}
          rootPath={project?.rootPath}
          semanticCheckers={semanticCheckers}
          targetVersionName={targetVersionName}
          fileName={tab.path}
        />
        )}
      </div>
      {templateName !== null && (
        <PromptModal
          title="保存为模板"
          initialValue={templateName}
          placeholder="模板名称，如 我的坦克模板"
          confirmText="保存"
          onSubmit={(name) => {
            void useWorkspaceStore.getState().saveActiveFileAsTemplate(name)
            setTemplateName(null)
          }}
          onClose={() => setTemplateName(null)}
        />
      )}
      {reloadConfirm && (
        <ConfirmBox
          title="重新加载文件"
          message={`「${tab.name}」将被磁盘上的最新内容替换，未保存的修改会丢失。`}
          danger
          confirmText="重新加载"
          cancelText="取消"
          onCancel={() => setReloadConfirm(false)}
          onConfirm={() => {
            setReloadConfirm(false)
            void useWorkspaceStore.getState().reloadTab(tab.id)
          }}
        />
      )}
      {forceSaveConfirm && (
        <ConfirmBox
          title="覆盖保存"
          message={`「${tab.name}」已被外部修改。覆盖保存会用编辑器当前内容替换磁盘文件，外部修改将丢失。`}
          danger
          confirmText="覆盖保存"
          cancelText="取消"
          onCancel={() => setForceSaveConfirm(false)}
          onConfirm={() => {
            setForceSaveConfirm(false)
            void useWorkspaceStore.getState().saveTab(tab.id, { force: true })
          }}
        />
      )}
    </div>
  )
}
