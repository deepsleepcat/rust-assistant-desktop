/**
 * Mock 桥：在不启动 Electron 的浏览器里模拟完整的桌面能力。
 * 用途：
 * 1. `npm run dev:web` 快速预览界面；
 * 2. 单元测试里注入假文件系统，测试项目/对话/保存等核心逻辑。
 *
 * 文件系统是内存中的一棵假目录树，存储（设置/工作区）走 localStorage。
 */
import type { BridgeApi, DirEntry, ReadFileResult, TranslationRepairApplyResult, TranslationRepairScanResult } from '../types/bridge'
import { repairIniContent, type TranslationRepairDictionary } from './translationRepair'
import { DEFAULT_SETTINGS, sanitizeSettings } from '../utils/settings'

interface MockFile {
  kind: 'file'
  content: string
  hasBom: boolean
}
interface MockDir {
  kind: 'dir'
  children: Record<string, MockNode>
}
type MockNode = MockFile | MockDir

export interface MockFileSpec {
  path: string
  content: string
}

export const MOCK_PROJECT_ROOT = 'C:\\模组\\我的第一个模组'

const MOCK_FILES: MockFileSpec[] = [
  { path: `${MOCK_PROJECT_ROOT}\\mod.json`, content: `{
  "name": "我的第一个模组",
  "version": "1.0.0",
  "description": "在浏览器预览模式下的示例模组"
}` },
  { path: `${MOCK_PROJECT_ROOT}\\units\\rifle.txt`, content: `[core]
name = "步枪兵"
price = 300
health = 100
damage = 12

[attack]
range = 180
fireRate = 0.8
` },
  { path: `${MOCK_PROJECT_ROOT}\\units\\tank.txt`, content: `[core]
name = "坦克"
price = 800
health = 400
damage = 35

[attack]
range = 220
fireRate = 0.5
` },
  { path: `${MOCK_PROJECT_ROOT}\\sounds\\notes.txt`, content: `# 音效文件说明
本目录存放模组用到的音效。` },
  // 示例单位（.ini）：单位库扫描返回相对路径，点击打开需真实存在于假文件树
  { path: `${MOCK_PROJECT_ROOT}\\units\\tank\\tank.ini`, content: `[core]
name: 重型坦克
[graphics]
image: tank.png
total_frames: 1
image_shadow: AUTO
` },
  { path: `${MOCK_PROJECT_ROOT}\\units\\tank\\tank.png`, content: 'mock-png' },
  { path: `${MOCK_PROJECT_ROOT}\\units\\rifle\\rifle.ini`, content: `[core]
name: 步枪兵
[graphics]
image: rifle.png
image_turret: NONE
` },
  { path: `${MOCK_PROJECT_ROOT}\\units\\rifle\\rifle.png`, content: 'mock-png' },
  // M36：浏览器预览用最小真实 tileset TMX（MapViewer 需实际走 drawImage，而非 gid 色块）
  { path: `${MOCK_PROJECT_ROOT}\\maps\\demo.tmx`, content: `<?xml version="1.0"?>
<map orientation="orthogonal" width="8" height="6" tilewidth="16" tileheight="16">
  <tileset firstgid="1" name="mock" tilewidth="16" tileheight="16" tilecount="300" columns="25">
    <image source="tiles.png" width="400" height="250"/>
  </tileset>
  <layer name="Ground" width="8" height="6"><data encoding="csv">
1,2,3,4,5,6,7,8,
9,10,11,12,13,14,15,16,
17,18,19,20,21,22,23,24,
25,26,27,28,29,30,31,32,
33,34,35,36,37,38,39,40,
41,42,43,44,45,46,47,48
  </data></layer>
  <objectgroup name="Triggers"/>
</map>` },
  { path: `${MOCK_PROJECT_ROOT}\\maps\\tiles.png`, content: 'mock-png' },
  // 外部 TSX：覆盖 Windows 绝对 TMX 路径下「TMX → TSX → PNG」的真实 bridge 路径。
  { path: `${MOCK_PROJECT_ROOT}\\maps\\tiles.tsx`, content: `<tileset name="mock-external" tilewidth="16" tileheight="16" tilecount="300" columns="25"><image source="tiles.png" width="400" height="250"/></tileset>` },
  { path: `${MOCK_PROJECT_ROOT}\\maps\\external.tmx`, content: `<?xml version="1.0"?>
<map orientation="orthogonal" width="4" height="4" tilewidth="16" tileheight="16">
  <tileset firstgid="1" source="tiles.tsx"/>
  <layer name="Ground" width="4" height="4"><data encoding="csv">1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16</data></layer>
  <objectgroup name="Triggers"/>
</map>` },
  { path: `${MOCK_PROJECT_ROOT}\\README.md`, content: `# 我的第一个模组

在浏览器预览模式下创建的示例模组。
点击左侧「打开项目」会直接进入这个示例项目。
` },
]

