/**
 * IPC 注册层测试（第一线 ②：补核心链路测试——IPC 通道注册与处理器安全边界）。
 * electron/ipc.ts 与 electron 运行时解耦：用假 ipc/假依赖直接调用各域注册函数。
 * 覆盖：通道完整性、store 保留键/大小上限、fs 路径安全、信任锚登记、
 * AI 审批/中止/流守卫、历史恢复、对话框流程。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createStore } from '../electron/store'
import { createKnowledgePack } from '../electron/knowledgePack'
import { initAiHistory, getHistory } from '../electron/aiHistory'
import { normalizePath } from '../electron/paths'
import { createSecureCredentials, DEEPSEEK_CREDENTIAL_KEY } from '../electron/secureCredentials'
import {
  createFeedbackChannel,
  ENGINE_DLC_ENABLED_KEY,
  PLUGIN_DIRS_KEY,
  createIpcContext,
  registerAiIpc,
  registerAppIpc,
  registerCommunityAuthIpc,
  registerCommunityIpc,
  registerDialogIpc,
  registerEngineDlcIpc,
  registerFsIpc,
  registerCloudbagIpc,
  registerGameIpc,
  registerGitIpc,
  registerKnowledgeIpc,
  registerModIpc,
  registerPluginIpc,
  registerStoreIpc,
  registerIpc,
  registerMediaFromSettings,
  restoreMediaAllowlist,
  restoreProjectRoots,
  type IpcContext,
  type RegisterHandler,
} from '../electron/ipc'
import { assertReadBytesWithinCap, MAX_TEXT_FILE_SIZE } from '../electron/fsIpc'
import { GameVoiceAdvisor } from '../electron/gameVoiceAdvisor'
import type { AiApprovalResponse } from '../src/types/ai'

/** 假 ipc：把通道名 → 处理器记录进 Map */
function createFakeIpc(): { channels: Map<string, (...args: never[]) => unknown>; ipc: RegisterHandler } {
  const channels = new Map<string, (...args: never[]) => unknown>()
  const ipc: RegisterHandler = (channel, handler) => {
    channels.set(channel, handler)
  }
  return { channels, ipc }
}

/** 调用已注册的处理器（event 用 undefined 占位；返回 Promise 结果） */
async function invoke<T>(channels: Map<string, (...args: never[]) => unknown>, channel: string, ...args: unknown[]): Promise<T> {
  const h = channels.get(channel)
  if (!h) throw new Error(`通道未注册：${channel}`)
  return (h as (...a: unknown[]) => unknown)(undefined, ...args) as Promise<T>
}

/** 调用需要真实 event 对象的处理器（如 ai:stream 解构 event.sender） */
async function invokeWithEvent<T>(
  channels: Map<string, (...args: never[]) => unknown>,
  channel: string,
  event: unknown,
  ...args: unknown[]
): Promise<T> {
  const h = channels.get(channel)
  if (!h) throw new Error(`通道未注册：${channel}`)
  return (h as (...a: unknown[]) => unknown)(event, ...args) as Promise<T>
}

const TINY_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

let tmp: string
let ctx: IpcContext
let cleanup: () => Promise<void>

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ra-ipc-'))
  const store = createStore(path.join(tmp, 'state.json'))
  initAiHistory(path.join(tmp, 'ai-history.json'))
  ctx = createIpcContext({
    store,
    knowledgePack: createKnowledgePack(path.join(tmp, 'kp'), path.join(tmp, 'builtin')),
    dialog: {
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      showSaveDialog: async () => ({ canceled: true, filePath: '' }),
      showMessageBox: async () => ({ response: 0, checkboxChecked: false }),
    },
    shell: { trashItem: async () => undefined, openPath: async () => '' },
    app: { getVersion: () => '0.0.0-test', getPath: (n) => (n === 'userData' ? tmp : tmp) },
    updater: {
      checkForUpdates: async () => undefined,
      downloadUpdate: async () => undefined,
      quitAndInstall: () => undefined,
      isPackaged: () => false,
    },
    windows: { getAllWindows: () => [] },
  })
  await store.ready()
  cleanup = async () => {
    // 先把防抖窗口内的最后写入落盘并等待完成，再删临时目录
    //（不等待的话 rename 会与 rm 竞争：ENOENT 噪声 / ENOTEMPTY 导致 rmdir 失败）
    await store.flush().catch(() => undefined)
    await getHistory().flush().catch(() => undefined)
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined)
  }
})

afterEach(async () => {
  await cleanup()
})

describe('IPC 通道完整性', () => {
  it('registerIpc 组合函数不重复注册通道（真实 ipcMain.handle 对重复注册会抛错）', () => {
    const seen = new Set<string>()
    const strictIpc: RegisterHandler = (channel) => {
      if (seen.has(channel)) throw new Error(`重复注册通道：${channel}`)
      seen.add(channel)
    }
    expect(() => registerIpc(ctx, strictIpc)).not.toThrow()
  })

  it('十四个域注册函数覆盖全部通道（当前 116 个），无遗漏无重复', () => {
    const { channels, ipc } = createFakeIpc()
    registerStoreIpc(ctx, ipc)
    registerCommunityIpc(ctx, ipc)
    registerCommunityAuthIpc(ctx, ipc)
    registerKnowledgeIpc(ctx, ipc)
    registerGitIpc(ctx, ipc)
    registerDialogIpc(ctx, ipc)
    registerPluginIpc(ctx, ipc)
    registerFsIpc(ctx, ipc)
    registerModIpc(ctx, ipc)
    registerGameIpc(ctx, ipc)
    registerCloudbagIpc(ctx, ipc)
    registerAppIpc(ctx, ipc)
    registerAiIpc(ctx, ipc)
    registerEngineDlcIpc(ctx, ipc)

    const expected = [
      // store + 受限社区代理 + 主进程账号登录/注册
      'store:get', 'store:set', 'community:request',
      'auth:status', 'auth:login', 'auth:register', 'auth:request-email-verification', 'auth:logout',
      // knowledge
      'knowledge:readDataFile', 'knowledge:info', 'knowledge:checkUpdate', 'knowledge:update', 'knowledge:rollback',
      // git（feat/git-visual-center：+写操作通道）
      'git:info', 'git:log', 'git:status', 'git:conflicts', 'git:diff', 'git:restore',
      'git:statusDetailed', 'git:numstat', 'git:stage', 'git:stageAll', 'git:unstage', 'git:discard', 'git:commit',
      'git:checkout', 'git:createBranch', 'git:deleteBranch', 'git:init', 'git:configGet', 'git:configSet',
      // dialog + project
      'dialog:openFolder', 'dialog:openImage', 'dialog:saveText', 'project:registerRoots', 'plugin:importLocal', 'plugin:forgetLocal', 'plugin:readResource',
      // fs + media
      'fs:readDir', 'project:searchFiles', 'fs:readFile', 'fs:readFileBytes', 'fs:stat', 'fs:writeFile', 'fs:writeAnchor', 'fs:createFile', 'fs:createFolder', 'fs:rename', 'fs:delete',
      'image:readAsDataUrl', 'media:readAsDataUrl',
      // mod + template
      'mod:create', 'mod:createUnit', 'mod:listTemplates', 'mod:saveFileAsTemplate', 'mod:createUnitFromTemplate',
      'mod:pack', 'mod:packAndDeploy', 'mod:check', 'mod:readModInfo', 'mod:writeModInfo', 'mod:scanResources', 'mod:scanUnits', 'mod:copyUnit',
      'mod:optimizeScan', 'mod:optimizeApply', 'mod:globalOp', 'mod:chooseMusic', 'mod:import', 'mod:discardImport',
      'mod:translationRepairScan', 'mod:translationRepairApply',
      'template:import', 'template:deleteUser', 'template:listUserKeys',
      // game
      'game:detect', 'game:importSample', 'game:importMod', 'game:launch', 'game:status', 'game:readLog', 'game:autoCollect', 'game:voiceAdvisor', 'game:openDir', 'game:preflight', 'game:readAssetImage',
      // cloudbag（云书包恢复：拉取覆盖 / 冲突放弃本地改动）
      'cloudbag:restore', 'cloudbag:saveRwmod', 'cloudbag:readWavForUpload', 'cloudbag:snapshot', 'cloudbag:watch',
      // app
      'app:info', 'app:flush-done', 'app:checkUpdate', 'app:downloadUpdate', 'app:installUpdate',
      // ai
      'ai:check', 'ai:credential:save', 'ai:credential:status', 'ai:credential:clear', 'ai:info', 'ai:approval:respond', 'ai:stream:abort', 'ai:history:list', 'ai:history:restore', 'ai:stream', 'ai:feedback',
      // M42 引擎渲染 DLC（宿主只提供插座，引擎由用户自备放进指定目录）
      'dlc:background', 'dlc:list', 'dlc:openDir', 'dlc:grant', 'dlc:render',
      // 0.2.2 常驻会话（炮塔拖动实时预览）
      'dlc:sessionOpen', 'dlc:sessionUpdate', 'dlc:sessionClose',
    ]
    expect([...channels.keys()].sort()).toEqual([...expected].sort())
    expect(channels.size).toBe(116)
    const combined = createFakeIpc()
    registerIpc(ctx, combined.ipc)
    expect([...combined.channels.keys()].sort()).toEqual([...expected].sort())
  })
})

