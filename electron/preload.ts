/**
 * 预加载脚本：唯一允许在「主进程」与「界面进程」之间通信的桥。
 * 界面里只能拿到 window.rustAssistant 上这几个受控方法。
 */
import { contextBridge, ipcRenderer } from 'electron'
import type { BridgeApi } from '../src/types/bridge'

const api: BridgeApi = {
  platform: process.platform,
  windowControl: (action) => ipcRenderer.send('window:control', action),
  appInfo: () => ipcRenderer.invoke('app:info'),
  app: {
    checkUpdate: () => ipcRenderer.invoke('app:checkUpdate'),
    downloadUpdate: () => ipcRenderer.invoke('app:downloadUpdate'),
    installUpdate: () => ipcRenderer.invoke('app:installUpdate'),
    onUpdateEvent: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, data: unknown) => callback(data as never)
      ipcRenderer.on('app:update', listener)
      return () => ipcRenderer.removeListener('app:update', listener)
    },
    onBeforeClose: (callback) => {
      const listener = () => callback()
      ipcRenderer.on('app:before-close', listener)
      return () => ipcRenderer.removeListener('app:before-close', listener)
    },
    confirmClose: () => ipcRenderer.invoke('app:flush-done'),
  },
  store: {
    get: (key: string) => ipcRenderer.invoke('store:get', key),
    set: (key: string, value: unknown) => ipcRenderer.invoke('store:set', key, value),
  },
  plugins: {
    importLocal: () => ipcRenderer.invoke('plugin:importLocal'),
    forgetLocal: (pluginId: string) => ipcRenderer.invoke('plugin:forgetLocal', pluginId),
    readResource: (pluginId: string, relPath: string) => ipcRenderer.invoke('plugin:readResource', pluginId, relPath),
  },
  engineDlc: {
    list: () => ipcRenderer.invoke('dlc:list'),
    openDir: () => ipcRenderer.invoke('dlc:openDir'),
    // 0.2.4+：草/沙/海/雪/石背景贴图由 DLC 提供（渲染层只传种类白名单）
    background: (kind: string) => ipcRenderer.invoke('dlc:background', kind),
    grant: (dlcId: string, enabled: boolean) => ipcRenderer.invoke('dlc:grant', dlcId, enabled),
    render: (request) => ipcRenderer.invoke('dlc:render', request),
    cancel: (requestId) => ipcRenderer.invoke('dlc:render', { cancel: true, requestId }),
    // 0.2.2 常驻会话（炮塔拖动实时预览）：pixels 以 Uint8Array 经 structured clone 回传
    sessionOpen: (request) => ipcRenderer.invoke('dlc:sessionOpen', request),
    sessionUpdate: (request) => ipcRenderer.invoke('dlc:sessionUpdate', request),
    sessionClose: () => ipcRenderer.invoke('dlc:sessionClose'),
  },
  community: {
    request: (request) => ipcRenderer.invoke('community:request', request),
  },
  cloudbag: {
    readWavForUpload: (rootPath: string, filePath: string) => ipcRenderer.invoke('cloudbag:readWavForUpload', rootPath, filePath),
    saveRwmod: (filename: string, bytes: ArrayBuffer) => ipcRenderer.invoke('cloudbag:saveRwmod', filename, bytes),
    watch: (rootPath: string, enabled: boolean) => ipcRenderer.invoke('cloudbag:watch', rootPath, enabled),
    onChanged: (listener: (event: { rootPath: string; error?: string }) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: { rootPath: string; error?: string }) => listener(payload)
      ipcRenderer.on('cloudbag:changed', handler)
      return () => { ipcRenderer.removeListener('cloudbag:changed', handler) }
    },
    snapshot: (rootPath: string) => ipcRenderer.invoke('cloudbag:snapshot', rootPath),
    restore: (rootPath: string, rwmodBytes: ArrayBuffer, versionNo: number, expectedSnapshot?: string) =>
      expectedSnapshot === undefined ? ipcRenderer.invoke('cloudbag:restore', rootPath, rwmodBytes, versionNo) : ipcRenderer.invoke('cloudbag:restore', rootPath, rwmodBytes, versionNo, expectedSnapshot),
  },
  auth: {
    status: () => ipcRenderer.invoke('auth:status'),
    login: (username: string, password: string) => ipcRenderer.invoke('auth:login', username, password).catch((error: unknown) => {
      const prefix = "Error invoking remote method 'auth:login': CommunityAuthError: "
      if (error instanceof Error && error.message.startsWith(prefix)) {
        throw new Error(error.message.slice(prefix.length))
      }
      throw error
    }),
    register: (input: { username: string; password: string; email?: string; verificationCode?: string }) =>
      ipcRenderer.invoke('auth:register', input),
    requestEmailVerification: (email: string) => ipcRenderer.invoke('auth:request-email-verification', email),
    logout: () => ipcRenderer.invoke('auth:logout'),
  },
  project: {
    openFolderDialog: () => ipcRenderer.invoke('dialog:openFolder'),
    openImageDialog: () => ipcRenderer.invoke('dialog:openImage'),
    saveText: (title: string, defaultName: string, content: string) => ipcRenderer.invoke('dialog:saveText', title, defaultName, content),
    registerRoots: (roots: string[]) => ipcRenderer.invoke('project:registerRoots', roots),
    readDir: (rootPath: string, dirPath: string, showHidden?: boolean) => ipcRenderer.invoke('fs:readDir', rootPath, dirPath, showHidden),
    searchFiles: (rootPath: string, query: string, showHidden?: boolean) => ipcRenderer.invoke('project:searchFiles', rootPath, query, showHidden),
    stat: (rootPath: string, filePath: string) => ipcRenderer.invoke('fs:stat', rootPath, filePath),
    readFile: (rootPath: string, filePath: string) => ipcRenderer.invoke('fs:readFile', rootPath, filePath),
    // 原始字节读取（云书包上传/哈希）：返回 ArrayBuffer，不做任何解码
    readFileBytes: (rootPath: string, filePath: string) => ipcRenderer.invoke('fs:readFileBytes', rootPath, filePath),
    writeFile: (rootPath: string, filePath: string, content: string, opts: { hasBom: boolean }) =>
      ipcRenderer.invoke('fs:writeFile', rootPath, filePath, content, opts),
    // 同步锚点条件写：expectedContent 非 null 时为 CAS（主进程串行），返回 { written }
    writeAnchor: (rootPath: string, filePath: string, content: string, expectedContent: string | null) =>
      ipcRenderer.invoke('fs:writeAnchor', rootPath, filePath, content, expectedContent),
    createFile: (rootPath: string, dirPath: string, name: string) => ipcRenderer.invoke('fs:createFile', rootPath, dirPath, name),
    createFolder: (rootPath: string, dirPath: string, name: string) => ipcRenderer.invoke('fs:createFolder', rootPath, dirPath, name),
    rename: (rootPath: string, oldPath: string, newPath: string) => ipcRenderer.invoke('fs:rename', rootPath, oldPath, newPath),
    delete: (rootPath: string, targetPath: string) => ipcRenderer.invoke('fs:delete', rootPath, targetPath),
    readImageAsDataUrl: (rootPath: string, imagePath: string) => ipcRenderer.invoke('image:readAsDataUrl', rootPath, imagePath),
    readAudioAsDataUrl: (rootPath: string, audioPath: string) => ipcRenderer.invoke('media:readAsDataUrl', rootPath, audioPath),
  },
  /** M18 知识包更新器（数据文件读取/更新检查/增量更新/回滚） */
  knowledge: {
    readDataFile: (name: string) => ipcRenderer.invoke('knowledge:readDataFile', name),
    info: () => ipcRenderer.invoke('knowledge:info'),
    checkUpdate: (sourceUrl: string) => ipcRenderer.invoke('knowledge:checkUpdate', sourceUrl),
    update: (sourceUrl: string) => ipcRenderer.invoke('knowledge:update', sourceUrl),
    rollback: () => ipcRenderer.invoke('knowledge:rollback'),
  },
  game: {
    detect: (configuredPath?: string) => ipcRenderer.invoke('game:detect', configuredPath),
    importSample: (gamePath: string, targetRoot: string, opts?: unknown) =>
      ipcRenderer.invoke('game:importSample', gamePath, targetRoot, opts),
    importMod: (gamePath: string, fileName: string, targetRoot: string) =>
      ipcRenderer.invoke('game:importMod', gamePath, fileName, targetRoot),
    launch: (gamePath: string, projectRoot?: string) => ipcRenderer.invoke('game:launch', gamePath, projectRoot),
    status: () => ipcRenderer.invoke('game:status'),
    readLog: () => ipcRenderer.invoke('game:readLog'),
    setAutoCollect: (enabled: boolean) => ipcRenderer.invoke('game:autoCollect', enabled),
    setVoiceAdvisor: (enabled: boolean) => ipcRenderer.invoke('game:voiceAdvisor', enabled),
    onEvent: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, data: unknown) => callback(data as never)
      ipcRenderer.on('game:event', listener)
      return () => ipcRenderer.removeListener('game:event', listener)
    },
    openDir: (rootPath: string) => ipcRenderer.invoke('game:openDir', rootPath),
    preflight: (rootPath: string) => ipcRenderer.invoke('game:preflight', rootPath),
    readAssetImage: (gamePath: string, relPath: string) => ipcRenderer.invoke('game:readAssetImage', gamePath, relPath),
  },
  mod: {
    create: (rootPath: string, params: unknown) => ipcRenderer.invoke('mod:create', rootPath, params),
    createProject: (params) => ipcRenderer.invoke('mod:createProject', params),
    chooseMusic: () => ipcRenderer.invoke('mod:chooseMusic'),
    import: (kind: 'archive' | 'folder') => ipcRenderer.invoke('mod:import', kind),
    discardImport: (rootPath: string) => ipcRenderer.invoke('mod:discardImport', rootPath),
    createUnit: (rootPath: string, params: unknown) => ipcRenderer.invoke('mod:createUnit', rootPath, params),
    onPackProgress: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, progress: import('../src/types/modPack').ModPackProgressEvent) => callback(progress)
      ipcRenderer.on('mod:pack-progress', listener)
      return () => ipcRenderer.removeListener('mod:pack-progress', listener)
    },
    pack: (rootPath: string, options?: unknown, requestId?: string) => ipcRenderer.invoke('mod:pack', rootPath, options, requestId),
    packAndDeploy: (rootPath: string, options: unknown, gamePath: string, overwrite: boolean, requestId?: string) =>
      ipcRenderer.invoke('mod:packAndDeploy', rootPath, options, gamePath, overwrite, requestId),
    check: (rootPath: string) => ipcRenderer.invoke('mod:check', rootPath),
    readModInfo: (rootPath: string) => ipcRenderer.invoke('mod:readModInfo', rootPath),
    writeModInfo: (rootPath: string, data: unknown) => ipcRenderer.invoke('mod:writeModInfo', rootPath, data),
    scanResources: (rootPath: string, options?: import('../src/types/bridge').ScanResourcesOptions) => ipcRenderer.invoke('mod:scanResources', rootPath, options),
    scanUnits: (rootPath: string) => ipcRenderer.invoke('mod:scanUnits', rootPath),
    optimizeScan: (rootPath: string) => ipcRenderer.invoke('mod:optimizeScan', rootPath),
    optimizeApply: (rootPath: string, ids: string[]) => ipcRenderer.invoke('mod:optimizeApply', rootPath, ids),
    globalOp: (rootPath: string, params: unknown) => ipcRenderer.invoke('mod:globalOp', rootPath, params),
    listTemplates: () => ipcRenderer.invoke('mod:listTemplates'),
    saveFileAsTemplate: (rootPath: string, filePath: string, templateName: string, content?: string) => ipcRenderer.invoke('mod:saveFileAsTemplate', rootPath, filePath, templateName, content),
    importTemplate: () => ipcRenderer.invoke('template:import'),
    deleteUserTemplate: (key: string) => ipcRenderer.invoke('template:deleteUser', key),
    listUserTemplateKeys: () => ipcRenderer.invoke('template:listUserKeys'),
    createUnitFromTemplate: (rootPath: string, params: unknown) => ipcRenderer.invoke('mod:createUnitFromTemplate', rootPath, params),
    /** M34 单位复制：从其它/同模组复制单位配置（两侧项目根都须已登记） */
    copyUnit: (params: unknown) => ipcRenderer.invoke('mod:copyUnit', params),
    translationRepairScan: (rootPath: string) => ipcRenderer.invoke('mod:translationRepairScan', rootPath),
    translationRepairApply: (rootPath: string, selections: unknown) => ipcRenderer.invoke('mod:translationRepairApply', rootPath, selections),
  },
  git: {
    info: (rootPath: string) => ipcRenderer.invoke('git:info', rootPath),
    log: (rootPath: string, limit?: number) => ipcRenderer.invoke('git:log', rootPath, limit),
    status: (rootPath: string) => ipcRenderer.invoke('git:status', rootPath),
    statusDetailed: (rootPath: string) => ipcRenderer.invoke('git:statusDetailed', rootPath),
    numstat: (rootPath: string) => ipcRenderer.invoke('git:numstat', rootPath),
    conflicts: (rootPath: string) => ipcRenderer.invoke('git:conflicts', rootPath),
    diff: (rootPath: string, a: string, b: string, file?: string) => ipcRenderer.invoke('git:diff', rootPath, a, b, file),
    restore: (rootPath: string, file: string, commit?: string) => ipcRenderer.invoke('git:restore', rootPath, file, commit),
    stage: (rootPath: string, paths: string[]) => ipcRenderer.invoke('git:stage', rootPath, paths),
    stageAll: (rootPath: string) => ipcRenderer.invoke('git:stageAll', rootPath),
    unstage: (rootPath: string, paths: string[]) => ipcRenderer.invoke('git:unstage', rootPath, paths),
    discard: (rootPath: string, file: string) => ipcRenderer.invoke('git:discard', rootPath, file),
    commit: (rootPath: string, message: string) => ipcRenderer.invoke('git:commit', rootPath, message),
    checkout: (rootPath: string, branch: string) => ipcRenderer.invoke('git:checkout', rootPath, branch),
    createBranch: (rootPath: string, branch: string, checkout?: boolean) => ipcRenderer.invoke('git:createBranch', rootPath, branch, checkout),
    deleteBranch: (rootPath: string, branch: string, force?: boolean) => ipcRenderer.invoke('git:deleteBranch', rootPath, branch, force),
    init: (rootPath: string) => ipcRenderer.invoke('git:init', rootPath),
    configGet: (rootPath: string, key: string) => ipcRenderer.invoke('git:configGet', rootPath, key),
    configSet: (rootPath: string, key: string, value: string) => ipcRenderer.invoke('git:configSet', rootPath, key, value),
  },
  ai: {
    check: () => ipcRenderer.invoke('ai:check'),
    keyStatus: () => ipcRenderer.invoke('ai:key-status'),
    saveKey: (value: string) => ipcRenderer.invoke('ai:key-save', value),
    deleteKey: () => ipcRenderer.invoke('ai:key-delete'),
    stream: (params, projectRoot) => ipcRenderer.invoke('ai:stream', params, projectRoot),
    approve: (response: { id: string; approved: boolean; requestId?: string }) => ipcRenderer.invoke('ai:approval:respond', response),
    streamAbort: (requestId?: string) => ipcRenderer.invoke('ai:stream:abort', requestId),
    historyList: (rootPath: string, relPath: string) => ipcRenderer.invoke('ai:history:list', rootPath, relPath),
    historyRestore: (rootPath: string, relPath: string, snapshotId: string) => ipcRenderer.invoke('ai:history:restore', rootPath, relPath, snapshotId),
    feedbackLint: (message: string, requestId?: string, toolCallId?: string) => ipcRenderer.invoke('ai:feedback', message, requestId, toolCallId),
    onAiEvent: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, data: unknown) => callback(data as never)
      ipcRenderer.on('ai:stream', listener)
      return () => ipcRenderer.removeListener('ai:stream', listener)
    },
  },
}

contextBridge.exposeInMainWorld('rustAssistant', api)