function buildTree(files: MockFileSpec[]): MockDir {
  // 返回「项目根目录」对应的节点；文件路径去掉根前缀后建树
  const root: MockDir = { kind: 'dir', children: {} }
  const prefixLen = MOCK_PROJECT_ROOT.split('\\').length
  for (const file of files) {
    const parts = file.path.split('\\')
    const rel = parts.slice(prefixLen)
    let node: MockDir = root
    for (const part of rel.slice(0, -1)) {
      const existing = node.children[part]
      if (existing?.kind === 'dir') {
        node = existing
      } else {
        const dir: MockDir = { kind: 'dir', children: {} }
        node.children[part] = dir
        node = dir
      }
    }
    node.children[rel[rel.length - 1]] = { kind: 'file', content: file.content, hasBom: false }
  }
  return root
}

function findNode(dir: MockDir, relParts: string[]): MockNode | null {
  let node: MockNode = dir
  for (const part of relParts) {
    if (node.kind !== 'dir') return null
    const next: MockNode | undefined = node.children[part]
    if (!next) return null
    node = next
  }
  return node
}

function relToRoot(fullPath: string): string[] {
  const norm = fullPath.replace(/\//g, '\\')
  const prefix = MOCK_PROJECT_ROOT + '\\'
  if (norm !== MOCK_PROJECT_ROOT && !norm.startsWith(prefix)) {
    throw new Error('路径超出示例项目范围（Mock 模式只支持示例项目）')
  }
  if (norm === MOCK_PROJECT_ROOT) return []
  return norm.slice(prefix.length).split('\\')
}

const MOCK_REPAIR_DICT: TranslationRepairDictionary = {
  sections: [
    { code: 'core', translate: '核心' },
    { code: 'graphics', translate: '图像' },
    { code: 'attack', translate: '攻击' },
    { code: 'movement', translate: '运动' },
    { code: 'action', translate: '行动', needName: true },
    { code: 'hiddenAction', translate: '隐藏行动', needName: true },
    { code: 'turret', translate: '炮塔', needName: true },
    { code: 'projectile', translate: '抛射体', needName: true },
    { code: 'effect', translate: '效果', needName: true },
  ],
  codes: [
    { code: 'name', translate: '名称', type: 'string' },
    { code: 'autoTrigger', translate: '自动触发', type: 'logicBoolean' },
    { code: 'allowMultipleInQueue', translate: '允许多个队列', type: 'boolean' },
    { code: 'addWaypoint_type', translate: '添加路径点动作类型', type: 'string' },
    { code: 'addWaypoint_maxTime', translate: '添加路径点检索时间', type: 'time' },
    { code: 'addWaypoint_target_nearestUnit_tagged', translate: '添加路径点检索标签', type: 'tags' },
    { code: 'addWaypoint_target_nearestUnit_team', translate: '添加路径点靠近队伍', type: 'addWaypoint_target_nearestUnit_team' },
    { code: 'addWaypoint_target_nearestUnit_maxRange', translate: '添加路径点检索范围', type: 'float' },
    { code: 'addWaypoint_target_mapMustBeReachable', translate: '添加路径点路径可达', type: 'boolean' },
    { code: 'takeResources_includeUnitsWithinRange', translate: '提取资源范围', type: 'float' },
    { code: 'takeResources_excludeUnitsWithoutTags', translate: '提取资源标签', type: 'tags' },
    { code: 'invisible', translate: '隐藏图像', type: 'boolean' },
    { code: 'canAttackFlyingUnits', translate: '可攻击空中单位', type: 'logicBoolean' },
  ],
  logicIdentifiers: new Map([['血量', 'hp']]),
}

function mockDigest(content: string): string {
  let hash = 2166136261
  for (let i = 0; i < content.length; i++) {
    hash ^= content.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

const MOCK_IMAGE_DATA_URL =
  'data:image/svg+xml,' +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="250">
      <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#4285f4"/><stop offset=".4" stop-color="#ea4335"/>
        <stop offset=".7" stop-color="#fbbc04"/><stop offset="1" stop-color="#34a853"/>
      </linearGradient></defs>
      <rect width="400" height="250" fill="url(#g)" opacity=".55"/>
      <text x="24" y="140" font-family="sans-serif" font-size="30" fill="#fff" opacity=".85">Mock 背景示例</text>
    </svg>`,
  )

export function createMockBridge(files: MockFileSpec[] = MOCK_FILES): BridgeApi {
  const tree = buildTree(files)
  // M10：监听器集合每桥独立（模块级单例会跨测试/跨桥串扰：上个测试的流式事件
  // 会写进下一个测试的 store）
  const mockAiListeners = new Set<(event: import('../types/ai').AiStreamEvent) => void>()
  type MockAiRun = {
    requestId: string
    cancelled: boolean
    wake?: () => void
  }
  let mockAiRun: MockAiRun | null = null
  // 浏览器预览模式的 DeepSeek Key（仅内存，模拟主进程 safeStorage 保管）

  // feat/git-visual-center：浏览器预览的有状态模拟 git 仓库（内存态）——
  // 让 Git 面板/弹窗在无 git 的预览环境也能走通 暂存→提交→分支 全流程。
  type MockGitChange = { path: string; add: number | null; del: number | null; untracked: boolean; kind: 'M' | 'D' | 'A' }
  let gitSeq = 3
  const mockGit = {
    branch: 'main',
    branches: ['main', 'feat/new-unit'],
    commits: [
      { hash: 'a'.repeat(40), short: 'aaa1111', author: '猫猫', at: Math.floor(Date.now() / 1000) - 3600, subject: '调整坦克炮塔转向参数' },
      { hash: 'b'.repeat(40), short: 'bbb2222', author: '猫猫', at: Math.floor(Date.now() / 1000) - 86400, subject: '新增步枪单位配置' },
    ],
    /** 工作区改动（staged=true 表示已进暂存区；untracked 表示新文件） */
    changes: [
      { path: 'ini/rifle.ini', add: 12, del: 3, untracked: false, kind: 'M', staged: false },
      { path: 'png/icon.png', add: null, del: null, untracked: true, kind: 'A', staged: false },
      { path: 'ini/tank.ini', add: 5, del: 1, untracked: false, kind: 'M', staged: true },
    ] as Array<MockGitChange & { staged: boolean }>,
  }
  const mockOk = { ok: true }
  /** 未跟踪文件进暂存区后状态列从 ? 变 A（与 git 一致） */
  const stagedKindOf = (c: MockGitChange & { staged: boolean }) =>
    c.untracked ? 'A' : c.kind

  const storageKey = 'rust-assistant:mock-state'
  function loadState<T>(key: string, fallback: T): T {
    try {
      const raw = localStorage.getItem(storageKey)
      if (!raw) return fallback
      const all = JSON.parse(raw) as Record<string, unknown>
      return (all[key] as T) ?? fallback
    } catch {
      return fallback
    }
  }
  function saveState(key: string, value: unknown): void {
    try {
      const raw = localStorage.getItem(storageKey)
      const all = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
      all[key] = value
      localStorage.setItem(storageKey, JSON.stringify(all))
    } catch {
      /* 隐私模式等场景下忽略 */
    }
  }

  function listDir(dirPath: string): DirEntry[] {
    const parts = relToRoot(dirPath)
    const node = findNode(tree, parts)
    if (!node || node.kind !== 'dir') throw new Error('目录不存在：' + dirPath)
    const entries = Object.entries(node.children).map(([name, child]) => ({
      name,
      path: dirPath + '\\' + name,
      isDirectory: child.kind === 'dir',
      size: child.kind === 'file' ? new TextEncoder().encode(child.content).length : 0,
      mtimeMs: child.kind === 'file' ? child.content.length : 0,
    }))
    entries.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
      return a.name.localeCompare(b.name, 'zh-CN')
    })
    return entries
  }

  function readFile(filePath: string): ReadFileResult {
    const node = findNode(tree, relToRoot(filePath))
    if (!node || node.kind !== 'file') throw new Error('文件不存在：' + filePath)
    const content = node.content.startsWith('\uFEFF') ? node.content.slice(1) : node.content
    return {
      content,
      hasBom: node.hasBom,
      mtimeMs: node.content.length,
      size: new TextEncoder().encode(node.content).length,
    }
  }

  /** 原始字节读取（与真桥 fs:readFileBytes 同形；BOM 按磁盘原样保留） */
  function readFileBytes(filePath: string): { bytes: ArrayBuffer; size: number; mtimeMs: number } {
    const node = findNode(tree, relToRoot(filePath))
    if (!node || node.kind !== 'file') throw new Error('文件不存在：' + filePath)
    const raw = node.hasBom && !node.content.startsWith('\uFEFF') ? `\uFEFF${node.content}` : node.content
    const bytes = new TextEncoder().encode(raw)
    return { bytes: bytes.buffer as ArrayBuffer, size: bytes.byteLength, mtimeMs: node.content.length }
  }

  /** 锚点条件写（与真桥 fs:writeAnchor 同形；浏览器预览没有并发写者，CAS 语义一致） */
  function writeAnchor(filePath: string, content: string, expectedContent: string | null): { written: boolean } {
    let current: string | null
    try {
      current = readFile(filePath).content
    } catch {
      current = null
    }
    if (expectedContent !== null && current !== expectedContent) return { written: false }
    writeFile(filePath, content, { hasBom: false })
    return { written: true }
  }

  /** 只读元数据（与 readFile 的 mtimeMs/size 同源，供外部修改轮询） */
  function statFile(filePath: string): { mtimeMs: number; size: number } {
    const node = findNode(tree, relToRoot(filePath))
    if (!node || node.kind !== 'file') throw new Error('文件不存在：' + filePath)
    return { mtimeMs: node.content.length, size: new TextEncoder().encode(node.content).length }
  }

  /** M37：浏览器预览同样全树搜索文件名/相对路径（不依赖当前目录是否展开）。
   * 上限与主进程保持一致，且用迭代栈避免 mock 深树导致 JS 调用栈溢出。 */
  function searchFiles(query: string, showHidden = false): { entries: Array<{ path: string; relativePath: string; name: string }>; truncated: boolean } {
    const needle = query.trim().replace(/\\/g, '/').toLowerCase()
    if (!needle) return { entries: [], truncated: false }
    const entries: Array<{ path: string; relativePath: string; name: string }> = []
    const stack: Array<{ dir: MockDir; prefix: string; depth: number }> = [{ dir: tree, prefix: '', depth: 0 }]
    let scanned = 0
    let truncated = false
    while (stack.length > 0) {
      const current = stack.pop()!
      if (current.depth > 64) {
        truncated = true
        continue
      }
      for (const [name, node] of Object.entries(current.dir.children)) {
        if (++scanned > 50_000) return { entries: entries.sort((a, b) => a.relativePath.localeCompare(b.relativePath, 'zh-CN')), truncated: true }
        if (!showHidden && name.startsWith('.')) continue
        const relativePath = current.prefix ? `${current.prefix}/${name}` : name
        if (node.kind === 'dir') {
          stack.push({ dir: node, prefix: relativePath, depth: current.depth + 1 })
          continue
        }
        if (name.toLowerCase().includes(needle) || relativePath.toLowerCase().includes(needle)) {
          entries.push({ path: `${MOCK_PROJECT_ROOT}\\${relativePath.replace(/\//g, '\\')}`, relativePath, name })
          if (entries.length >= 2000) return { entries: entries.sort((a, b) => a.relativePath.localeCompare(b.relativePath, 'zh-CN')), truncated: true }
        }
      }
    }
    entries.sort((a, b) => a.relativePath.localeCompare(b.relativePath, 'zh-CN'))
    return { entries, truncated }
  }

  function writeFile(filePath: string, content: string, opts: { hasBom: boolean }): void {
    const parts = relToRoot(filePath)
    const dir = findNode(tree, parts.slice(0, -1))
    if (!dir || dir.kind !== 'dir') throw new Error('父目录不存在：' + filePath)
    const name = parts[parts.length - 1]
    const body = opts.hasBom ? '\uFEFF' + content : content
    dir.children[name] = { kind: 'file', content: body, hasBom: opts.hasBom }
  }

  function createInDir(dirPath: string, name: string, node: MockNode): void {
    const parts = relToRoot(dirPath)
    const dir = findNode(tree, parts)
    if (!dir || dir.kind !== 'dir') throw new Error('目录不存在：' + dirPath)
    if (dir.children[name]) throw new Error('已存在同名文件/文件夹：' + name)
    dir.children[name] = node
  }

  return {
    platform: 'mock',
    appInfo: async () => ({ version: '0.1.0', platform: 'mock' }),
    app: {
      checkUpdate: async () => ({ skipped: true, message: '浏览器预览模式不检查更新' }),
      downloadUpdate: async () => ({ skipped: true }),
      installUpdate: async () => true,
      onUpdateEvent: () => () => undefined,
      onBeforeClose: () => () => undefined,
      confirmClose: async () => true,
    },
    store: {
      get: async (key) => {
        if (key === 'settings') return sanitizeSettings(loadState('settings', DEFAULT_SETTINGS))
        if (key === 'workspace') return loadState('workspace', null)
        if (key === 'editorRecoveryDrafts') return loadState('editorRecoveryDrafts', [])
        return null
      },
      set: async (key, value) => saveState(key, value),
    },
    project: {
      openFolderDialog: async () => ({ rootPath: MOCK_PROJECT_ROOT, name: '我的第一个模组' }),
      openImageDialog: async () => `${MOCK_PROJECT_ROOT}\\units\\tank\\tank.png`,
      saveText: async () => ({ ok: false, message: '模拟环境：无法保存' }),
      registerRoots: async () => undefined,
      readDir: async (_root, dirPath) => listDir(dirPath),
      searchFiles: async (_root, query, showHidden) => searchFiles(query, showHidden),
      stat: async (_root, filePath) => statFile(filePath),
      readFile: async (_root, filePath) => readFile(filePath),
      readFileBytes: async (_root, filePath) => readFileBytes(filePath),
      writeFile: async (_root, filePath, content, opts) => {
        writeFile(filePath, content, opts)
      },
      writeAnchor: async (_root, filePath, content, expectedContent) => writeAnchor(filePath, content, expectedContent),
      createFile: async (_root, dirPath, name) => createInDir(dirPath, name, { kind: 'file', content: '', hasBom: false }),
      createFolder: async (_root, dirPath, name) => createInDir(dirPath, name, { kind: 'dir', children: {} }),
      rename: async (_root, oldPath, newPath) => {
        const parts = relToRoot(oldPath)
        const dir = findNode(tree, parts.slice(0, -1))
        if (!dir || dir.kind !== 'dir') throw new Error('找不到要重命名的项目')
        const node = dir.children[parts[parts.length - 1]]
        if (!node) throw new Error('找不到要重命名的项目')
        // 与真实桥一致：目标已存在时拒绝（纯大小写改名除外——Windows 大小写不敏感，
        // 目标就是自身；模拟大小写不敏感判定：仅名字大小写不同视为同一文件）
        const newParts = relToRoot(newPath)
        const target = findNode(tree, newParts.slice(0, -1))
        if (!target || target.kind !== 'dir') throw new Error('重命名目标目录不存在')
        const newName = newParts[newParts.length - 1]
        const existing = target.children[newName]
        if (existing && !(existing === node && oldPath.toLowerCase() === newPath.toLowerCase())) {
          throw new Error('已存在同名文件，不会覆盖')
        }
        delete dir.children[parts[parts.length - 1]]
        target.children[newName] = node
      },
      delete: async (_root, targetPath) => {
        const parts = relToRoot(targetPath)
        const dir = findNode(tree, parts.slice(0, -1))
        if (!dir || dir.kind !== 'dir') throw new Error('找不到要删除的项目')
        delete dir.children[parts[parts.length - 1]]
      },
      readImageAsDataUrl: async (_root, imagePath) => {
        const node = findNode(tree, relToRoot(imagePath))
        if (!node || node.kind !== 'file') throw new Error('图片不存在：' + imagePath)
        const ext = imagePath.split('.').pop()?.toLowerCase()
        if (!['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'].includes(ext ?? '')) throw new Error('不是受支持的图片文件：' + imagePath)
        return MOCK_IMAGE_DATA_URL
      },
      readAudioAsDataUrl: async (_root, _audioPath) => 'data:audio/ogg;base64,T2dnUw==',
    },
    game: {
      detect: async () => ({ found: false, gamePath: null, units: [], mods: [] }),
      importSample: async () => ({ rootPath: 'C:\\mock\\official-units', units: 0, files: 0 }),
      importMod: async () => ({ rootPath: 'C:\\mock\\game-mod', files: 0 }),
      launch: async () => ({ ok: false, message: '模拟环境：未安装游戏' }),
      status: async () => null,
      readLog: async () => null,
      setAutoCollect: async () => null,
      setVoiceAdvisor: async (enabled) => ({ enabled, running: false }),
      onEvent: () => () => undefined,
      openDir: async () => ({ ok: false, message: '模拟环境：无法打开目录' }),
      preflight: async () => ({ ok: true, issues: [] }),
      readAssetImage: async () => {
        throw new Error('模拟环境：无游戏资产')
      },
    },
    mod: {
      create: async () => ({ files: ['mod-info.txt', 'units/'] }),
      createProject: async () => { throw new Error('请在桌面应用中选择保存位置并创建模组') },
      chooseMusic: async () => [],
      import: async (_kind) => null,
      discardImport: async () => ({ ok: true }),
      createUnit: async () => ({ path: 'units/mock-unit/mock-unit.ini' }),
      pack: async () => ({ canceled: true }),
      // M35 F3：模拟环境无游戏目录，返回未配置提示（与主进程返回结构一致）
      packAndDeploy: async () => ({ ok: false, message: '模拟环境：未配置游戏安装目录' }),
      check: async () => ({ issues: [], unitCount: 0, fileCount: 0 }),
      readModInfo: async () => ({ title: '我的模组', musicFiles: [], musicExclusive: false, mapsFiles: [], mapsExtra: false }),
      writeModInfo: async () => ({ ok: true }),
      scanResources: async (_rootPath, options) => {
        const resourceFiles = [
          'units/tank/tank.ini', 'units/tank/tank.png', 'units/tank/tank_wreck.png', 'units/rifle/rifle.ini', 'units/rifle/rifle.png', 'music/bgm.ogg',
          'maps/test.tmx', 'maps/demo.tmx', 'maps/external.tmx', 'maps/tiles.tsx', 'maps/tiles.png',
        ]
        const contents = options?.includeText
          ? Object.fromEntries(files.filter((entry) => /\\.(ini|template)$/i.test(entry.path)).map((entry) => [entry.path.replace(`${MOCK_PROJECT_ROOT}\\`, '').replace(/\\\\/g, '/'), entry.content]))
          : undefined
        return { files: resourceFiles, unitNames: ['重型坦克', '步枪兵', '侦察车'], ...(contents ? { contents } : {}) }
      },
      scanUnits: async () => [
        { path: 'units/tank/tank.ini', name: '重型坦克', description: '重甲主力', image: 'tank.png', modified: Date.now() },
        { path: 'units/rifle/rifle.ini', name: '步枪兵', description: '基础步兵', image: 'rifle.png', modified: Date.now() },
      ],
      optimizeScan: async () => [],
      optimizeApply: async () => ({ done: 0, failed: 0 }),
      globalOp: async () => ({ files: 0, changed: 0, skipped: 0 }),
      listTemplates: async () => [
        { key: 'mock-tank', name: '基础模板-坦克-陆军模板', nameEn: 'Base-Template(Tank)LAND', actions: [{ label: '名称', key: 'name', section: 'core', tag: 'name-core', type: 'input' }], defaults: { 'name-core': '基础坦克' } },
      ],
      createUnitFromTemplate: async () => ({ path: 'units/mock-unit/mock-unit.ini' }),
      copyUnit: async (params) => {
        // 模拟环境：与主进程 copyUnit 对齐的轻量校验（预览用途，不做真实文件操作）
        if (!params || typeof params !== 'object') throw new Error('复制参数错误')
        if (!params.sourceRoot || !params.targetRoot || !params.sourceFilePath || !params.targetName) throw new Error('复制参数不完整')
        if (!/\.(ini|template)$/i.test(params.sourceFilePath)) throw new Error('只能复制 .ini / .template 单位文件')
        const safeName = params.targetName.trim().replace(/[\\/:*?"<>|]/g, '-') || 'unit'
        const folder = (params.targetFolder ?? '').replace(/^\/+|\/+$/g, '')
        return { path: folder ? `${folder}/${safeName}/${safeName}.ini` : `${safeName}/${safeName}.ini` }
      },
      saveFileAsTemplate: async () => ({ key: 'mock-template' }),
      importTemplate: async () => null,
      deleteUserTemplate: async () => ({ ok: false, message: '模拟环境：无法删除模板' }),
      listUserTemplateKeys: async () => [],
      translationRepairScan: async (_rootPath: string): Promise<TranslationRepairScanResult> => {
        const previews: TranslationRepairScanResult['files'] = []
        const candidates = files.filter((entry) => /\.(ini|template)$/i.test(entry.path))
        let skipped = 0
        for (const entry of candidates) {
          const node = findNode(tree, relToRoot(entry.path))
          if (!node || node.kind !== 'file') { skipped++; continue }
          const repaired = repairIniContent(node.content, MOCK_REPAIR_DICT)
          if (repaired.changes.length === 0) continue
          const rel = entry.path.replace(MOCK_PROJECT_ROOT + '\\', '').replace(/\\/g, '/')
          previews.push({ path: rel, digest: mockDigest(node.content), changeCount: repaired.changes.length, changes: repaired.changes })
        }
        return { files: previews, scanned: candidates.length, skipped, truncated: false }
      },
      translationRepairApply: async (_rootPath: string, selections: Array<{ path: string; digest: string }>): Promise<TranslationRepairApplyResult> => {
        let done = 0
        let skipped = 0
        let failed = 0
        const changedPaths: string[] = []
        for (const selection of selections) {
          const spec = files.find((entry) => entry.path.replace(MOCK_PROJECT_ROOT + '\\', '').replace(/\\/g, '/') === selection.path)
          if (!spec) { skipped++; continue }
          const node = findNode(tree, relToRoot(spec.path))
          if (!node || node.kind !== 'file' || mockDigest(node.content) !== selection.digest) { skipped++; continue }
          const repaired = repairIniContent(node.content, MOCK_REPAIR_DICT)
          if (repaired.changes.length === 0) { skipped++; continue }
          try {
            writeFile(spec.path, repaired.content, { hasBom: node.hasBom })
            done++
            changedPaths.push(selection.path)
          } catch {
            failed++
          }
        }
        return { done, skipped, failed, changedPaths }
      },
    },
    git: {
    info: async () => ({
      available: true,
      isRepo: true,
      branch: mockGit.branch,
      ahead: mockGit.commits.length > 1 ? 1 : 0,
      behind: 0,
      changedCount: mockGit.changes.length,
      branches: [...mockGit.branches],
      hasIdentity: true,
      hasCommits: mockGit.commits.length > 0,
    }),
    log: async (_rootPath: string, limit?: number) => mockGit.commits.slice(0, Math.min(Math.max(limit ?? 40, 1), 200)),
    status: async () => mockGit.changes.map((c) => ({ status: c.untracked ? '??' : c.kind, path: c.path })),
    statusDetailed: async () => mockGit.changes.map((c) => (
      c.untracked && !c.staged
        ? { staged: '', unstaged: '', untracked: true, path: c.path }
        : c.staged
          ? { staged: stagedKindOf(c), unstaged: '', untracked: false, path: c.path }
          : { staged: '', unstaged: c.kind, untracked: false, path: c.path }
    )),
    numstat: async () => ({
      unstaged: mockGit.changes.filter((c) => !c.staged && !c.untracked).map((c) => ({ path: c.path, add: c.add, del: c.del })),
      staged: mockGit.changes.filter((c) => c.staged && !c.untracked).map((c) => ({ path: c.path, add: c.add, del: c.del })),
    }),
    conflicts: async () => [],
    diff: async (_rootPath: string, _a: string, _b: string, file?: string) => {
      const target = file ?? 'ini/rifle.ini'
      return [
        `diff --git a/${target} b/${target}`,
        `--- a/${target}`,
        `+++ b/${target}`,
        '@@ -12,7 +12,9 @@',
        ' [core]',
        '   name: 模拟文件',
        '+hp: 850',
        '+armor: 12',
        '-hp: 700',
        ' speed: 45',
      ].join('\n')
    },
    restore: async () => ({ ok: false, message: '模拟环境：历史回滚不支持' }),
    stage: async (_rootPath: string, paths: string[]) => {
      for (const c of mockGit.changes) if (paths.includes(c.path)) c.staged = true
      return mockOk
    },
    stageAll: async () => {
      for (const c of mockGit.changes) c.staged = true
      return mockOk
    },
    unstage: async (_rootPath: string, paths: string[]) => {
      for (const c of mockGit.changes) if (paths.includes(c.path)) c.staged = false
      return mockOk
    },
    discard: async (_rootPath: string, file: string) => {
      mockGit.changes = mockGit.changes.filter((c) => c.path !== file)
      return mockOk
    },
    commit: async (_rootPath: string, message: string) => {
      const committed = mockGit.changes.filter((c) => c.staged)
      if (committed.length === 0) return { ok: false, message: '模拟环境：暂存区为空' }
      mockGit.changes = mockGit.changes.filter((c) => !c.staged)
      const hash = `${String(gitSeq++).padStart(4, '0')}fe${Math.floor(Math.random() * 0xffff).toString(16).padStart(4, '0')}`.padEnd(40, 'a')
      mockGit.commits.unshift({ hash, short: hash.slice(0, 7), author: '猫猫', at: Math.floor(Date.now() / 1000), subject: message.slice(0, 60) || '（无描述）' })
      return { ok: true, hash }
    },
    checkout: async (_rootPath: string, branch: string) => {
      if (!mockGit.branches.includes(branch)) return { ok: false, message: `分支不存在：${branch}` }
      mockGit.branch = branch
      return mockOk
    },
    createBranch: async (_rootPath: string, branch: string, checkout?: boolean) => {
      if (mockGit.branches.includes(branch)) return { ok: false, message: `分支已存在：${branch}` }
      mockGit.branches.push(branch)
      if (checkout) mockGit.branch = branch
      return mockOk
    },
    deleteBranch: async (_rootPath: string, branch: string) => {
      if (mockGit.branch === branch) return { ok: false, message: '不能删除当前所在的分支' }
      mockGit.branches = mockGit.branches.filter((b) => b !== branch)
      return mockOk
    },
    init: async () => mockOk,
    configGet: async (_rootPath: string, key: string) => (key === 'user.name' ? '猫猫' : 'mao@example.com'),
    configSet: async () => mockOk,
  },
  ai: {
      check: async () => ({ ok: false, message: '浏览器预览不连接 New API，请在桌面端测试' }),
      keyStatus: async () => ({ available: false, configured: false, baseUrl: '' }),
      saveKey: async () => { throw new Error('请在桌面应用中设置 New API Key') },
      deleteKey: async () => undefined,
      approve: async () => true,
      streamAbort: async (requestId) => {
        const run = mockAiRun
        if (!run || (requestId && requestId !== run.requestId)) return { aborted: false }
        // 重复停止请求只确认同一个运行，不能再次触发任何终态事件。
        if (run.cancelled) return { aborted: true, requestId: run.requestId }
        run.cancelled = true
        run.wake?.()
        run.wake = undefined
        return { aborted: true, requestId: run.requestId }
      },
      historyList: async () => [],
      historyRestore: async () => ({ ok: true }),
      feedbackLint: async () => true,
      stream: async (params, _projectRoot) => {
        // 浏览器预览模式：模拟流式回复，便于界面联调。
        const requestId = params.requestId ?? `mock-ai-${Date.now()}-${Math.random().toString(36).slice(2)}`
        const run: MockAiRun = { requestId, cancelled: false }
        mockAiRun = run
        const reply = '这是浏览器预览模式的模拟回复，未调用社区模型。'
        const chars = [...reply]
        try {
          for (let i = 0; i < chars.length; i += 3) {
            if (run.cancelled) return { requestId, outcome: 'stopped' as const }
            mockAiListeners.forEach((listener) => listener({
              type: 'delta',
              text: chars.slice(i, i + 3).join(''),
              requestId,
            }))
            await new Promise<void>((resolve) => {
              const timer = setTimeout(() => {
                if (run.wake === wake) run.wake = undefined
                resolve()
              }, 20)
              const wake = () => {
                clearTimeout(timer)
                resolve()
              }
              run.wake = wake
              if (run.cancelled) wake()
            })
          }
          if (run.cancelled) return { requestId, outcome: 'stopped' as const }
          mockAiListeners.forEach((listener) => listener({ type: 'done', fullText: reply, requestId }))
          return { requestId, outcome: 'completed' as const }
        } finally {
          if (mockAiRun === run) mockAiRun = null
          run.wake = undefined
        }
      },
      onAiEvent: (callback) => {
        mockAiListeners.add(callback)
        return () => mockAiListeners.delete(callback)
      },
    },
    // 浏览器预览：无主进程 safeStorage，登录/注册表单可见但都只给出明确错误
    auth: {
      status: async () => ({ state: 'signed-out' as const }),
      login: async () => {
        throw new Error('云仓库登录仅支持桌面端')
      },
      register: async () => {
        throw new Error('云仓库注册仅支持桌面端')
      },
      requestEmailVerification: async () => {
        throw new Error('云仓库注册仅支持桌面端')
      },
      logout: async () => ({ state: 'signed-out' as const }),
    },
  }
}