describe('社区账号登录 IPC', () => {
  it('暴露状态/登录/注册/验证码/退出通道，认证服务不可用时拒绝', async () => {
    const { channels, ipc } = createFakeIpc()
    registerCommunityAuthIpc(ctx, ipc)
    await expect(invoke(channels, 'auth:status')).rejects.toThrow('云仓库账号认证不可用')

    const auth = {
      status: vi.fn(async () => ({ state: 'signed-out' as const })),
      login: vi.fn(async (username: string, _password: string) => ({ state: 'signed-in' as const, user: { id: 1, username } })),
      register: vi.fn(async (input: { username: string; password: string }) => ({ state: 'signed-in' as const, user: { id: 2, username: input.username } })),
      requestEmailVerification: vi.fn(async () => undefined),
      logout: vi.fn(async () => ({ state: 'signed-out' as const })),
      withCredential: vi.fn(),
      invalidate: vi.fn(),
      invalidateIfCredential: vi.fn(async () => false),
    }
    ctx.communityAuth = auth
    await expect(invoke(channels, 'auth:status')).resolves.toEqual({ state: 'signed-out' })
    await expect(invoke(channels, 'auth:login', 'alice', 'pw-not-a-real-credential')).resolves.toMatchObject({ user: { username: 'alice' } })
    await invoke(channels, 'auth:logout')
    expect(auth.status).toHaveBeenCalledTimes(1)
    expect(auth.login).toHaveBeenCalledWith('alice', 'pw-not-a-real-credential')
    expect(auth.logout).toHaveBeenCalledTimes(1)
  })
})

