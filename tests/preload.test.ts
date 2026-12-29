/**
 * preload 桥契约测试（M26 审查 L4：preload.ts 此前零测试）。
 * 用假 electron 捕获 exposeInMainWorld 暴露的 API，验证：
 * 1) 暴露键为 rustAssistant；
 * 2) 各域方法映射到与主进程注册一致的 IPC 通道名（跨域抽查）；
 * 3) 事件订阅（onAiEvent/onUpdateEvent/onBeforeClose）返回可注销的取消函数。
 */
import { describe, expect, it, vi } from 'vitest'
import { createMockBridge, MOCK_PROJECT_ROOT } from '../src/services/mockBridge'

const mocks = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn((_key: string, _api: unknown) => undefined),
  invoke: vi.fn(async (_channel: string, ..._args: unknown[]) => ({ version: '0.0.0-test' })),
  on: vi.fn((_channel: string, _listener: unknown) => undefined),
  removeListener: vi.fn((_channel: string, _listener: unknown) => undefined),
}))

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: mocks.exposeInMainWorld },
  ipcRenderer: { invoke: mocks.invoke, on: mocks.on, removeListener: mocks.removeListener },
}))

// 触发 preload 模块（模块级：注册暴露 + 拉取版本）
import '../electron/preload'

/** 暴露出的桥对象（假 electron 捕获） */
function api(): Record<string, unknown> {
  const call = mocks.exposeInMainWorld.mock.calls[0]
  if (!call) throw new Error('exposeInMainWorld 未被调用')
  return call[1] as Record<string, unknown>
}

