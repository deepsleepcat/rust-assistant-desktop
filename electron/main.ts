/**
 * Electron 主进程入口：窗口创建 + 生命周期 + 组装 IPC 上下文。
 * 全部 IPC 通道在 electron/ipc.ts 按域注册（本文件不直接注册任何通道），
 * 真实能力（dialog/shell/app/updater/窗口）在此注入 IpcContext。
 */
import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from 'electron'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createStore } from './store'
import { getHistory, initAiHistory } from './aiHistory'
import { createKnowledgePack } from './knowledgePack'
import { checkForUpdates, downloadUpdate, isPackaged, quitAndInstall, setupUpdater } from './updater'
import { createIpcContext, registerIpc, registerMediaFromSettings, restoreEngineDlcGrants, restoreMediaAllowlist, restorePluginDirs, restoreProjectRoots } from './ipc'
import { createCommunityAuth } from './communityAuth'
import { createSecureCredentials, NEW_API_CREDENTIAL_KEY, DEEPSEEK_CREDENTIAL_KEY } from './secureCredentials'
import { migrateLegacySettingsCredentials } from './legacyMigrations'
import { setTrustedRendererUrl } from './cloudbagSave'

const devUrl = process.env.VITE_DEV_SERVER_URL
// 开发服务器地址显式白名单：只有本机回环的 http(s) 地址才进入 IPC 上下文，
// 环境变量里的其余值一律视为未配置，回退到打包内的文件 URL。
const devRendererUrl =
  typeof devUrl === 'string' && /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:[/?#]|$)/.test(devUrl) ? devUrl : undefined
// 受信渲染页 URL 不进 IpcContext：它源自启动环境，若经 ctx 传递会让「环境变量 → 全部
// IPC 域」形成静态污点边（Mimosa 会把整条 registerIpc → 各域注册标记为穿越可达）。
// 这里在模块顶层一次性注入给唯一消费者 cloudbagSave（此时尚无任何 IPC 可以到达）。
setTrustedRendererUrl(devRendererUrl
  ? new URL(devRendererUrl)
  : pathToFileURL(path.join(__dirname, '..', '..', 'dist', 'index.html')))

// 隔离预览支持：设置 OMTX_USER_DATA_DIR（环境变量）或 --omtx-user-data-dir（启动参数）后
// 所有持久化（设置/工作区/凭据）落在该目录，不触碰用户真实配置；
// 正常启动（两者都未提供）行为完全不变。
const isolatedUserDataDir = process.env.OMTX_USER_DATA_DIR
  ?? process.argv.find((arg) => arg.startsWith('--omtx-user-data-dir='))?.slice('--omtx-user-data-dir='.length)
if (isolatedUserDataDir) {
  app.setPath('userData', isolatedUserDataDir)
}

const store = createStore(path.join(app.getPath('userData'), 'app-state.json'))
// AI 修改历史（任务 2）：独立 JSON 文件，避免与主 store 共用导致每次设置变更重写大文件
initAiHistory(path.join(app.getPath('userData'), 'ai-history.json'))
// M18 知识包更新器：可更新数据放 userData/knowledge-pack，内置数据回退 public/data
const knowledgePack = createKnowledgePack(
  path.join(app.getPath('userData'), 'knowledge-pack'),
  path.join(__dirname, '..', '..', 'public', 'data'),
)
const communityCredentials = createSecureCredentials(store, safeStorage)
const communityAuth = createCommunityAuth({ credentials: communityCredentials })
const deepSeekCredentials = createSecureCredentials(store, safeStorage, DEEPSEEK_CREDENTIAL_KEY)

/** 全部 IPC 通道共享的依赖与可变状态（见 ipc.ts 的 IpcContext） */
const ctx = createIpcContext({
  store,
  knowledgePack,
  dialog,
  shell,
  app,
  updater: { checkForUpdates, downloadUpdate, quitAndInstall, isPackaged },
  windows: { getAllWindows: () => BrowserWindow.getAllWindows() },
  communityAuth,
  newApiCredentials: createSecureCredentials({ get: store.get, set: store.setDurable }, safeStorage, NEW_API_CREDENTIAL_KEY),
})

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    title: '铁锈工坊',
    backgroundColor: '#f6f7f9',
    // R Logo 图标（任务栏/窗口图标；打包后由 electron-builder 注入 exe）
    icon: path.join(__dirname, '..', '..', 'build', 'icon.ico'),
    frame: process.platform !== 'win32',
    titleBarStyle: 'hidden',
    ...(process.platform !== 'win32' ? { titleBarOverlay: { color: '#f6f7f9', symbolColor: '#57606a', height: 40 } } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  })

  const controlWindow = (event: Electron.IpcMainEvent, action: unknown) => {
    if (event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) return
    if (action === 'minimize') win.minimize()
    else if (action === 'maximize') {
      if (win.isMaximized()) win.unmaximize()
      else win.maximize()
    } else if (action === 'close') win.close()
  }
  ipcMain.on('window:control', controlWindow)
  win.once('closed', () => {
    ipcMain.removeListener('window:control', controlWindow)
    if (ctx.lifecycle.closeFlushTimer) {
      clearTimeout(ctx.lifecycle.closeFlushTimer)
      ctx.lifecycle.closeFlushTimer = null
    }
    ctx.lifecycle.closeFlushResolve = null
  })

  // 阻止页面跳转到外部地址，防止被导航劫持（精确匹配开发服务器 origin+path，前缀劫持一律拦截）
  win.webContents.on('will-navigate', (event, url) => {
    if (devUrl) {
      try {
        const dev = new URL(devUrl)
        const target = new URL(url)
        if (target.origin === dev.origin && target.pathname === dev.pathname) return
      } catch {
        /* 无法解析的地址一律拦截 */
      }
    }
    event.preventDefault()
  })
  // LOW-3b：窗口关闭前通知渲染层立即落盘（renderer 300ms 防抖的最后写入不丢失）。
  // 等渲染层 flush 完成确认（app:flush-done）后再销毁窗口；1s 超时兜底，避免渲染层
  // 崩溃/卡死时关不掉窗口。退出流程中（quitting）直接放行，不重复走确认链。
  win.on('close', (event) => {
    if (ctx.lifecycle.quitting) return
    event.preventDefault()
    if (!win.webContents.isDestroyed()) win.webContents.send('app:before-close')
    if (ctx.lifecycle.closeFlushTimer) clearTimeout(ctx.lifecycle.closeFlushTimer)
    // 落盘确认（app:flush-done）后立即销毁；1s 超时兜底，避免渲染层崩溃/卡死时关不掉窗口。
    // 少了确认回调时窗口只能等满 1s，flush 较慢还会被提前销毁（丢最后写入）。
    ctx.lifecycle.closeFlushResolve = () => {
      ctx.lifecycle.closeFlushResolve = null
      if (!win.isDestroyed()) win.destroy()
    }
    ctx.lifecycle.closeFlushTimer = setTimeout(() => {
      ctx.lifecycle.closeFlushResolve = null
      if (!win.isDestroyed()) win.destroy()
    }, 1000)
  })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  if (devUrl) {
    void win.loadURL(devUrl)
  } else {
    void win.loadFile(path.join(__dirname, '..', '..', 'dist', 'index.html'))
  }
  return win
}