describe('社区请求代理', () => {
  it('只读取受信任云仓库的规范头像 URL，并拒绝写入、任意主机和路径', async () => {
    const { channels, ipc } = createFakeIpc()
    registerCommunityIpc(ctx, ipc)
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ success: true }), { status: 200, headers: { 'content-type': 'application/json' } }))
    vi.stubGlobal('fetch', fetcher)
    const trusted = 'https://xn--gmqtc392bzw0a.xn--6qq986b3xl'
    const objectKey = `${'a'.repeat(48)}.png`
    await expect(invoke<{ status: number }>(channels, 'community:request', { url: `${trusted}/api/avatar/${objectKey}`, method: 'GET' })).resolves.toMatchObject({ status: 200 })
    expect(fetcher).toHaveBeenCalledTimes(1)
    await expect(invoke(channels, 'community:request', { url: `${trusted}/api/avatar/${objectKey}`, method: 'POST' })).rejects.toThrow('只允许读取')
    await expect(invoke(channels, 'community:request', { url: `${trusted}/api/avatar`, method: 'POST' })).rejects.toThrow('路径不允许')
    await expect(invoke(channels, 'community:request', { url: 'https://example.com/api/avatar', method: 'POST' })).rejects.toThrow('不受信任')
    await expect(invoke(channels, 'community:request', { url: `${trusted}/api/avatar/not-an-object.png`, method: 'GET' })).rejects.toThrow('路径不允许')
    await expect(invoke(channels, 'community:request', { url: `${trusted}/api/avatar/../../secrets`, method: 'GET' })).rejects.toThrow('路径不允许')
    vi.unstubAllGlobals()
  })

  it('头像认证读取返回图片二进制并注入主进程 Bearer', async () => {
    const { channels, ipc } = createFakeIpc()
    registerCommunityIpc(ctx, ipc)
    const injected = 'sk-avatar-secret'
    ctx.communityAuth = {
      withCredential: async (apply: (secret: string) => unknown) => apply(injected),
    } as never
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${injected}`)
      return new Response(Uint8Array.from(Buffer.from(TINY_PNG, 'base64')), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      })
    })
    vi.stubGlobal('fetch', fetcher)
    const trusted = 'https://xn--gmqtc392bzw0a.xn--6qq986b3xl'
    const objectKey = `${'b'.repeat(48)}.png`
    const result = await invoke<{ status: number; headers: Record<string, string>; body: ArrayBuffer }>(channels, 'community:request', {
      url: `${trusted}/api/avatar/${objectKey}`,
      method: 'GET',
      authenticated: true,
    })
    expect(result.status).toBe(200)
    expect(result.headers['content-type']).toBe('image/png')
    expect(new Uint8Array(result.body).byteLength).toBeGreaterThan(0)
    vi.unstubAllGlobals()
  })

  it('认证意图由主进程注入 Bearer，renderer 提供的 Authorization 一律剥除', async () => {
    const { channels, ipc } = createFakeIpc()
    registerCommunityIpc(ctx, ipc)
    const injected = 'sk-main-process-secret'
    ctx.communityAuth = {
      withCredential: async (apply: (secret: string) => unknown) => apply(injected),
    } as never
    const seen: Array<{ headers: Headers; body: unknown }> = []
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ headers: new Headers(init?.headers), body: init?.body })
      return new Response(JSON.stringify({ success: true, data: null }), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    vi.stubGlobal('fetch', fetcher)
    const trusted = 'https://xn--gmqtc392bzw0a.xn--6qq986b3xl'

    // authenticated 请求：主进程注入自己的凭据
    await invoke(channels, 'community:request', {
      url: `${trusted}/api/me`,
      method: 'GET',
      authenticated: true,
    })
    expect(seen[0].headers.get('Authorization')).toBe('Bearer sk-main-process-secret')

    // renderer 伪造 Authorization 的请求：主进程剥除并注入受信凭据
    await invoke(channels, 'community:request', {
      url: `${trusted}/api/me`,
      method: 'GET',
      authenticated: true,
      headers: { authorization: 'Bearer sk-forged-by-renderer' },
    })
    expect(seen[1].headers.get('Authorization')).toBe('Bearer sk-main-process-secret')

    // 未登录（无凭据）时认证请求失败且不发出网络调用
    ctx.communityAuth = { withCredential: async () => null } as never
    await expect(invoke(channels, 'community:request', { url: `${trusted}/api/me`, method: 'GET', authenticated: true })).rejects.toThrow('云仓库登录已失效')
    expect(fetcher).toHaveBeenCalledTimes(2)
    await expect(invoke(channels, 'community:request', { url: `${trusted}/api/community/posts/1/resources`, method: 'POST', upload: null })).rejects.toThrow('云仓库附件参数无效')
    await expect(invoke(channels, 'community:request', { url: `${trusted}/api/community/posts/1/resources`, method: 'POST', upload: { name: 'x.zip', type: 'application/zip', bytes: 'not-an-array-buffer' } })).rejects.toThrow('云仓库附件超过 50 MiB 限制')
    const upload = { name: 'x.zip', type: 'application/zip', bytes: new ArrayBuffer(1) }
    await expect(invoke(channels, 'community:request', { url: `${trusted}/api/me`, method: 'POST', upload })).rejects.toThrow('附件只能上传到帖子资源接口')
    await expect(invoke(channels, 'community:request', { url: `${trusted}/api/community/posts/1/resources`, method: 'PUT', upload })).rejects.toThrow('附件只能上传到帖子资源接口')
    await expect(invoke(channels, 'community:request', { url: `${trusted}/api/community/posts/1/resources`, method: 'POST', body: '{}', upload })).rejects.toThrow('附件只能上传到帖子资源接口')
    vi.unstubAllGlobals()
  })

  it('社区接口按前缀族放行：族内新端点免发版，族外与相邻前缀一律拒绝', async () => {
    const { channels, ipc } = createFakeIpc()
    registerCommunityIpc(ctx, ipc)
    const fetcher = vi.fn(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }))
    vi.stubGlobal('fetch', fetcher)
    const trusted = 'https://xn--gmqtc392bzw0a.xn--6qq986b3xl'

    const allowed = [
      ['GET', '/api/community/moderation/posts'],
      ['PUT', '/api/community/moderation/posts/12/curation'],
      ['PUT', '/api/community/posts/12/comments/13/accept'],
      // 前缀族：社区服务以后新增的同族接口不再需要发桌面版
      ['GET', '/api/community/announcements'],
      ['POST', '/api/community/moderation/bulk-hide'],
      ['POST', '/api/auth/passkey/login'],
    ] as const
    for (const [method, pathname] of allowed) {
      await expect(invoke(channels, 'community:request', { url: `${trusted}${pathname}`, method })).resolves.toMatchObject({ status: 200 })
    }
    expect(fetcher).toHaveBeenCalledTimes(allowed.length)

    const rejected = [
      // 族外路径：网关控制台、AI 中继、未登记前缀
      '/api/user/self',
      '/api/token/',
      '/v1/chat/completions',
      '/api/status',
      // 相邻前缀：必须整段匹配，/api/communityx 不是 /api/community/
      '/api/communityx/posts',
      '/api/auth2/login',
      // 精确路径不允许追加段
      '/api/me/extra',
      '/health/deep',
    ]
    for (const pathname of rejected) {
      await expect(invoke(channels, 'community:request', { url: `${trusted}${pathname}`, method: 'GET' })).rejects.toThrow('路径不允许')
    }
    vi.unstubAllGlobals()
  })
})
describe('store 通道', () => {
  it('store:get/set 读写往返', async () => {
    const { channels, ipc } = createFakeIpc()
    registerStoreIpc(ctx, ipc)
    await invoke(channels, 'store:set', 'myKey', { a: 1 })
    expect(await invoke(channels, 'store:get', 'myKey')).toEqual({ a: 1 })
  })

  it('系统保留键拒绝渲染层读写', async () => {
    const { channels, ipc } = createFakeIpc()
    registerStoreIpc(ctx, ipc)
    await expect(invoke(channels, 'store:set', 'projectRoots', ['C:\\x'])).rejects.toThrow('不允许写入系统保留键')
    await expect(invoke(channels, 'store:set', 'mediaAllowlist', ['C:\\x'])).rejects.toThrow('不允许写入系统保留键')
    await expect(invoke(channels, 'store:set', 'communityAuthCredentialV1', 'ciphertext')).rejects.toThrow('不允许写入系统保留键')
    await expect(invoke(channels, 'store:get', 'communityAuthCredentialV1')).rejects.toThrow('不允许读取系统保留键')
    for (const key of [PLUGIN_DIRS_KEY, ENGINE_DLC_ENABLED_KEY]) {
      await expect(invoke(channels, 'store:get', key)).rejects.toThrow('不允许读取系统保留键')
      await expect(invoke(channels, 'store:set', key, {})).rejects.toThrow('不允许写入系统保留键')
    }
  })

  it('超限值拒绝写入（10MB 上限；workspace 键放宽 50MB）', async () => {
    const { channels, ipc } = createFakeIpc()
    registerStoreIpc(ctx, ipc)
    await expect(invoke(channels, 'store:set', 'settings', { big: 'x'.repeat(10 * 1024 * 1024 + 1) })).rejects.toThrow('写入的数据过大')
    // workspace 键 50MB 内放行
    await invoke(channels, 'store:set', 'workspace', { big: 'x'.repeat(20 * 1024 * 1024) })
    expect(await invoke(channels, 'store:get', 'workspace')).toHaveProperty('big')
  })
})

describe('fs 通道（路径安全边界）', () => {
  async function setupRooted(): Promise<Map<string, (...args: never[]) => unknown>> {
    const { channels, ipc } = createFakeIpc()
    registerFsIpc(ctx, ipc)
    // 登记项目根（等价于 dialog:openFolder 后的状态）
    ctx.roots.add(normalizePath(tmp))
    await fs.mkdir(path.join(tmp, 'units'))
    return channels
  }

  it('未登记的项目根拒绝访问', async () => {
    const { channels, ipc } = createFakeIpc()
    registerFsIpc(ctx, ipc)
    await expect(invoke(channels, 'fs:readDir', path.join(tmp, 'units'), path.join(tmp, 'units'))).rejects.toThrow('未登记的项目目录')
  })

  it('project:searchFiles：递归命中文件，且未登记根/类型参数拒绝', async () => {
    const { channels, ipc } = createFakeIpc()
    registerFsIpc(ctx, ipc)
    ctx.roots.add(normalizePath(tmp))
    await fs.mkdir(path.join(tmp, 'units', 'tank'), { recursive: true })
    await fs.writeFile(path.join(tmp, 'units', 'tank', 'HeavyTank.ini'), 'x', 'utf8')
    const result = await invoke<{ entries: Array<{ relativePath: string }>; truncated: boolean }>(channels, 'project:searchFiles', tmp, 'heavytank', false)
    expect(result.entries.map((entry) => entry.relativePath)).toEqual(['units/tank/HeavyTank.ini'])
    expect(result.truncated).toBe(false)
    await expect(invoke(channels, 'project:searchFiles', path.join(tmp, 'other'), 'x', false)).rejects.toThrow('未登记的项目目录')
    await expect(invoke(channels, 'project:searchFiles', tmp, 123, false)).rejects.toThrow('搜索关键词无效')
  })

  it('mod:translationRepairScan：参数校验和未登记根拒绝', async () => {
    const { channels, ipc } = createFakeIpc()
    registerModIpc(ctx, ipc)
    await expect(invoke(channels, 'mod:translationRepairScan')).rejects.toThrow('项目目录为空')
    await expect(invoke(channels, 'mod:translationRepairScan', 123)).rejects.toThrow('项目目录为空')
    await expect(invoke(channels, 'mod:translationRepairScan', path.join(tmp, 'other'))).rejects.toThrow('未登记的项目目录')
  })

  it('mod:translationRepairApply：参数校验和互斥', async () => {
    const { channels, ipc } = createFakeIpc()
    registerModIpc(ctx, ipc)
    ctx.roots.add(normalizePath(tmp))
    await expect(invoke(channels, 'mod:translationRepairApply')).rejects.toThrow('项目目录为空')
    await expect(invoke(channels, 'mod:translationRepairApply', tmp, 'not-array')).rejects.toThrow('修复选择无效')
    ctx.packing.active = true
    await expect(invoke(channels, 'mod:translationRepairApply', tmp, [])).rejects.toThrow('已有打包')
    ctx.packing.active = false
  })

  it('越界路径拒绝（.. 穿越与根外绝对路径）', async () => {
    const channels = await setupRooted()
    const outside = path.join(os.tmpdir(), 'ra-outside-' + Date.now())
    await expect(invoke(channels, 'fs:readFile', tmp, outside)).rejects.toThrow('超出项目目录范围')
    await expect(invoke(channels, 'fs:readFile', tmp, path.join(tmp, '..', '..', 'Windows', 'win.ini'))).rejects.toThrow()
  })

  it('readDir/readFile/stat/writeFile 全流程（含 BOM 写入）', async () => {
    const channels = await setupRooted()
    await invoke(channels, 'fs:writeFile', tmp, path.join(tmp, 'units', 'a.txt'), '你好', { hasBom: true })
    const read = await invoke<{ content: string; hasBom: boolean }>(channels, 'fs:readFile', tmp, path.join(tmp, 'units', 'a.txt'))
    expect(read.content).toBe('你好')
    expect(read.hasBom).toBe(true)
    const st = await invoke<{ size: number }>(channels, 'fs:stat', tmp, path.join(tmp, 'units', 'a.txt'))
    expect(st.size).toBeGreaterThan(0)
    const dir = await invoke<Array<{ name: string }>>(channels, 'fs:readDir', tmp, path.join(tmp, 'units'))
    expect(dir.map((e) => e.name)).toContain('a.txt')
  })

  it('createFile 非法名（保留名 CON）与已存在拒绝', async () => {
    const channels = await setupRooted()
    await expect(invoke(channels, 'fs:createFile', tmp, path.join(tmp, 'units'), 'CON')).rejects.toThrow('系统保留名')
    await expect(invoke(channels, 'fs:createFile', tmp, path.join(tmp, 'units'), 'a<b')).rejects.toThrow('非法字符')
    await invoke(channels, 'fs:createFile', tmp, path.join(tmp, 'units'), 'b.txt')
    await expect(invoke(channels, 'fs:createFile', tmp, path.join(tmp, 'units'), 'b.txt')).rejects.toThrow('已存在同名文件')
  })

  it('rename 目标已存在拒绝；createFolder 后 rename 成功', async () => {
    const channels = await setupRooted()
    await invoke(channels, 'fs:createFile', tmp, path.join(tmp, 'units'), 'x.txt')
    await invoke(channels, 'fs:createFile', tmp, path.join(tmp, 'units'), 'y.txt')
    await expect(invoke(channels, 'fs:rename', tmp, path.join(tmp, 'units', 'x.txt'), path.join(tmp, 'units', 'y.txt'))).rejects.toThrow('已存在同名')
    await invoke(channels, 'fs:createFolder', tmp, tmp, '新目录')
    await invoke(channels, 'fs:rename', tmp, path.join(tmp, 'units', 'x.txt'), path.join(tmp, '新目录', 'x.txt'))
    expect(await fs.stat(path.join(tmp, '新目录', 'x.txt'))).toBeTruthy()
  })

  it('delete 走回收站（shell.trashItem 被调用）', async () => {
    const trash = vi.fn(async () => undefined)
    ctx.shell = { trashItem: trash, openPath: async () => '' }
    const { channels, ipc } = createFakeIpc()
    registerFsIpc(ctx, ipc)
    ctx.roots.add(normalizePath(tmp))
    const file = path.join(tmp, 'del.txt')
    await fs.writeFile(file, 'x', 'utf8')
    await invoke(channels, 'fs:delete', tmp, file)
    expect(trash).toHaveBeenCalledWith(file)
  })

  it('fs:readFileBytes 读取上限在 stat 与 read 后双重校验（stat/read 膨胀不经 IPC 带出）', () => {
    expect(() => assertReadBytesWithinCap(MAX_TEXT_FILE_SIZE)).not.toThrow()
    expect(() => assertReadBytesWithinCap(MAX_TEXT_FILE_SIZE + 1)).toThrow('64MB')
  })

  it('fs:readFileBytes：返回原始字节（非法 UTF-8 序列不被解码改写），守卫与 readFile 相同', async () => {
    const channels = await setupRooted()
    const raw = Uint8Array.from([0x41, 0xf0, 0x9f, 0x98]) // 'A' + 截断的 4 字节序列
    const file = path.join(tmp, 'units', 'raw.txt')
    await fs.writeFile(file, raw)
    const result = await invoke<{ bytes: ArrayBuffer; size: number }>(channels, 'fs:readFileBytes', tmp, file)
    expect([...new Uint8Array(result.bytes)]).toEqual([0x41, 0xf0, 0x9f, 0x98])
    expect(result.size).toBe(4)
    const outside = path.join(os.tmpdir(), 'ra-outside-' + Date.now())
    await expect(invoke(channels, 'fs:readFileBytes', tmp, outside)).rejects.toThrow('超出项目目录范围')
  })

  it('fs:writeAnchor：CAS 命中写入、内容已变拒绝，且只允许 .ohmytx/cloud.json', async () => {
    const channels = await setupRooted()
    const anchorPath = path.join(tmp, '.ohmytx', 'cloud.json')
    const first = await invoke<{ written: boolean }>(channels, 'fs:writeAnchor', tmp, anchorPath, '{"baselineSeq":2}', null)
    expect(first.written).toBe(true)
    // 快照仍一致 → 迁移写入成功
    const cas = await invoke<{ written: boolean }>(channels, 'fs:writeAnchor', tmp, anchorPath, '{"baselineSeq":2,"baselineTreeDigest":"m2"}', '{"baselineSeq":2}')
    expect(cas.written).toBe(true)
    // 期望内容过期（同期 push 已推进到 #3）→ 拒绝且不改盘
    const stale = await invoke<{ written: boolean }>(channels, 'fs:writeAnchor', tmp, anchorPath, '{"baselineSeq":2}', '{"baselineSeq":2}')
    expect(stale.written).toBe(false)
    expect(JSON.parse(await fs.readFile(anchorPath, 'utf8'))).toMatchObject({ baselineSeq: 2, baselineTreeDigest: 'm2' })
    await expect(invoke(channels, 'fs:writeAnchor', tmp, path.join(tmp, '.ohmytx', 'other.json'), '{}', null)).rejects.toThrow('只允许')
  })

  it('fs:writeAnchor：并发下 CAS 绝不用旧基线覆盖新基线（最终保持 push 的 #3）', async () => {
    const channels = await setupRooted()
    const anchorPath = path.join(tmp, '.ohmytx', 'cloud.json')
    await invoke(channels, 'fs:writeAnchor', tmp, anchorPath, '{"baselineSeq":2}', null)
    // 同期 push（无条件写 #3）与迁移 CAS（期望 #2）同时发出：串行队列使两者不交错。
    // 迁移先拿到队列 → 先写 #2 摘要、随后 push 写 #3；push 先到 → 迁移 CAS 读到 #3 拒绝。
    // 两种交错下最终锚点都必须是 #3，绝不能被迁移覆盖回 #2。
    const pushWrite = invoke<{ written: boolean }>(channels, 'fs:writeAnchor', tmp, anchorPath, '{"baselineSeq":3}', null)
    const migration = invoke<{ written: boolean }>(channels, 'fs:writeAnchor', tmp, anchorPath, '{"baselineSeq":2,"baselineTreeDigest":"m2"}', '{"baselineSeq":2}')
    const [pushed, migrated] = await Promise.all([pushWrite, migration])
    expect(pushed.written).toBe(true)
    expect(typeof migrated.written).toBe('boolean')
    expect(JSON.parse(await fs.readFile(anchorPath, 'utf8')).baselineSeq).toBe(3)
  })
})

describe('对话框与信任锚', () => {
  it('dialog:openFolder 登记项目根并返回', async () => {
    const { channels, ipc } = createFakeIpc()
    registerDialogIpc(ctx, ipc)
    const folder = path.join(tmp, 'proj')
    await fs.mkdir(folder)
    ctx.dialog = {
      ...ctx.dialog,
      showOpenDialog: async () => ({ canceled: false, filePaths: [folder] }),
    }
    const result = await invoke<{ rootPath: string; name: string }>(channels, 'dialog:openFolder')
    expect(result.rootPath).toBe(folder)
    expect(ctx.roots.has(normalizePath(folder))).toBe(true)
    // 信任锚已持久化
    expect(ctx.store.get('projectRoots')).toContain(normalizePath(folder))
  })

  it('dialog:saveText 写入用户选择的文件', async () => {
    const { channels, ipc } = createFakeIpc()
    registerDialogIpc(ctx, ipc)
    const target = path.join(tmp, 'report.txt')
    ctx.dialog = {
      ...ctx.dialog,
      showSaveDialog: async () => ({ canceled: false, filePath: target }),
    }
    const result = await invoke<{ ok: boolean; path?: string }>(channels, 'dialog:saveText', '标题', 'report.txt', '内容abc')
    expect(result.ok).toBe(true)
    expect(await fs.readFile(target, 'utf8')).toBe('内容abc')
  })

  it('project:registerRoots 只接受信任锚内路径', async () => {
    const { channels, ipc } = createFakeIpc()
    registerDialogIpc(ctx, ipc)
    const known = path.join(tmp, 'known')
    const unknown = path.join(tmp, 'unknown')
    await fs.mkdir(known)
    // 预置信任锚（模拟历史会话已登记）
    await ctx.store.set('projectRoots', [normalizePath(known)])
    restoreProjectRoots(ctx)
    await invoke(channels, 'project:registerRoots', [known, unknown])
    expect(ctx.roots.has(normalizePath(known))).toBe(true)
    expect(ctx.roots.has(normalizePath(unknown))).toBe(false)
  })

  it('plugin:importLocal 只读取用户选中的 manifest.json，并拒绝脚本字段', async () => {
    const manifestPath = path.join(tmp, 'manifest.json')
    await fs.writeFile(manifestPath, JSON.stringify({
      manifestVersion: 1,
      id: 'local.plugin',
      version: '1.0.0',
      name: 'Local plugin',
      capabilities: ['translations'],
      translations: { en: { title: 'Title' } },
      resources: [],
    }), 'utf8')
    ctx.dialog = {
      ...ctx.dialog,
      showOpenDialog: async () => ({ canceled: false, filePaths: [manifestPath] }),
    }
    const { channels, ipc } = createFakeIpc()
    registerPluginIpc(ctx, ipc)
    const imported = await invoke<{ manifest: { id: string }; source: string }>(channels, 'plugin:importLocal')
    expect(imported.source).toBe('json')
    expect(imported.manifest.id).toBe('local.plugin')

    await fs.writeFile(manifestPath, JSON.stringify({
      manifestVersion: 1,
      id: 'unsafe.plugin',
      version: '1.0.0',
      name: 'Unsafe plugin',
      capabilities: ['translations'],
      translations: { en: { title: 'Title' } },
      resources: [],
      script: 'payload.js',
    }), 'utf8')
    await expect(invoke(channels, 'plugin:importLocal')).rejects.toThrow('脚本')
  })
})

describe('AI 通道', () => {
  function setupAi(): Map<string, (...args: never[]) => unknown> {
    const { channels, ipc } = createFakeIpc()
    registerAiIpc(ctx, ipc)
    return channels
  }

  it('ai:check：未知提供者/未配 Key/社区占位均返回可读信息（不触网）', async () => {
    const channels = setupAi()
    const unknown = await invoke<{ ok: boolean; message: string }>(channels, 'ai:check', { provider: 'x' })
    expect(unknown.ok).toBe(false)
    expect(unknown.message).toContain('未知的 AI 提供者')
    const noKey = await invoke<{ ok: boolean; message: string }>(channels, 'ai:check', { provider: 'deepseek' })
    expect(noKey.message).toContain('未配置 DeepSeek API Key')
    const community = await invoke<{ ok: boolean; message: string }>(channels, 'ai:check', { provider: 'community', endpoint: '', token: '' })
    expect(community.message).toContain('即将上线')
  })

  it('ai:credential:*：DeepSeek Key 保管（key 不回传、空值拒绝、密文只落保留键）+ stream 未配置即拒绝', async () => {
    const channels = setupAi()
    const data = new Map<string, unknown>()
    const memoryStore = { get: (k: string) => data.get(k), set: async (k: string, v: unknown) => { data.set(k, v) } }
    const fakeSafeStorage = {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => 'os_crypt',
      encryptString: (s: string) => Buffer.from(s, 'utf8'),
      decryptString: (b: Buffer) => b.toString('utf8'),
    }
    ctx.deepSeekCredentials = createSecureCredentials(memoryStore as never, fakeSafeStorage as never, DEEPSEEK_CREDENTIAL_KEY)

    expect(await invoke<{ configured: boolean }>(channels, 'ai:credential:status')).toEqual({ configured: false })

    // stream 未配置 Key：拒绝且不泄漏 AI 锁（两次调用都应命中同一错误而非「已有请求」）
    ctx.roots.add(normalizePath(tmp))
    const streamEvent = { sender: { isDestroyed: () => false, send: () => undefined } }
    await expect(invokeWithEvent(channels, 'ai:stream', streamEvent, { messages: [] }, { provider: 'deepseek', deepseekModel: 'deepseek-v4-flash' }, tmp)).rejects.toThrow('尚未配置 DeepSeek API Key')
    await expect(invokeWithEvent(channels, 'ai:stream', streamEvent, { messages: [] }, { provider: 'deepseek', deepseekModel: 'deepseek-v4-flash' }, tmp)).rejects.toThrow('尚未配置 DeepSeek API Key')

    await expect(invoke(channels, 'ai:credential:save', '   ')).rejects.toThrow('API Key 不能为空')
    await expect(invoke(channels, 'ai:credential:save', 123)).rejects.toThrow('API Key 不能为空')

    // 测试占位值（非真实凭据样式）
    await invoke(channels, 'ai:credential:save', 'test-key-placeholder')
    expect(await invoke<{ configured: boolean }>(channels, 'ai:credential:status')).toEqual({ configured: true })
    // 密文（safe-v1: 前缀）落在 DeepSeek 保留键里，明文不落盘
    expect(String(data.get(DEEPSEEK_CREDENTIAL_KEY))).toMatch(/^safe-v1:/)
    expect(String(data.get(DEEPSEEK_CREDENTIAL_KEY))).not.toContain('test-key-placeholder')

    await invoke(channels, 'ai:credential:clear')
    expect(await invoke<{ configured: boolean }>(channels, 'ai:credential:status')).toEqual({ configured: false })
  })

  it('ai:info 列出提供者', async () => {
    const channels = setupAi()
    const info = await invoke<{ providers: Array<{ type: string }> }>(channels, 'ai:info')
    expect(info.providers.map((p) => p.type)).toContain('deepseek')
  })

  it('ai:approval:respond：按 id 匹配，过期/错误 id 一律忽略', async () => {
    const channels = setupAi()
    let resolved: AiApprovalResponse | null = null
    ctx.ai.pendingApproval = { id: 'a1', resolve: (r) => { resolved = r } }
    // 错误 id → false，不 resolve
    expect(await invoke(channels, 'ai:approval:respond', { id: 'other', approved: true })).toBe(false)
    expect(resolved).toBeNull()
    // 正确 id → true + resolve + 清空
    expect(await invoke(channels, 'ai:approval:respond', { id: 'a1', approved: true })).toBe(true)
    expect(resolved).toEqual({ id: 'a1', approved: true })
    expect(ctx.ai.pendingApproval).toBeNull()
    // 已清空后再响应 → false
    expect(await invoke(channels, 'ai:approval:respond', { id: 'a1', approved: false })).toBe(false)
  })

  it('ai:stream:abort：置取消标志、硬停止、拒绝在途审批、释放锁', async () => {
    const channels = setupAi()
    const abort = vi.fn()
    let rejected: AiApprovalResponse | null = null
    ctx.ai.streamActive = true
    const cancel = { current: false, abort }
    ctx.ai.cancel = cancel
    ctx.ai.pendingApproval = { id: 'p1', resolve: (r) => { rejected = r } }
    const result = await invoke<{ aborted: boolean }>(channels, 'ai:stream:abort')
    expect(result.aborted).toBe(true)
    expect(cancel.current).toBe(true)
    expect(abort).toHaveBeenCalled()
    expect(rejected).toEqual({ id: 'p1', approved: false })
    expect(ctx.ai.streamActive).toBe(false)
    // 无活动流 → aborted:false
    expect(await invoke<{ aborted: boolean }>(channels, 'ai:stream:abort')).toEqual({ aborted: false })
  })

  it('ai:stream：活动流互斥', async () => {
    const channels = setupAi()
    ctx.ai.streamActive = true
    await expect(invoke(channels, 'ai:stream', { messages: [] }, { provider: 'community' }, tmp)).rejects.toThrow('已有 AI 请求')
  })

  it('ai:stream：项目未登记拒绝', async () => {
    const channels = setupAi()
    const event = { sender: { isDestroyed: () => false, send: () => undefined } }
    await expect(invokeWithEvent(channels, 'ai:stream', event, { messages: [] }, { provider: 'community' }, tmp)).rejects.toThrow('项目未登记')
  })

  it('ai:stream：消息超限拒绝（>200 条 / >2MB）', async () => {
    const channels = setupAi()
    ctx.roots.add(normalizePath(tmp))
    const event = { sender: { isDestroyed: () => false, send: () => undefined } }
    const many = Array.from({ length: 201 }, (_, i) => ({ role: 'user' as const, content: `m${i}` }))
    await expect(invokeWithEvent(channels, 'ai:stream', event, { messages: many }, { provider: 'community' }, tmp)).rejects.toThrow('对话历史过长')
    const huge = [{ role: 'user' as const, content: 'x'.repeat(2 * 1024 * 1024 + 1) }]
    await expect(invokeWithEvent(channels, 'ai:stream', event, { messages: huge }, { provider: 'community' }, tmp)).rejects.toThrow('对话历史过大')
  })

  it('ai:stream：社区提供者发错误事件并释放锁（不触网）', async () => {
    const channels = setupAi()
    ctx.roots.add(normalizePath(tmp))
    const sent: Array<{ type: string; message?: string }> = []
    const fakeSender = { isDestroyed: () => false, send: (_ch: string, e: unknown) => { sent.push(e as { type: string }) } }
    const result = await invokeWithEvent(channels, 'ai:stream', { sender: fakeSender }, { messages: [{ role: 'user', content: 'hi' }] }, { provider: 'community' }, tmp)
    expect(result).toBe('ai:stream')
    expect(sent[0]).toMatchObject({ type: 'error' })
    expect(ctx.ai.streamActive).toBe(false)
    expect(ctx.ai.cancel).toBeNull()
  })

  it('ai:feedback：只投递给当前活动流；参数校验；abort 唤醒等待', async () => {
    const channels = setupAi()
    // 无活动流 → false
    expect(await invoke<boolean>(channels, 'ai:feedback', '质检反馈')).toBe(false)
    // 参数校验：非字符串 / 超 8KB 拒绝
    await expect(invoke(channels, 'ai:feedback', 42)).rejects.toThrow('参数错误')
    await expect(invoke(channels, 'ai:feedback', 'x'.repeat(8 * 1024 + 1))).rejects.toThrow('参数错误')
    // 有活动流 → 投递成功
    let received: string | null = null
    ctx.ai.feedbackReceiver = (msg) => {
      received = msg
      return true
    }
    expect(await invoke<boolean>(channels, 'ai:feedback', '第3行：血量超限')).toBe(true)
    expect(received).toBe('第3行：血量超限')
  })

  it('ai:history:list/restore：登记根内相对路径可列出/恢复，越界拒绝', async () => {
    const channels = setupAi()
    ctx.roots.add(normalizePath(tmp))
    await fs.mkdir(path.join(tmp, 'units'))
    const id = (await getHistory().addSnapshot(tmp, 'units/a.txt', '历史内容'))!
    const list = await invoke<Array<{ id: string }>>(channels, 'ai:history:list', tmp, 'units/a.txt')
    expect(list.map((e) => e.id)).toContain(id)
    const restored = await invoke<{ ok: boolean }>(channels, 'ai:history:restore', tmp, 'units/a.txt', id)
    expect(restored.ok).toBe(true)
    expect(await fs.readFile(path.join(tmp, 'units', 'a.txt'), 'utf8')).toBe('历史内容')
    // 越界 relPath（.. 穿越）拒绝
    await expect(invoke(channels, 'ai:history:list', tmp, '../secret.txt')).rejects.toThrow('无效的文件路径')
  })
})

describe('mod / game / app 通道', () => {
  it('mod:create：未经选择的音乐源拒绝（防任意路径读入转码）', async () => {
    const { channels, ipc } = createFakeIpc()
    registerModIpc(ctx, ipc)
    ctx.roots.add(normalizePath(tmp))
    await expect(
      invoke(channels, 'mod:create', tmp, { musicFiles: ['C:\\任意\\a.mp3'] }),
    ).rejects.toThrow('未经选择的音频文件')
    // 未登记项目根也拒绝
    await expect(invoke(channels, 'mod:create', path.join(tmp, 'nope'), {})).rejects.toThrow('未登记的项目目录')
  })

  it.each(['success', 'cancel', 'write-failure'] as const)('mod:pack：真实进度、保存窗口等待与终态（%s）', async (outcome) => {
    const { channels, ipc } = createFakeIpc()
    registerModIpc(ctx, ipc)
    const root = path.join(tmp, 'pack-project')
    await fs.mkdir(root)
    await fs.writeFile(path.join(root, 'unit.ini'), '[core]\nname: tank\n')
    ctx.roots.add(normalizePath(root))
    const events: import('../src/types/modPack').ModPackProgressEvent[] = []
    const sender = { isDestroyed: () => false, send: vi.fn((channel, data) => {
      expect(channel).toBe('mod:pack-progress')
      events.push(data)
    }) }
    let entered!: () => void
    const dialogEntered = new Promise<void>((resolve) => { entered = resolve })
    let choose!: (result: { canceled: boolean; filePath: string }) => void
    ctx.dialog.showSaveDialog = vi.fn(() => {
      entered()
      return new Promise<Electron.SaveDialogReturnValue>((resolve) => { choose = resolve })
    })
    const requestId = `test-${outcome}`
    const task = invokeWithEvent<{ canceled: boolean; files: number }>(channels, 'mod:pack', { sender }, root, {}, requestId)
    await dialogEntered
    expect(events[0]).toMatchObject({ phase: 'reading', requestId })
    expect(events.some((event) => event.phase === 'compressing' && event.percent === 100)).toBe(true)
    expect(events.at(-1)).toMatchObject({ phase: 'awaiting-save', requestId, files: 1 })
    expect(ctx.packing.active).toBe(true)
    await expect(invoke(channels, 'mod:pack', root)).rejects.toThrow('已有打包任务')
    expect(ctx.dialog.showSaveDialog).toHaveBeenCalledTimes(1)
    const target = outcome === 'write-failure' ? root : path.join(tmp, 'output.rwmod')
    choose({ canceled: outcome === 'cancel', filePath: target })
    if (outcome === 'write-failure') {
      await expect(task).rejects.toThrow()
      expect(events.at(-1)).toMatchObject({ phase: 'failed', requestId, message: expect.any(String) })
    } else {
      expect(await task).toMatchObject({ canceled: outcome === 'cancel' })
      expect(events.at(-1)?.phase).toBe(outcome === 'cancel' ? 'canceled' : 'completed')
      if (outcome === 'success') expect((await fs.readFile(target)).byteLength).toBeGreaterThan(0)
      else await expect(fs.stat(target)).rejects.toThrow()
    }
    expect(events.some((event) => event.phase === 'writing')).toBe(outcome !== 'cancel')
    expect(events.filter((event) => event.phase === 'completed')).toHaveLength(outcome === 'success' ? 1 : 0)
    expect(ctx.packing.active).toBe(false)
  })

  it('mod:pack：发送进度时窗口已销毁不影响归档；任务标识不合法不占用互斥锁', async () => {
    const { channels, ipc } = createFakeIpc()
    registerModIpc(ctx, ipc)
    ctx.roots.add(normalizePath(tmp))
    await expect(invoke(channels, 'mod:pack', tmp, {}, '../invalid')).rejects.toThrow('任务标识无效')
    expect(ctx.packing.active).toBe(false)
    const sender = { isDestroyed: () => true, send: vi.fn() }
    await expect(invokeWithEvent(channels, 'mod:pack', { sender }, tmp, {}, 'destroyed-window')).resolves.toMatchObject({ canceled: true })
    expect(sender.send).not.toHaveBeenCalled()
    expect(ctx.packing.active).toBe(false)
  })

  it('mod:pack：互斥锁生效', async () => {
    const { channels, ipc } = createFakeIpc()
    registerModIpc(ctx, ipc)
    ctx.packing.active = true
    await expect(invoke(channels, 'mod:pack', tmp)).rejects.toThrow('已有打包任务')
  })

  it('mod:packAndDeploy：未配置游戏路径返回提示；未登记根/参数类型拒绝；成功写入游戏 mods/units', async () => {
    const { channels, ipc } = createFakeIpc()
    registerModIpc(ctx, ipc)
    // 项目根 + 假游戏目录（assets/units 存在，mods/units 不存在——部署时自动创建）
    ctx.roots.add(normalizePath(tmp))
    await fs.writeFile(path.join(tmp, 'mod-info.txt'), '[mod]\ntitle: 测试\n', 'utf8')
    const gameDir = path.join(tmp, 'game')
    await fs.mkdir(path.join(gameDir, 'assets', 'units'), { recursive: true })

    // 未配置游戏路径
    const noPath = await invoke(channels, 'mod:packAndDeploy', tmp, {}, '', false)
    expect(noPath).toMatchObject({ ok: false, message: expect.stringContaining('配置游戏安装目录') })

    // 未登记项目根拒绝
    await expect(
      invoke(channels, 'mod:packAndDeploy', path.join(tmp, 'unregistered'), {}, gameDir, false),
    ).rejects.toThrow('项目目录未登记')

    // 参数类型校验
    await expect(invoke(channels, 'mod:packAndDeploy', 123, {}, gameDir, false)).rejects.toThrow('项目目录为空')
    await expect(invoke(channels, 'mod:packAndDeploy', tmp, {}, gameDir, 'yes')).rejects.toThrow('overwrite 参数')

    // 成功：写入 <gameDir>/mods/units/<项目名>.rwmod（mods/units 自动创建；
    // 执行传原始 rootPath——项目名大小写保留，游戏内模组名与项目一致）
    const result = await invoke<{ ok: boolean; filePath: string }>(channels, 'mod:packAndDeploy', tmp, {}, gameDir, false)
    expect(result.ok).toBe(true)
    expect(result.filePath).toBe(path.join(gameDir, 'mods', 'units', `${path.basename(tmp)}.rwmod`))
    const buf = await fs.readFile(result.filePath)
    expect(buf.byteLength).toBeGreaterThan(0)

    // 同名已存在且未 overwrite → EXISTS（不覆盖）
    const exists = await invoke<{ ok: boolean; code?: string }>(channels, 'mod:packAndDeploy', tmp, {}, gameDir, false)
    expect(exists.ok).toBe(false)
    expect(exists.code).toBe('EXISTS')

    // overwrite=true 覆盖成功
    const overwritten = await invoke<{ ok: boolean; overwritten: boolean }>(channels, 'mod:packAndDeploy', tmp, {}, gameDir, true)
    expect(overwritten.ok).toBe(true)
    expect(overwritten.overwritten).toBe(true)
  })

  it('mod:packAndDeploy：与 mod:pack 共用互斥（打包进行中拒绝部署）', async () => {
    const { channels, ipc } = createFakeIpc()
    registerModIpc(ctx, ipc)
    ctx.roots.add(normalizePath(tmp))
    ctx.packing.active = true
    await expect(invoke(channels, 'mod:packAndDeploy', tmp, {}, path.join(tmp, 'game'), false)).rejects.toThrow('已有打包任务')
  })

  it('mod:copyUnit：两端项目根都须登记，成功时写入目标', async () => {
    const { channels, ipc } = createFakeIpc()
    registerModIpc(ctx, ipc)
    const src = tmp
    const dst = path.join(tmp, 'dst')
    await fs.mkdir(dst)
    ctx.roots.add(normalizePath(src))
    ctx.roots.add(normalizePath(dst))
    await fs.mkdir(path.join(src, 'units'))
    await fs.writeFile(path.join(src, 'units', 'tank.ini'), '[core]\nname: tank\n', 'utf8')

    // 未登记源项目根拒绝
    await expect(
      invoke(channels, 'mod:copyUnit', { sourceRoot: path.join(tmp, 'unregistered'), sourceFilePath: 'units/tank.ini', targetRoot: dst, targetName: 'b' }),
    ).rejects.toThrow('未登记的项目目录')
    // 未登记目标项目根拒绝
    await expect(
      invoke(channels, 'mod:copyUnit', { sourceRoot: src, sourceFilePath: 'units/tank.ini', targetRoot: path.join(tmp, 'unregistered2'), targetName: 'b' }),
    ).rejects.toThrow('未登记的项目目录')

    // 成功：写入目标项目 <name>/<name>.ini
    const result = await invoke<{ path: string }>(channels, 'mod:copyUnit', {
      sourceRoot: src,
      sourceFilePath: 'units/tank.ini',
      targetRoot: dst,
      targetName: 'copiedTank',
    })
    expect(result.path).toBe('copiedTank/copiedTank.ini')
    expect(await fs.readFile(path.join(dst, 'copiedTank', 'copiedTank.ini'), 'utf8')).toContain('name: tank')

    // 参数校验：缺项目目录拒绝
    await expect(invoke(channels, 'mod:copyUnit', { sourceRoot: src })).rejects.toThrow('复制参数')
    // 非字符串参数拒绝（防 TypeError 泄露内部细节）
    await expect(
      invoke(channels, 'mod:copyUnit', { sourceRoot: src, sourceFilePath: 123, targetRoot: dst, targetName: 'b' }),
    ).rejects.toThrow('复制参数')
    await expect(
      invoke(channels, 'mod:copyUnit', { sourceRoot: src, sourceFilePath: 'units/tank.ini', targetRoot: dst, targetName: 'b', targetFolder: 7 }),
    ).rejects.toThrow('目标文件夹无效')
  })

  it('mod:discardImport：只清理本次会话导入的目录', async () => {
    const { channels, ipc } = createFakeIpc()
    registerModIpc(ctx, ipc)
    const notImported = path.join(tmp, 'keep')
    await fs.mkdir(notImported)
    const imported = path.join(tmp, 'discard-me')
    await fs.mkdir(imported)
    ctx.importedDirs.add(normalizePath(imported))
    ctx.roots.add(normalizePath(imported))
    expect(await invoke<{ ok: boolean }>(channels, 'mod:discardImport', notImported)).toEqual({ ok: false })
    expect(await invoke<{ ok: boolean }>(channels, 'mod:discardImport', imported)).toEqual({ ok: true })
    expect(ctx.roots.has(normalizePath(imported))).toBe(false)
    await expect(fs.stat(imported)).rejects.toThrow()
  })

  it('mod:import：前端类型决定文件包或文件夹选择器', async () => {
    const { channels, ipc } = createFakeIpc()
    registerModIpc(ctx, ipc)
    const showMessageBox = vi.fn(async () => ({ response: 0, checkboxChecked: false }))

    // 无效类型在打开任何原生选择器前拒绝，且导入不再弹系统消息框
    ctx.dialog = { ...ctx.dialog, showMessageBox }
    await expect(invoke(channels, 'mod:import', 'file')).rejects.toThrow('无效的模组导入类型')
    expect(showMessageBox).not.toHaveBeenCalled()

    // 文件夹：只打开目录选择器；用户取消则不改变项目根
    const canceledFolderPicker = vi.fn(async () => ({ canceled: true, filePaths: [] }))
    ctx.dialog = { ...ctx.dialog, showOpenDialog: canceledFolderPicker }
    expect(await invoke(channels, 'mod:import', 'folder')).toBeNull()
    expect(canceledFolderPicker).toHaveBeenCalledWith(expect.objectContaining({ properties: ['openDirectory'] }))

    const folderPicker = vi.fn(async () => ({ canceled: false, filePaths: [tmp] }))
    ctx.dialog = { ...ctx.dialog, showOpenDialog: folderPicker }
    const folder = await invoke<{ rootPath: string; name: string }>(channels, 'mod:import', 'folder')
    expect(folder.rootPath).toBe(tmp)
    expect(ctx.roots.has(normalizePath(tmp))).toBe(true)
    expect(folderPicker).toHaveBeenCalledWith(expect.objectContaining({ properties: ['openDirectory'] }))

    // 文件包：第一次只选 .rwmod/.zip 文件，第二次只选解压目标目录
    const JSZip = (await import('jszip')).default
    const zip = new JSZip()
    zip.file('mod-info.txt', 'name: sample')
    zip.file('units/a.ini', '[core]\nname: a')
    const zipPath = path.join(tmp, 'sample.rwmod')
    const zipDest = path.join(tmp, 'import-root')
    await fs.writeFile(zipPath, await zip.generateAsync({ type: 'nodebuffer' }))
    const archivePicker = vi.fn(async (opts?: { title?: string }) =>
      opts?.title?.includes('模组文件')
        ? { canceled: false, filePaths: [zipPath] }
        : { canceled: false, filePaths: [zipDest] },
    )
    ctx.dialog = { ...ctx.dialog, showOpenDialog: archivePicker }
    const pkg = await invoke<{ rootPath: string; name: string; files: number }>(channels, 'mod:import', 'archive')
    expect(pkg.files).toBe(2)
    expect(pkg.name).toBe('sample')
    expect(ctx.roots.has(normalizePath(pkg.rootPath))).toBe(true)
    expect((await fs.readdir(pkg.rootPath)).sort()).toEqual(['mod-info.txt', 'units'])
    expect(archivePicker.mock.calls[0][0]).toEqual(expect.objectContaining({ properties: ['openFile'] }))
    expect(archivePicker.mock.calls[0][0]).toEqual(expect.objectContaining({ filters: expect.arrayContaining([expect.objectContaining({ extensions: ['rwmod', 'zip'] })]) }))
    expect(archivePicker.mock.calls[1][0]).toEqual(expect.objectContaining({ properties: ['openDirectory', 'createDirectory'] }))
    // 撤销语义登记：本次导入创建的目录可被 discardImport 清理
    expect(await invoke<{ ok: boolean }>(channels, 'mod:discardImport', pkg.rootPath)).toEqual({ ok: true })
    expect(showMessageBox).not.toHaveBeenCalled()
  })

  it('game:openDir / preflight：未登记根拒绝', async () => {
    const { channels, ipc } = createFakeIpc()
    registerGameIpc(ctx, ipc)
    const empty = await invoke<{ ok: boolean; message?: string }>(channels, 'game:openDir', '')
    expect(empty.ok).toBe(false)
    expect(empty.message).toContain('目录为空')
    const unregistered = await invoke<{ ok: boolean; message?: string }>(channels, 'game:openDir', tmp)
    expect(unregistered.ok).toBe(false)
    expect(unregistered.message).toContain('未登记')
    const pre = await invoke<{ ok: boolean }>(channels, 'game:preflight', tmp)
    expect(pre.ok).toBe(false)
  })

  it('game:voiceAdvisor validates and persists the toggle, stopping on disable', async () => {
    const { channels, ipc } = createFakeIpc()
    registerGameIpc(ctx, ipc)
    await ctx.store.set('settings', { theme: 'dark', gameAutoCollect: false })
    const startSpy = vi.spyOn(GameVoiceAdvisor.prototype, 'start')
    const stopSpy = vi.spyOn(GameVoiceAdvisor.prototype, 'stop')

    try {
      await expect(invoke(channels, 'game:voiceAdvisor', 'true')).rejects.toThrow('语音提醒开关值无效')
      expect(ctx.store.get('settings')).toMatchObject({ theme: 'dark', gameAutoCollect: false })

      await expect(invoke(channels, 'game:voiceAdvisor', true)).resolves.toEqual({ enabled: true, running: false })
      expect(ctx.store.get('settings')).toMatchObject({
        theme: 'dark',
        gameAutoCollect: false,
        gameVoiceAdvisorEnabled: true,
      })
      // 没有正在运行的游戏时，开关只保存偏好，不尝试附加探针。
      expect(startSpy).not.toHaveBeenCalled()

      await expect(invoke(channels, 'game:voiceAdvisor', false)).resolves.toEqual({ enabled: false, running: false })
      expect(ctx.store.get('settings')).toMatchObject({ gameVoiceAdvisorEnabled: false })
      expect(stopSpy).toHaveBeenCalledTimes(1)
    } finally {
      startSpy.mockRestore()
      stopSpy.mockRestore()
    }
  })

  it('app:info / flush-done / installUpdate', async () => {
    const { channels, ipc } = createFakeIpc()
    registerAppIpc(ctx, ipc)
    expect(await invoke<{ version: string }>(channels, 'app:info')).toEqual({ version: '0.0.0-test', platform: process.platform })

    // flush-done：before-quit 路径（flushResolve 挂起 → 调用后 resolve）
    let flushed = false
    ctx.lifecycle.flushResolve = () => { flushed = true }
    expect(await invoke<boolean>(channels, 'app:flush-done')).toBe(true)
    expect(flushed).toBe(true)

    // flush-done：窗口 close 路径（closeFlushResolve 挂起 → 落盘完成立即销毁并清兜底定时器）
    let closed = false
    ctx.lifecycle.closeFlushResolve = () => { closed = true }
    ctx.lifecycle.closeFlushTimer = setTimeout(() => undefined, 1000)
    expect(await invoke<boolean>(channels, 'app:flush-done')).toBe(true)
    expect(closed).toBe(true)
    expect(ctx.lifecycle.closeFlushResolve).toBeNull()
    expect(ctx.lifecycle.closeFlushTimer).toBeNull()

    // flush-done：没有待确认退出流程时，渲染层不得凭空销毁窗口
    const destroy = vi.fn()
    ctx.windows = { getAllWindows: () => [{ isDestroyed: () => false, destroy }] }
    expect(await invoke<boolean>(channels, 'app:flush-done')).toBe(false)
    expect(destroy).not.toHaveBeenCalled()

    // installUpdate：退出流程中 → 直接 false（不弹框）
    ctx.lifecycle.quitting = true
    expect(await invoke<boolean>(channels, 'app:installUpdate')).toBe(false)

    // installUpdate：用户点「稍后再说」（response 0）→ false
    ctx.lifecycle.quitting = false
    expect(await invoke<boolean>(channels, 'app:installUpdate')).toBe(false)

    // installUpdate：用户点「重启并安装」（response 1）→ 调用 quitAndInstall
    const quitAndInstall = vi.fn()
    ctx.updater.quitAndInstall = quitAndInstall
    ctx.dialog = { ...ctx.dialog, showMessageBox: async () => ({ response: 1, checkboxChecked: false }) }
    expect(await invoke<boolean>(channels, 'app:installUpdate')).toBe(true)
    expect(quitAndInstall).toHaveBeenCalled()
  })

  it('git 通道参数校验与项目根登记校验（M3 加固；feat/git-visual-center 扩展写通道）', async () => {
    const { channels, ipc } = createFakeIpc()
    registerGitIpc(ctx, ipc)
    await expect(invoke(channels, 'git:restore', 123, 'a.txt', 'HEAD')).rejects.toThrow('参数错误')
    await expect(invoke(channels, 'git:info', '')).rejects.toThrow('参数错误')
    // 未登记项目根：一律拒绝（restore/stage/commit/branch/init 是写操作，不得对任意目录执行）
    await expect(invoke(channels, 'git:info', tmp)).rejects.toThrow('未登记的项目目录')
    await expect(invoke(channels, 'git:restore', tmp, 'a.txt', 'HEAD')).rejects.toThrow('未登记的项目目录')
    await expect(invoke(channels, 'git:stage', tmp, ['a.txt'])).rejects.toThrow('未登记的项目目录')
    await expect(invoke(channels, 'git:commit', tmp, 'msg')).rejects.toThrow('未登记的项目目录')
    await expect(invoke(channels, 'git:checkout', tmp, 'main')).rejects.toThrow('未登记的项目目录')
    await expect(invoke(channels, 'git:init', tmp)).rejects.toThrow('未登记的项目目录')
    // 登记后可调用（非仓库目录返回可用性信息，不抛错）；参数校验在根校验之后
    ctx.roots.add(normalizePath(tmp))
    const info = await invoke<{ isRepo: boolean }>(channels, 'git:info', tmp)
    expect(info.isRepo).toBe(false)
    // 参数错误：路径数组 / 描述 / 分支名 / 配置值类型
    await expect(invoke(channels, 'git:stage', tmp, [])).rejects.toThrow('参数错误')
    await expect(invoke(channels, 'git:stage', tmp, [123])).rejects.toThrow('参数错误')
    await expect(invoke(channels, 'git:commit', tmp, 42)).rejects.toThrow('参数错误')
    await expect(invoke(channels, 'git:checkout', tmp, 42)).rejects.toThrow('参数错误')
    await expect(invoke(channels, 'git:configSet', tmp, 'user.name', 42)).rejects.toThrow('参数错误')
  })

  it('knowledge:readDataFile 参数校验', async () => {
    const { channels, ipc } = createFakeIpc()
    registerKnowledgeIpc(ctx, ipc)
    await expect(invoke(channels, 'knowledge:readDataFile', 42)).rejects.toThrow('参数错误')
  })
})

describe('createFeedbackChannel（M26-3 自纠闭环时序）', () => {
  it('反馈先到入队 → wait 取回；多条拼接为一次修正输入', async () => {
    const ch = createFeedbackChannel()
    expect(ch.receiver('第一条')).toBe(true)
    expect(ch.receiver('第二条')).toBe(true)
    const got = await ch.wait(1000)
    expect(got).toBe('第一条\n\n第二条')
    // 队列已清空：再次 wait 走挂起路径（超时返回 null）
    const timeout = await ch.wait(50)
    expect(timeout).toBeNull()
  })

  it('wait 挂起时反馈到达 → 立即唤醒并返回消息', async () => {
    const ch = createFeedbackChannel()
    const pending = ch.wait(5000)
    expect(ch.receiver('第3行：血量超限')).toBe(true)
    expect(await pending).toBe('第3行：血量超限')
  })

  it('wait 超时返回 null（渲染层无响应不阻塞流）', async () => {
    vi.useFakeTimers()
    try {
      const ch = createFeedbackChannel()
      const pending = ch.wait(5000)
      await vi.advanceTimersByTimeAsync(5001)
      expect(await pending).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('队列上限 16 条：溢出丢弃（防恶意渲染层塞爆内存）', () => {
    const ch = createFeedbackChannel()
    for (let i = 0; i < 20; i++) ch.receiver(`m${i}`)
    const got = ch.wait(1000)
    return got.then((v) => {
      const count = v!.split('\n\n').length
      expect(count).toBe(16)
    })
  })

  it('abort 唤醒：空串到达 → wait 返回空串（不修正）', async () => {
    const ch = createFeedbackChannel()
    const pending = ch.wait(5000)
    expect(ch.receiver('')).toBe(true)
    expect(await pending).toBe('')
  })
})

describe('安全加固（第一线审查 M2：媒体信任/上限/白名单）', () => {
  it('restoreMediaAllowlist：从持久化锚恢复媒体信任（旧版迁移只做一次）', async () => {
    const file = path.join(tmp, 'bg.png')
    await fs.writeFile(file, Buffer.from(TINY_PNG, 'base64'))
    await ctx.store.set('mediaAllowlist', [normalizePath(file)])
    restoreMediaAllowlist(ctx)
    expect(ctx.media.has(normalizePath(file))).toBe(true)
    // 渲染层无法用伪造锚扩张：只有锚里有的路径才被恢复
    const evil = path.join(tmp, 'evil.png')
    expect(ctx.media.has(normalizePath(evil))).toBe(false)
  })

  it('registerMediaFromSettings：只保持已有信任的路径，不新增信任', async () => {
    const trusted = path.join(tmp, 'trusted.png')
    const untrusted = path.join(tmp, 'untrusted.png')
    ctx.media.add(normalizePath(trusted))
    registerMediaFromSettings(ctx, { background: { imagePath: trusted } })
    expect(ctx.media.has(normalizePath(trusted))).toBe(true)
    expect(ctx.media.has(normalizePath(untrusted))).toBe(false)
  })

  it('media:readAsDataUrl：空 rootPath 只读已登记媒体；项目内路径走根校验', async () => {
    const { channels, ipc } = createFakeIpc()
    registerFsIpc(ctx, ipc)
    const file = path.join(tmp, 'preview.ogg')
    await fs.writeFile(file, Buffer.from('OggS 假音频数据'))
    // 未登记 → 拒绝（媒体信任不扩张）
    await expect(invoke(channels, 'media:readAsDataUrl', '', file)).rejects.toThrow('未登记的文件')
    // 登记后 → 返回 data URL
    ctx.media.add(normalizePath(file))
    const data = await invoke<string>(channels, 'media:readAsDataUrl', '', file)
    expect(data.startsWith('data:audio/ogg;base64,')).toBe(true)
    // 项目内路径：根登记 + 链接逃逸校验后放行
    ctx.roots.add(normalizePath(tmp))
    const inProject = await invoke<string>(channels, 'media:readAsDataUrl', tmp, file)
    expect(inProject.startsWith('data:audio/ogg;base64,')).toBe(true)
    // 不支持的后缀拒绝（图片扩展名不走音频白名单）
    const png = path.join(tmp, 'image.png')
    await fs.writeFile(png, Buffer.from('x'))
    await expect(invoke(channels, 'media:readAsDataUrl', tmp, png)).rejects.toThrow('不支持的文件格式')
  })

  it('mod:globalOp：超 1MB 文本拒绝（防注入大文本刷盘）', async () => {
    const { channels, ipc } = createFakeIpc()
    registerModIpc(ctx, ipc)
    ctx.roots.add(normalizePath(tmp))
    await expect(invoke(channels, 'mod:globalOp', tmp, { kind: 'replace', text: 'x'.repeat(1024 * 1024 + 1) })).rejects.toThrow('文本过长')
    await expect(invoke(channels, 'mod:globalOp', tmp, { kind: 'replace', find: 'y'.repeat(1024 * 1024 + 1) })).rejects.toThrow('文本过长')
  })

  it('game:importMod：文件名必须通过 basename 白名单（防路径穿越）', async () => {
    const { channels, ipc } = createFakeIpc()
    registerGameIpc(ctx, ipc)
    // 构造假游戏目录（detectGameDir 只认 assets/units + mods/units）
    await fs.mkdir(path.join(tmp, 'assets', 'units'), { recursive: true })
    await fs.mkdir(path.join(tmp, 'mods', 'units'), { recursive: true })
    const target = path.join(tmp, 'target')
    await fs.mkdir(target)
    ctx.roots.add(normalizePath(target))
    await expect(invoke(channels, 'game:importMod', tmp, '../evil.rwmod', target)).rejects.toThrow('无效的模组包文件名')
    // 目标目录未登记同样拒绝
    await expect(invoke(channels, 'game:importMod', tmp, 'x.rwmod', path.join(tmp, 'not-registered'))).rejects.toThrow('未登记')
  })

  it('fs:rename：纯大小写改名放行（caseOnly 判定，不误报已存在）', async () => {
    const { channels, ipc } = createFakeIpc()
    registerFsIpc(ctx, ipc)
    ctx.roots.add(normalizePath(tmp))
    await invoke(channels, 'fs:createFile', tmp, tmp, 'case.txt')
    await invoke(channels, 'fs:rename', tmp, path.join(tmp, 'case.txt'), path.join(tmp, 'CASE.txt'))
    expect(await fs.stat(path.join(tmp, 'CASE.txt'))).toBeTruthy()
  })

  it('dialog:openImage：选中图片登记为允许媒体并持久化锚', async () => {
    const { channels, ipc } = createFakeIpc()
    registerDialogIpc(ctx, ipc)
    const img = path.join(tmp, 'bg.png')
    ctx.dialog = { ...ctx.dialog, showOpenDialog: async () => ({ canceled: false, filePaths: [img] }) }
    const result = await invoke<string>(channels, 'dialog:openImage')
    expect(result).toBe(img)
    expect(ctx.media.has(normalizePath(img))).toBe(true)
    // 信任锚已写入 store（set 异步但内存态立即可见）
    await new Promise((r) => setTimeout(r, 10))
    expect(ctx.store.get('mediaAllowlist')).toContain(normalizePath(img))
  })
})
