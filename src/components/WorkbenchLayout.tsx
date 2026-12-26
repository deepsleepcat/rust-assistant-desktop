import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { useWorkspaceStore } from '../stores/workspace'
import { SplitHandle } from './SplitHandle'
import { AppIcon } from './AppIcon'
import { WORKBENCH_CONSTRAINTS, WORKBENCH_DEFAULTS, NARROW_LEFT_WIDTH, clampWidth, fitWorkbench, workbenchSplitterSpace, type LayoutMode } from '../utils/layout'
import { useFocusTrap } from '../utils/focusTrap'
import { useEscapeHandler } from '../utils/modalStack'

interface WorkbenchLayoutProps {
  mode: LayoutMode
  left: ReactNode
  editor: ReactNode
  right?: ReactNode
}

/** Project/file rail and editor keep their DOM positions at every window size. */
export function WorkbenchLayout({ mode, left, editor, right }: WorkbenchLayoutProps) {
  const settings = useWorkspaceStore((state) => state.settings)
  const drawerSide = useWorkspaceStore((state) => state.drawerSide)
  const setDrawerSide = useWorkspaceStore((state) => state.setDrawerSide)
  const updateSettings = useWorkspaceStore((state) => state.updateSettings)
  const wrapRef = useRef<HTMLDivElement>(null)
  const projectRef = useRef<HTMLElement>(null)
  const [width, setWidth] = useState(Number.NaN)
  const [liveLeft, setLiveLeft] = useState<number | null>(null)
  const [liveRight, setLiveRight] = useState<number | null>(null)

  useEffect(() => {
    const element = wrapRef.current
    if (!element) return
    const resizeObserver = new ResizeObserver(([entry]) => {
      // 内容宽度已扣除工作台的装饰边距。隐藏工作面报 0 时保留上次测量值。
      if (entry.contentRect.width > 0) setWidth(Math.floor(entry.contentRect.width))
    })
    resizeObserver.observe(element)
    return () => resizeObserver.disconnect()
  }, [])

  const compact = mode === 'compact'
  const leftCollapsed = settings.layout.leftCollapsed
  const drawerOpen = compact && drawerSide === 'left'
  const rightVisible = Boolean(right) && !compact
  const rightFull = Boolean(right) && compact
  const fitted = useMemo(
    () => fitWorkbench(
      { left: leftCollapsed ? 0 : settings.leftWidth, right: rightVisible ? (settings.rightWidth || WORKBENCH_DEFAULTS.right) : 0 },
      width,
    ),
    [leftCollapsed, settings.leftWidth, rightVisible, settings.rightWidth, width],
  )
  const constraints = WORKBENCH_CONSTRAINTS
  const leftVisible = !compact && !leftCollapsed
  const handleSpace = workbenchSplitterSpace(leftVisible, rightVisible)
  const leftPx = leftVisible ? (liveLeft ?? fitted.left) : 0
  const rightPx = rightVisible ? (liveRight ?? fitted.right) : 0
  const measuredWidth = Number.isFinite(width) ? width : leftPx + rightPx + handleSpace + constraints.minEditor
  const leftMax = clampWidth(measuredWidth - rightPx - handleSpace - constraints.minEditor, constraints.minLeft, constraints.maxLeft)

  const commitLeft = (value: number) => {
    setLiveLeft(null)
    const left = clampWidth(value, constraints.minLeft, leftMax)
    if (left === fitted.left) return
    const state = useWorkspaceStore.getState().settings
    const refitted = fitWorkbench({ left, right: rightVisible ? state.rightWidth : 0 }, width)
    // 如果右栏曾因窗口太窄被压缩，松手时保持其可见宽度。
    updateSettings({ leftWidth: left, ...(rightVisible && refitted.right !== rightPx ? { rightWidth: rightPx } : {}) })
  }

  // 右侧分隔条的位置以编辑器宽度表示。拖动与提交使用同一组实际可见宽度。
  const rightSpace = measuredWidth - leftPx - handleSpace
  const editorWidthValue = rightSpace - rightPx
  const editorMin = Math.max(constraints.minEditor, rightSpace - constraints.maxRight)
  const editorMax = Math.max(editorMin, rightSpace - constraints.minRight)
  const rightWidthFromEditor = (editorWidth: number) => clampWidth(rightSpace - editorWidth, constraints.minRight, constraints.maxRight)
  const commitRight = (editorWidth: number) => {
    setLiveRight(null)
    const right = rightWidthFromEditor(editorWidth)
    if (right === fitted.right) return
    const state = useWorkspaceStore.getState().settings
    const refitted = fitWorkbench({ left: leftVisible ? state.leftWidth : 0, right }, width)
    updateSettings({
      rightWidth: right,
      ...(leftVisible && (refitted.left !== leftPx || refitted.right !== right) ? { leftWidth: leftPx } : {}),
      layout: { ...state.layout, rightCollapsed: false },
    })
  }

  useEffect(() => {
    if (!compact && drawerSide || drawerSide === 'right') setDrawerSide(null)
  }, [compact, drawerSide, setDrawerSide])
  useEffect(() => {
    document.body.classList.toggle('ra-compact', compact)
    return () => document.body.classList.remove('ra-compact')
  }, [compact])
  useEffect(() => () => {
    // Hiding the editor via Activity must also release its transient drawer.
    if (useWorkspaceStore.getState().drawerSide) useWorkspaceStore.getState().setDrawerSide(null)
  }, [])

  useEscapeHandler(() => setDrawerSide(null), drawerOpen)
  useFocusTrap(projectRef, drawerOpen)
  const projectHidden = compact ? !drawerOpen : leftCollapsed
  const style = { '--wb-left': `${leftPx}px`, '--wb-right': `${rightPx}px` } as CSSProperties

  return (
    <div className="workbench desktop-workbench" ref={wrapRef} style={style}
      data-mode={mode} data-left={leftCollapsed ? 'collapsed' : 'expanded'} data-right={rightFull ? 'full' : rightVisible ? 'expanded' : 'collapsed'}
      data-drawer={drawerOpen ? 'open' : 'closed'}>
      {drawerOpen && <div className="wb-project-backdrop" onClick={() => setDrawerSide(null)} aria-hidden="true" />}
      <aside ref={projectRef} className="wb-left sidebar" aria-label="项目与文件"
        role={drawerOpen ? 'dialog' : undefined} aria-modal={drawerOpen || undefined}
        aria-hidden={projectHidden} inert={projectHidden}
        // 窄栏标记：CSS 据此把行操作条收敛为「重命名/删除/⋯」，避免操作条盖住文件名
        data-narrow={leftPx > 0 && leftPx < NARROW_LEFT_WIDTH ? 'true' : undefined}>
        <div className="wb-project-drawer-head">
          <span>项目与文件 <small lang="en">Projects & files</small></span>
          <button type="button" className="icon-btn" aria-label="关闭项目与文件" title="关闭项目与文件 / Close projects and files" onClick={() => setDrawerSide(null)}><AppIcon name="close" size={16} /></button>
        </div>
        {left}
      </aside>
      {leftVisible && (
        <SplitHandle orientation="vertical" value={fitted.left} min={constraints.minLeft} max={leftMax}
          label="调整项目区宽度 / Resize projects" onDrag={setLiveLeft} onDragEnd={commitLeft}
          onDragCancel={() => setLiveLeft(null)} onReset={() => commitLeft(WORKBENCH_DEFAULTS.left)} />
      )}
      <section className="wb-editor" inert={drawerOpen}>
        {editor}
      </section>
      {rightVisible && (
        <SplitHandle orientation="vertical" value={editorWidthValue} min={editorMin} max={editorMax}
          label="调整右侧面板宽度 / Resize side panel" onDrag={(v) => setLiveRight(rightWidthFromEditor(v))}
          onDragEnd={commitRight} onDragCancel={() => setLiveRight(null)} />
      )}
      {(rightVisible || rightFull) && (
        <section className="wb-right" inert={drawerOpen}>
          {right}
        </section>
      )}
      {(compact && !drawerOpen && !rightFull || !compact && leftCollapsed) && (
        <button type="button" className="wb-project-toggle" title="打开项目与文件 / Open projects and files" aria-label="打开项目与文件"
          aria-expanded={drawerOpen} onClick={() => {
            if (compact) setDrawerSide('left')
            else {
              const state = useWorkspaceStore.getState()
              updateSettings({ layout: { ...state.settings.layout, leftCollapsed: false } })
            }
          }}><AppIcon name="menu" size={16} /><span>项目</span></button>
      )}
    </div>
  )
}
