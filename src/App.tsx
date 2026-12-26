/**
 * 应用根组件：组装桌面壳、五个工作面、主题、快捷键与全局弹层。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useWorkspaceStore } from './stores/workspace'
import { getBridge, isElectron } from './services/bridge'
import { Backdrop } from './components/Backdrop'
import { CloudBagAutoSyncService } from './components/CloudBagAutoSyncService'
import { TitleBar } from './components/TitleBar'
import { StatusBar } from './components/StatusBar'
import { ApprovalDialog, ConfirmDialog } from './components/Modal'
import { installEscapeDispatcher } from './utils/modalStack'
import { useAppShortcuts } from './utils/useAppShortcuts'
import { WorkbenchLayout } from './components/WorkbenchLayout'
import { DesktopShell } from './components/desktop/DesktopShell'
import { layoutMode, type LayoutMode } from './utils/layout'
import { SurfaceAuthGate } from './components/desktop/SurfaceAuthGate'
import { DashboardSurface, CloudBagSurface } from './components/desktop/surfaceModules'
import { SurfaceDeck } from './components/desktop/SurfaceDeck'
import { useDesktopPreferences } from './components/desktop/desktopPreferences'
import { LeftColumn } from './features/workspace/LeftColumn'
import { RightDock } from './features/workspace/RightDock'
import { EditorArea } from './features/editor/EditorArea'
import { SettingsPage } from './features/settings/SettingsPage'
import { CommandPalette } from './features/workspace/CommandPalette'
import { ModToolModals } from './features/modTools/ModToolModals'
import { CodeTablePanel } from './features/editor/CodeTablePanel'
import { VersionDiffModal } from './features/editor/VersionDiffModal'
import { RelationGraphModal } from './features/graph/RelationGraphModal'
import { TemplateLibraryModal } from './features/modTools/TemplateLibraryModal'
import { GitInfoModal } from './features/project/GitInfoModal'
import { UnitLibraryModal } from './features/editor/UnitLibraryModal'
import { ValueTypeModal } from './features/settings/ValueTypeModal'
import { CursorEffect } from './components/CursorEffect'
import { GameRunStatus } from './features/game/GameRunStatus'
import { EditorAutosaveRecovery, flushEditorRecovery } from './features/editor/EditorAutosaveRecovery'
import { LogoR } from './components/LogoR'

interface StartupScreenProps {
  initError: string | null
  onRetry: () => void
}

function StartupScreen({ initError, onRetry }: StartupScreenProps) {
  return (
    <main className="startup-screen" aria-labelledby="startup-title">
      <section className="startup-panel">
        <div className="startup-brand">
          <LogoR size="about" />
          <span>铁锈工坊</span>
        </div>
        <div className={`startup-state${initError ? ' startup-error' : ''}`} role={initError ? 'alert' : 'status'} aria-live={initError ? undefined : 'polite'}>
          <h1 id="startup-title">{initError ? '启动失败' : '正在启动…'}</h1>
          {initError ? (
            <>
              <p>{initError}</p>
              <button className="btn primary" onClick={onRetry}>重试</button>
            </>
          ) : (
            <span className="startup-spinner" aria-hidden="true" />
          )}
        </div>
      </section>
    </main>
  )
}

export function App() {
  const ready = useWorkspaceStore((s) => s.ready)
  const communityAuth = useWorkspaceStore((s) => s.communityAuth)
  const settings = useWorkspaceStore((s) => s.settings)
  const codeTableOpen = useWorkspaceStore((s) => s.codeTableOpen)
  const rightPanelTab = useWorkspaceStore((s) => s.rightPanelTab)
  const setRightPanelTab = useWorkspaceStore((s) => s.setRightPanelTab)
  const versionDiffOpen = useWorkspaceStore((s) => s.versionDiffOpen)
  const relationGraphOpen = useWorkspaceStore((s) => s.relationGraphOpen)
  const templateLibraryOpen = useWorkspaceStore((s) => s.templateLibraryOpen)
  const gitInfoOpen = useWorkspaceStore((s) => s.gitInfoOpen)
  const activeProjectId = useWorkspaceStore((s) => s.activeProjectId)
  // feat/git-visual-center：Git 面板仅在「面板开 + 编辑面 + 有项目」时占位（面板自身读取项目详情）
  const gitPanelProject = useWorkspaceStore((s) => (s.gitPanelOpen && s.activeSurface === 'editor' ? s.projects.find((p) => p.id === s.activeProjectId) ?? null : null))
  const unitLibraryOpen = useWorkspaceStore((s) => s.unitLibraryOpen)
  const valueTypeOpen = useWorkspaceStore((s) => s.valueTypeOpen)
  const toast = useWorkspaceStore((s) => s.toast)
  const dismissToast = useWorkspaceStore((s) => s.dismissToast)
  // 工作面切换不丢编辑器标签/光标/项目状态；编辑器节点始终挂载。
  const activeSurface = useWorkspaceStore((s) => s.activeSurface)
  // 代码表停靠在编辑面右栏（与 Git 面板同位），打开时优先显示；离开编辑面后回到 Git
  const codeTableVisible = codeTableOpen && activeSurface === 'editor'
  const desktopPreferences = useDesktopPreferences()
  // 启动画面最短展示时长：本地初始化太快时动画只播一瞬就切走（表现为「启动动画没了」）。
  // ready 置位后补足到 600ms 再进主界面；initError 重试成功时不额外等待（已挂载超过时限）。
  const bootedAt = useRef(0)
  const [bootDone, setBootDone] = useState(false)
  const mainSlotRef = useRef<HTMLDivElement>(null)
  const [workbenchMode, setWorkbenchMode] = useState<LayoutMode>('medium')
  const compactWorkbench = workbenchMode === 'compact'

  useEffect(() => {
    const slot = mainSlotRef.current
    if (!ready || !bootDone || !slot) return
    // 以留边前的同一个区域决定工作台模式与代码表的停靠方式。
    const observer = new ResizeObserver(([entry]) => setWorkbenchMode(layoutMode(entry.contentRect.width)))
    observer.observe(slot)
    return () => observer.disconnect()
  }, [ready, bootDone])

  useEffect(() => {
    if (bootedAt.current === 0) bootedAt.current = Date.now()
    if (!ready) return
    const remain = Math.max(0, 600 - (Date.now() - bootedAt.current))
    const t = setTimeout(() => setBootDone(true), remain)
    return () => clearTimeout(t)
  }, [ready])

  // 初始化：读取本地设置与工作区（失败时展示错误面板与重试入口；initPromise 已重置可重试）
  const [initError, setInitError] = useState<string | null>(null)
  const handleInitError = useCallback((err: unknown) => {
    console.error('[app] 初始化失败:', err)
    setInitError(err instanceof Error ? err.message : String(err))
  }, [])
  const runInit = useCallback(() => {
    setInitError(null)
    void useWorkspaceStore.getState().init().catch(handleInitError)
  }, [handleInitError])
  useEffect(() => {
    // 首次启动：initError 初始为 null，直接调用（无同步 setState）
    void useWorkspaceStore.getState().init().catch(handleInitError)
  }, [handleInitError])

  // 主题：浅色 / 深色 / 跟随系统（system 模式监听系统偏好变化实时切换）
  useEffect(() => {
    const applyTheme = () => {
      const dark =
        settings.theme === 'dark' ||
        (settings.theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)
      document.documentElement.dataset.theme = dark ? 'dark' : 'light'
      // 缓存到 localStorage：下次启动首帧前（main.tsx 顶部）同步应用，避免白屏闪烁
      try {
        localStorage.setItem('ra-theme', settings.theme)
      } catch {
        /* 存储不可用（隐私模式等）：忽略，仅影响启动首帧 */
      }
    }
    applyTheme()
    if (settings.theme === 'system') {
      const mq = window.matchMedia('(prefers-color-scheme: dark)')
      mq.addEventListener('change', applyTheme)
      return () => mq.removeEventListener('change', applyTheme)
    }
  }, [settings.theme])

  useEffect(() => {
    document.body.classList.toggle('electron', isElectron)
    // 弹窗 Escape 栈：多弹窗叠放时只关最上层（capture 阶段拦截）
    installEscapeDispatcher()
  }, [])

  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    const device = navigator as Navigator & { deviceMemory?: number }
    const applyPerformanceHints = () => {
      document.body.classList.toggle('ra-reduced-motion', media.matches || desktopPreferences.reduceMotion)
      document.body.classList.toggle('ra-low-performance', desktopPreferences.lowPerformance || (navigator.hardwareConcurrency || 8) <= 4 || (device.deviceMemory ?? 8) <= 2)
    }
    applyPerformanceHints()
    media.addEventListener('change', applyPerformanceHints)
    return () => media.removeEventListener('change', applyPerformanceHints)
  }, [desktopPreferences.lowPerformance, desktopPreferences.reduceMotion])

  useAppShortcuts()

  // 外部文件修改轮询：只标记，不自动覆盖用户内容
  useEffect(() => {
    if (!ready) return
    const timer = setInterval(() => void useWorkspaceStore.getState().checkExternalChanges(), 3000)
    return () => clearInterval(timer)
  }, [ready])

  // LOW-3b：窗口关闭前同步落盘（渲染层 300ms 防抖的最后写入不丢失），
  // 完成后向主进程确认，主进程再销毁窗口
  useEffect(() => {
    return getBridge().app.onBeforeClose(() => {
      void flushEditorRecovery()
        .then(() => useWorkspaceStore.getState().flushPersist())
        .catch((err) => {
          // 落盘失败要可感知（如 store 超限被主进程拒绝）：提示用户，避免静默丢对话/项目记录。
          // 退出瞬间 toast 不可见——同时写 console.error 留痕
          const msg = err instanceof Error ? err.message : String(err)
          console.error('[flushPersist] 数据落盘失败', err)
          useWorkspaceStore.getState().notify(`数据保存失败，部分内容可能未写入：${msg}`)
        })
        .finally(() => {
          void getBridge().app.confirmClose()
        })
    })
  }, [])

  // Toast 自动消失
  useEffect(() => {
    if (!toast) return
    const t = setTimeout(dismissToast, 2600)
    return () => clearTimeout(t)
  }, [toast, dismissToast])

  if (!ready || !bootDone) {
    return <StartupScreen initError={initError} onRetry={runInit} />
  }

  const signedIn = communityAuth.status === 'signed_in'

  return (
    <div className={`app${settings.background.kind !== 'none' ? ' has-backdrop' : ''}`} data-surface={activeSurface}>
      <Backdrop />
      <CloudBagAutoSyncService />
      <EditorAutosaveRecovery />
      {settings.cursorEffect && <CursorEffect intensity={settings.cursorEffectIntensity} color={settings.cursorEffectColor} />}

      <DesktopShell mainRef={mainSlotRef}>
        <TitleBar />
        <main className="app-body" id="main-content">
          <SurfaceDeck pages={{
            editor: (
              <WorkbenchLayout
                mode={workbenchMode}
                left={<LeftColumn />}
                editor={<EditorArea />}
                // 右侧面板：Git / 代码表用页签承载（任一开启且非窄窗口时占位，key 跟随项目重置）
                right={
                  !compactWorkbench && (gitPanelProject !== null || codeTableVisible) ? (
                    <RightDock
                      key={gitPanelProject?.id ?? 'no-project'}
                      gitOpen={gitPanelProject !== null}
                      codeTableOpen={codeTableVisible}
                      activeTab={rightPanelTab}
                      projectId={gitPanelProject?.id ?? null}
                      onActivateTab={setRightPanelTab}
                      onCloseGit={() => useWorkspaceStore.getState().setGitPanelOpen(false)}
                      onCloseCodeTable={() => useWorkspaceStore.getState().setCodeTableOpen(false)}
                    />
                  ) : null
                }
              />
            ),
            dashboard: signedIn
              ? <DashboardSurface key={`${settings.ai.communityEndpoint}:${communityAuth.user?.id ?? ''}`} />
              : <SurfaceAuthGate surfaceLabel="仪表盘" description="登录后才能读取真实余额、准确 Token 用量和调用日志。" />,
            cloudBag: signedIn
              ? <CloudBagSurface key={`${settings.ai.communityEndpoint}:${communityAuth.user?.id ?? ''}`} />
              : <SurfaceAuthGate surfaceLabel="云仓库" description="登录后才能访问云仓库版本、文件树与下载授权。" />,
            settings: <SettingsPage />,
          }} />
        </main>
        <StatusBar />
      </DesktopShell>

      <CommandPalette />
      <ModToolModals />
      {codeTableVisible && compactWorkbench && (
        // 窄窗口回退：右栏不渲染时用居中浮层展示同一份代码表（宽窗口仍停靠右侧）
        <div className="modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && useWorkspaceStore.getState().setCodeTableOpen(false)}>
          <div className="modal-card codetable-overlay-card" onClick={(e) => e.stopPropagation()}>
            <CodeTablePanel onClose={() => useWorkspaceStore.getState().setCodeTableOpen(false)} />
          </div>
        </div>
      )}
      {versionDiffOpen && <VersionDiffModal onClose={() => useWorkspaceStore.getState().setVersionDiffOpen(false)} />}
      {relationGraphOpen && (
        <RelationGraphModal
          // key 跟随项目：切换项目时整体重挂载，避免旧项目的关系图/错误横幅残留
          key={activeProjectId ?? 'none'}
          onClose={() => useWorkspaceStore.getState().setRelationGraphOpen(false)}
        />
      )}
      {templateLibraryOpen && <TemplateLibraryModal onClose={() => useWorkspaceStore.getState().setTemplateLibraryOpen(false)} />}
      {gitInfoOpen && activeProjectId && (
        <GitInfoModal
          // key 跟随项目：切换项目时重挂载；无活动项目时走下方提示分支（互斥）
          key={activeProjectId}
          rootPath={useWorkspaceStore.getState().projects.find((p) => p.id === activeProjectId)?.rootPath ?? ''}
          onClose={() => useWorkspaceStore.getState().setGitInfoOpen(false)}
        />
      )}
      {gitInfoOpen && !activeProjectId && (
        <div className="modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && useWorkspaceStore.getState().setGitInfoOpen(false)}>
          <div className="modal-card vdiff-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">Git 历史与回滚（本地）</div>
            <div className="modal-body">
              <p className="codetable-empty">请先打开一个模组项目，再查看 Git 历史。</p>
            </div>
            <div className="modal-footer">
              <button className="btn primary" onClick={() => useWorkspaceStore.getState().setGitInfoOpen(false)}>关闭</button>
            </div>
          </div>
        </div>
      )}
      {unitLibraryOpen && <UnitLibraryModal onClose={() => useWorkspaceStore.getState().setUnitLibraryOpen(false)} />}
      {valueTypeOpen && (
        <ValueTypeModal
          onClose={() => useWorkspaceStore.getState().setValueTypeOpen(false)}
          onNotify={(m) => useWorkspaceStore.getState().notify(m)}
        />
      )}
      <ConfirmDialog />
      <ApprovalDialog />

      {toast && <div className="toast">{toast}</div>}
      <GameRunStatus />

      {!isElectron && (
        <div
          style={{
            position: 'fixed',
            bottom: 34,
            right: 14,
            zIndex: 500,
            fontSize: 12,
            color: 'var(--text-3)',
            pointerEvents: 'none',
          }}
        >
          浏览器预览模式（未连接桌面端）
        </div>
      )}
    </div>
  )
}