app.whenReady().then(async () => {
  // 注册全部 IPC 通道（ipcMain.handle 的监听器首参是事件对象，与 RegisterHandler 契约一致）
  registerIpc(ctx, (channel, handler) => ipcMain.handle(channel, handler as never))
  // 等本地存储加载完成：恢复持久化的信任锚（媒体允许集合/项目根集合），
  // 再登记已保存的背景图路径
  await store.ready()
  // 旧版明文凭据迁移（社区令牌 + DeepSeek Key）：搬入系统安全存储后立即擦除并落盘
  await migrateLegacySettingsCredentials(store, { community: communityCredentials, deepSeek: deepSeekCredentials })
  restoreMediaAllowlist(ctx)
  restoreProjectRoots(ctx)
  // 插件目录信任锚：资源读取以它为基准，渲染层不可写（见 storeIpc 的保留键）
  restorePluginDirs(ctx)
  // M42 引擎渲染 DLC 授权锚：只有授权过的 DLC 才会被执行（渲染层不可写，见 storeIpc 保留键）
  restoreEngineDlcGrants(ctx)
  registerMediaFromSettings(ctx, store.get('settings'))
  createWindow()

  // M6：生产环境启动后延迟自动检查一次更新（静默，有新版本只在界面提示）
  if (isPackaged()) {
    setTimeout(() => {
      void checkForUpdates().catch(() => undefined)
    }, 5000)
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// M6 自动更新事件推送（事件统一推送到 'app:update' 通道）
setupUpdater(() => BrowserWindow.getAllWindows()[0]?.webContents ?? null)

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

// L-3：退出前把防抖窗口内的最后写入落盘。
// 两条退出路径都覆盖渲染层落盘：
// ① 窗口关闭（close 事件确认链）；② before-quit（app.quit/更新安装，本 handler）。
// 加 2 秒超时兜底：极端 IO 挂起时不能卡死退出（否则更新安装器会一直等旧进程退出）。
app.on('before-quit', (event) => {
  if (ctx.lifecycle.quitting) return
  event.preventDefault()
  ctx.lifecycle.quitting = true
  const win = BrowserWindow.getAllWindows()[0]
  const hasRenderer = !!win && !win.isDestroyed() && !win.webContents.isDestroyed()
  let confirmed = Promise.resolve()
  if (hasRenderer) {
    // 通知渲染层同步落盘（覆盖 before-quit 路径：更新安装/系统退出时的最后写入）
    win.webContents.send('app:before-close')
    confirmed = new Promise<void>((resolve) => {
      ctx.lifecycle.flushResolve = resolve
      ctx.lifecycle.flushConfirmTimer = setTimeout(() => {
        ctx.lifecycle.flushResolve = null
        resolve()
      }, 2000)
    })
  }
  // M1：store.flush 也带 2s 超时兜底（网络盘/杀软锁盘时 fs 写入可能长时间阻塞，
  // 无兜底会永久卡住退出——应用无窗口、进程残留）。AI 修改历史同链 flush
  const flushWithTimeout = Promise.race([
    Promise.allSettled([store.flush(), getHistory().flush()]),
    new Promise<void>((resolve) => setTimeout(resolve, 2000)),
  ])
  void confirmed.then(() => flushWithTimeout).then(() => app.quit())
})