describe('preload 桥契约', () => {
  it('暴露 window.rustAssistant，且各域齐全', () => {
    expect(mocks.exposeInMainWorld).toHaveBeenCalledWith('rustAssistant', expect.any(Object))
    const a = api()
    for (const key of ['app', 'store', 'plugins', 'engineDlc', 'community', 'cloudbag', 'auth', 'project', 'knowledge', 'game', 'mod', 'git', 'ai']) {
      expect(a[key]).toBeTypeOf('object')
    }
  })

  it('M42 引擎 DLC 只映射「目录/授权/渲染」四通道，界面拿不到可执行路径', async () => {
    const engineDlc = api().engineDlc as {
      list: () => Promise<unknown>
      openDir: () => Promise<unknown>
      grant: (dlcId: string, enabled: boolean) => Promise<unknown>
      render: (request: unknown) => Promise<unknown>
    }
    await engineDlc.list()
    expect(mocks.invoke).toHaveBeenLastCalledWith('dlc:list')
    await engineDlc.openDir()
    expect(mocks.invoke).toHaveBeenLastCalledWith('dlc:openDir')
    await engineDlc.grant('demo', true)
    expect(mocks.invoke).toHaveBeenLastCalledWith('dlc:grant', 'demo', true)
    const request = { unitFile: '/p/a.ini', unitContent: '', projectRoot: '/p', gamePath: '' }
    await engineDlc.render(request)
    expect(mocks.invoke).toHaveBeenLastCalledWith('dlc:render', request)
  })

  it('社区请求映射到受限 IPC 通道', async () => {
    const community = api().community as { request: (request: unknown) => Promise<unknown> }
    const request = { url: 'https://xn--gmqtc392bzw0a.xn--6qq986b3xl/health', method: 'GET' }
    await community.request(request)
    expect(mocks.invoke).toHaveBeenLastCalledWith('community:request', request)
  })

  it('WAV 上传准备只发送 root+path，ArrayBuffer 结果原样返回', async () => {
    const cloudbag = api().cloudbag as { readWavForUpload: (root: string, file: string) => Promise<unknown> }
    const result = { bytes: new Uint8Array([82, 73, 70, 70]).buffer, size: 4 }
    mocks.invoke.mockResolvedValueOnce(result as never)
    expect(await cloudbag.readWavForUpload('C:\\proj', 'C:\\proj\\a.wav')).toBe(result)
    expect(mocks.invoke).toHaveBeenLastCalledWith('cloudbag:readWavForUpload', 'C:\\proj', 'C:\\proj\\a.wav')
  })

  it('云书包恢复映射到 cloudbag:restore（根路径/字节/版本号三参原样传递）', async () => {
    const cloudbag = api().cloudbag as { restore: (root: string, bytes: ArrayBuffer, versionNo: number) => Promise<unknown> }
    const bytes = new ArrayBuffer(8)
    await cloudbag.restore('C:\\proj', bytes, 7)
    expect(mocks.invoke).toHaveBeenLastCalledWith('cloudbag:restore', 'C:\\proj', bytes, 7)
  })

  it('认证只映射状态/登录/退出三通道，账密原样透传，不接收或返回令牌参数', async () => {
    const auth = api().auth as Record<string, (...args: unknown[]) => Promise<unknown>>
    await auth.status()
    expect(mocks.invoke).toHaveBeenLastCalledWith('auth:status')
    await auth.login('u', 'p')
    expect(mocks.invoke).toHaveBeenLastCalledWith('auth:login', 'u', 'p')
    await auth.logout()
    expect(mocks.invoke).toHaveBeenLastCalledWith('auth:logout')
  })

  it('桌面登录仅移除业务错误的 Electron 通道前缀', async () => {
    const auth = api().auth as { login: (username: string, password: string) => Promise<unknown> }
    const message = '用户名或密码错误，或用户已被封禁'
    mocks.invoke.mockRejectedValueOnce(new Error(`Error invoking remote method 'auth:login': CommunityAuthError: ${message}`))
    await expect(auth.login('u', 'p')).rejects.toMatchObject({ message })

    const unexpected = new Error("Error invoking remote method 'auth:login': Error: unavailable")
    mocks.invoke.mockRejectedValueOnce(unexpected)
    await expect(auth.login('u', 'p')).rejects.toBe(unexpected)
  })

  it('项目/文件域方法映射到正确通道', async () => {
    const p = api().project as Record<string, (...a: unknown[]) => Promise<unknown>>
    await p.readDir('r', 'd', true)
    expect(mocks.invoke).toHaveBeenLastCalledWith('fs:readDir', 'r', 'd', true)
    await p.searchFiles('r', 'tank', false)
    expect(mocks.invoke).toHaveBeenLastCalledWith('project:searchFiles', 'r', 'tank', false)
    await p.readFile('r', 'f')
    expect(mocks.invoke).toHaveBeenLastCalledWith('fs:readFile', 'r', 'f')
    await p.readFileBytes('r', 'f')
    expect(mocks.invoke).toHaveBeenLastCalledWith('fs:readFileBytes', 'r', 'f')
    await p.writeFile('r', 'f', 'c', { hasBom: true })
    expect(mocks.invoke).toHaveBeenLastCalledWith('fs:writeFile', 'r', 'f', 'c', { hasBom: true })
    await p.writeAnchor('r', 'f', 'c', null)
    expect(mocks.invoke).toHaveBeenLastCalledWith('fs:writeAnchor', 'r', 'f', 'c', null)
    await p.saveText('t', 'n', 'c')
    expect(mocks.invoke).toHaveBeenLastCalledWith('dialog:saveText', 't', 'n', 'c')
    await p.openFolderDialog()
    expect(mocks.invoke).toHaveBeenLastCalledWith('dialog:openFolder')
    await p.registerRoots(['C:\\x'])
    expect(mocks.invoke).toHaveBeenLastCalledWith('project:registerRoots', ['C:\\x'])
  })

  it('AI 域方法映射到正确通道，并透传运行和工具调用 ID', async () => {
    const ai = api().ai as Record<string, (...a: unknown[]) => Promise<unknown>>
    await ai.check()
    expect(mocks.invoke).toHaveBeenLastCalledWith('ai:check')
    expect(ai).not.toHaveProperty('deepSeekKey')
    await ai.stream({ messages: [], requestId: 'run-1' }, 'root')
    expect(mocks.invoke).toHaveBeenLastCalledWith('ai:stream', { messages: [], requestId: 'run-1' }, 'root')
    await ai.approve({ id: 'x', approved: true, requestId: 'run-1' })
    expect(mocks.invoke).toHaveBeenLastCalledWith('ai:approval:respond', { id: 'x', approved: true, requestId: 'run-1' })
    await ai.streamAbort('run-1')
    expect(mocks.invoke).toHaveBeenLastCalledWith('ai:stream:abort', 'run-1')
    await ai.feedbackLint('lint', 'run-1', 'write-1')
    expect(mocks.invoke).toHaveBeenLastCalledWith('ai:feedback', 'lint', 'run-1', 'write-1')
    await ai.historyRestore('r', 'units/a.ini', 'snap-1')
    expect(mocks.invoke).toHaveBeenLastCalledWith('ai:history:restore', 'r', 'units/a.ini', 'snap-1')
  })

  it('模组/游戏/git/知识包/商店域抽查', async () => {
    const a = api()
    const mod = a.mod as Record<string, (...x: unknown[]) => Promise<unknown>>
    await mod.pack('r', {})
    expect(mocks.invoke).toHaveBeenLastCalledWith('mod:pack', 'r', {}, undefined)
    await mod.globalOp('r', { kind: 'replace' })
    expect(mocks.invoke).toHaveBeenLastCalledWith('mod:globalOp', 'r', { kind: 'replace' })
    await mod.import('archive')
    expect(mocks.invoke).toHaveBeenLastCalledWith('mod:import', 'archive')
    await mod.import('folder')
    expect(mocks.invoke).toHaveBeenLastCalledWith('mod:import', 'folder')
    await mod.copyUnit({ sourceRoot: 'src', sourceFilePath: 'units/a.ini', targetRoot: 'dst', targetName: 'b' })
    expect(mocks.invoke).toHaveBeenLastCalledWith('mod:copyUnit', { sourceRoot: 'src', sourceFilePath: 'units/a.ini', targetRoot: 'dst', targetName: 'b' })
    const game = a.game as Record<string, (...x: unknown[]) => Promise<unknown>>
    await game.importMod('g', 'm.rwmod', 'r')
    expect(mocks.invoke).toHaveBeenLastCalledWith('game:importMod', 'g', 'm.rwmod', 'r')
    await game.setVoiceAdvisor(true)
    expect(mocks.invoke).toHaveBeenLastCalledWith('game:voiceAdvisor', true)
    const git = a.git as Record<string, (...x: unknown[]) => Promise<unknown>>
    await git.restore('r', 'units/a.ini', 'HEAD')
    expect(mocks.invoke).toHaveBeenLastCalledWith('git:restore', 'r', 'units/a.ini', 'HEAD')
    // feat/git-visual-center：写操作通道映射
    await git.statusDetailed('r')
    expect(mocks.invoke).toHaveBeenLastCalledWith('git:statusDetailed', 'r')
    await git.numstat('r')
    expect(mocks.invoke).toHaveBeenLastCalledWith('git:numstat', 'r')
    await git.stage('r', ['units/a.ini'])
    expect(mocks.invoke).toHaveBeenLastCalledWith('git:stage', 'r', ['units/a.ini'])
    await git.stageAll('r')
    expect(mocks.invoke).toHaveBeenLastCalledWith('git:stageAll', 'r')
    await git.unstage('r', ['units/a.ini'])
    expect(mocks.invoke).toHaveBeenLastCalledWith('git:unstage', 'r', ['units/a.ini'])
    await git.discard('r', 'units/a.ini')
    expect(mocks.invoke).toHaveBeenLastCalledWith('git:discard', 'r', 'units/a.ini')
    await git.commit('r', 'msg')
    expect(mocks.invoke).toHaveBeenLastCalledWith('git:commit', 'r', 'msg')
    await git.checkout('r', 'main')
    expect(mocks.invoke).toHaveBeenLastCalledWith('git:checkout', 'r', 'main')
    await git.createBranch('r', 'feat/x', true)
    expect(mocks.invoke).toHaveBeenLastCalledWith('git:createBranch', 'r', 'feat/x', true)
    await git.deleteBranch('r', 'feat/x', false)
    expect(mocks.invoke).toHaveBeenLastCalledWith('git:deleteBranch', 'r', 'feat/x', false)
    await git.init('r')
    expect(mocks.invoke).toHaveBeenLastCalledWith('git:init', 'r')
    await git.configGet('r', 'user.name')
    expect(mocks.invoke).toHaveBeenLastCalledWith('git:configGet', 'r', 'user.name')
    await git.configSet('r', 'user.name', '猫猫')
    expect(mocks.invoke).toHaveBeenLastCalledWith('git:configSet', 'r', 'user.name', '猫猫')
    const knowledge = a.knowledge as Record<string, (...x: unknown[]) => Promise<unknown>>
    await knowledge.readDataFile('code.json')
    expect(mocks.invoke).toHaveBeenLastCalledWith('knowledge:readDataFile', 'code.json')
    await knowledge.update('https://example.com/data.json')
    expect(mocks.invoke).toHaveBeenLastCalledWith('knowledge:update', 'https://example.com/data.json')
    const store = a.store as Record<string, (...x: unknown[]) => Promise<unknown>>
    await store.get('settings')
    expect(mocks.invoke).toHaveBeenLastCalledWith('store:get', 'settings')
  })

  it('Mock 图片读取：不存在资源返回可识别失败，不伪造成功 data URL', async () => {
    const bridge = createMockBridge()
    await expect(bridge.project.readImageAsDataUrl(MOCK_PROJECT_ROOT, 'units/missing.png')).rejects.toThrow()
    await expect(bridge.game.readAssetImage('C:\\missing-game', 'assets/units/missing.png')).rejects.toThrow()
  })

  it('事件订阅：onAiEvent 监听 ai:stream，返回的注销函数移除监听', () => {
    const ai = api().ai as { onAiEvent: (cb: (e: unknown) => void) => () => void }
    const cb = vi.fn()
    const unsubscribe = ai.onAiEvent(cb)
    expect(mocks.on).toHaveBeenCalledWith('ai:stream', expect.any(Function))
    const listener = mocks.on.mock.calls[0][1] as (ev: unknown, data: unknown) => void
    // 模拟主进程推送：回调收到事件数据
    listener({}, { type: 'delta', text: '你好' })
    expect(cb).toHaveBeenCalledWith({ type: 'delta', text: '你好' })
    unsubscribe()
    expect(mocks.removeListener).toHaveBeenCalledWith('ai:stream', listener)
  })

  it('事件订阅：onUpdateEvent 监听 app:update，onBeforeClose 监听 app:before-close', () => {
    const app = api().app as {
      onUpdateEvent: (cb: (e: unknown) => void) => () => void
      onBeforeClose: (cb: () => void) => () => void
    }
    const updateCb = vi.fn()
    app.onUpdateEvent(updateCb)
    expect(mocks.on).toHaveBeenCalledWith('app:update', expect.any(Function))
    const beforeCloseCb = vi.fn()
    app.onBeforeClose(beforeCloseCb)
    expect(mocks.on).toHaveBeenCalledWith('app:before-close', expect.any(Function))
  })
})
