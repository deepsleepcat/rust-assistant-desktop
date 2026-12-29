/**
 * Store 业务流测试：使用 Mock 桥模拟真实文件系统。
 * 覆盖计划中「第一批必须覆盖的回归用例」中不依赖真实 Electron 的部分：
 * - 项目创建/切换
 * - 一个项目多个对话，切换互不影响
 * - 归档/删除对话后的选中状态
 * - 多标签：中间关闭后当前文档仍正确
 * - 编辑、保存、脏标记
 * - 中文路径文件读写
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { createWorkspaceStore } from '../src/stores/workspace'
import { createMockBridge, MOCK_PROJECT_ROOT, type MockFileSpec } from '../src/services/mockBridge'
import { reloadCodeData, loadCodeData } from '../src/services/codeData'

describe('工作区 store 业务流', () => {
  let store: ReturnType<typeof createWorkspaceStore>
  let bridge: ReturnType<typeof createMockBridge>

  beforeEach(() => {
    bridge = createMockBridge()
    store = createWorkspaceStore(bridge)
  })

  it('初始化后加载设置与工作区', async () => {
    const s = store.getState()
    expect(s.ready).toBe(false)
    await s.init()
    expect(store.getState().ready).toBe(true)
    expect(store.getState().settings.theme).toBe('light')
  })

  it('切换云仓库账号失败时保留原会话，成功后才更新账号', async () => {
    const first = { id: 1, username: 'fixture-first' }
    const next = { id: 2, username: 'fixture-next' }
    const login = vi.fn<NonNullable<typeof bridge.auth>['login']>()
      .mockRejectedValueOnce(new Error('登录未通过'))
      .mockResolvedValueOnce({ state: 'signed-in', user: next })
    bridge.auth = {
      status: async () => ({ state: 'signed-in', user: first }),
      login,
      register: async () => ({ state: 'signed-out' }),
      requestEmailVerification: async () => {},
      logout: async () => ({ state: 'signed-out' }),
    }
    await store.getState().refreshCommunityAuth()
    const switchAccount = store.getState().loginCommunity
    await expect(switchAccount('fixture-next', 'fixture-invalid')).resolves.toBe(false)
    expect(store.getState().communityAuth).toMatchObject({ status: 'signed_in', user: first, error: '登录未通过' })
    await expect(switchAccount(' fixture-next ', 'fixture-valid')).resolves.toBe(true)
    expect(login).toHaveBeenLastCalledWith('fixture-next', 'fixture-valid')
    expect(store.getState().communityAuth).toMatchObject({ status: 'signed_in', user: next, error: null })
  })

  it('打开项目后文件树可读取（含中文路径）', async () => {
    await store.getState().init()
    await store.getState().openProject()
    const s = store.getState()
    expect(s.projects.length).toBe(1)
    expect(s.projects[0].rootPath).toBe(MOCK_PROJECT_ROOT)
    expect(s.treeRoot?.name).toBe('我的第一个模组')
    const names = (s.treeRoot?.children ?? []).map((n) => n.name)
    expect(names).toContain('units')
    expect(names).toContain('mod.json')
  })

  it('导入模组先打开应用内来源选择，选择后才调用对应 bridge', async () => {
    const importMod = vi.fn(async () => null)
    bridge.mod.import = importMod
    const s = store.getState()
    await s.importModProject()
    expect(store.getState().modDialog).toBe('import')
    expect(importMod).not.toHaveBeenCalled()

    store.getState().setModDialog(null)
    await store.getState().startModImport('archive')
    expect(importMod).toHaveBeenLastCalledWith('archive')
    await store.getState().startModImport('folder')
    expect(importMod).toHaveBeenLastCalledWith('folder')
  })

  it('新建模组取消目录选择时保留原项目与编辑内容', async () => {
    await store.getState().init()
    await store.getState().openProject()
    const currentRoot = store.getState().projects[0].rootPath
    const createProject = vi.fn().mockResolvedValue(null)
    bridge.mod.createProject = createProject
    const openedTab = {
      id: 'dirty-tab', name: 'draft.ini', path: `${currentRoot}\\draft.ini`, content: 'unsaved', original: '',
      hasBom: false, dirty: true, translationEnabled: false, size: 8, mtimeMs: 0,
    }
    store.setState({ openTabs: [openedTab], activeTabId: openedTab.id, confirmDirtySwitch: async () => false })

    await expect(store.getState().startModCreate({ title: '新模组' })).resolves.toBe(false)
    expect(createProject).not.toHaveBeenCalled()
    expect(store.getState().projects[0].rootPath).toBe(currentRoot)
    expect(store.getState().openTabs[0]).toMatchObject({ content: 'unsaved', dirty: true })
  })

  it('新建模组成功后切换到新项目并刷新文件树', async () => {
    await store.getState().init()
    const rootPath = 'C:\\模组\\新项目'
    bridge.project.readDir = vi.fn().mockResolvedValue([])
    bridge.mod.createProject = vi.fn().mockResolvedValue({ rootPath, name: '新项目', musicFailed: [] })

    await expect(store.getState().startModCreate({ title: '新项目' })).resolves.toBe(true)
    expect(store.getState().projects[0]).toMatchObject({ rootPath, name: '新项目' })
    expect(store.getState().activeProjectId).toBe(store.getState().projects[0].id)
    expect(store.getState().activeSurface).toBe('editor')
    expect(bridge.project.readDir).toHaveBeenCalledWith(rootPath, rootPath, false)
  })

  it('游戏导入只写入用户选择的目录，并打开导入所得项目', async () => {
    await store.getState().init()
    const target = { rootPath: MOCK_PROJECT_ROOT, name: '目标目录' }
    const pick = vi.fn().mockResolvedValueOnce(null).mockResolvedValue(target)
    const importSample = vi.fn(async () => ({ rootPath: target.rootPath, units: 2, files: 4 }))
    const importMod = vi.fn(async () => ({ rootPath: target.rootPath, files: 3 }))
    bridge.project.openFolderDialog = pick
    bridge.game.importSample = importSample
    bridge.game.importMod = importMod

    await store.getState().startGameModImport({ gamePath: '/game', unitCount: 2 })
    expect(importSample).not.toHaveBeenCalled()
    await store.getState().startGameModImport({ gamePath: '/game', unitCount: 2 })
    expect(importSample).toHaveBeenCalledWith('/game', target.rootPath, expect.objectContaining({ title: '官方单位示例' }))
    await store.getState().startGameModImport({ gamePath: '/game', fileName: '小坦克.rwmod' })
    expect(importMod).toHaveBeenCalledWith('/game', '小坦克.rwmod', target.rootPath)
    expect(store.getState().projects.find((item) => item.id === store.getState().activeProjectId)?.name).toBe('小坦克')
    expect(store.getState().activeSurface).toBe('editor')
  })

  it('运行前检查保留定位结果，关闭弹窗后不被迟到结果重新打开', async () => {
    await store.getState().init()
    await store.getState().openProject()
    const result = { ok: false, issues: [{ severity: 'error' as const, message: '缺少图片', locations: [{ file: 'units/a.ini', line: 7 }] }] }
    let resolve!: (response: typeof result) => void
    const pending = new Promise<typeof result>((done) => { resolve = done })
    bridge.game.preflight = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(result)
    const settings = store.getState().settings
    const checking = store.getState().checkModPreflight()
    expect(store.getState().modPreflight).toEqual({ status: 'checking' })
    store.getState().setModDialog(null)
    resolve(result)
    await checking
    expect(store.getState().modDialog).toBeNull()
    await store.getState().checkModPreflight()
    expect(store.getState().modPreflight).toEqual({ status: 'done', result })
    expect(store.getState().settings).toBe(settings)
  })

  it('导入/注册新项目时清空上个项目的检查与修复状态（M39 防串数据回归）', async () => {
    await store.getState().init()
    await store.getState().openProject()
    // 模拟上个项目遗留的工作区状态（M39 前 addImportedProject/startModImport 漏了 translationRepair 两个字段）
    store.setState({
      modCheckResult: { issues: [{ file: 'units/a.ini', level: 'error', message: '旧问题' }], unitCount: 1, fileCount: 1 },
      optimizeItems: [{ id: '1', kind: 'emptyLine', rel: 'units/a.ini' }],
      translationRepairItems: [{ path: 'units/a.ini', digest: 'd', changeCount: 1, changes: [{ line: 1, kind: 'key', before: 'a', after: 'b' }] }],
      translationRepairError: '旧错误',
      modReportProgress: { done: 1, total: 2 },
    })

    // 注册已存在目录为新项目：全部工作区状态应重置
    await store.getState().addImportedProject(MOCK_PROJECT_ROOT, '新项目', '已注册')
    let s = store.getState()
    expect(s.modCheckResult).toBeNull()
    expect(s.optimizeItems).toBeNull()
    expect(s.translationRepairItems).toBeNull()
    expect(s.translationRepairError).toBeNull()
    expect(s.modReportProgress).toBeNull()

    // 再次污染后走 startModImport（文件包/文件夹导入）路径，同样应重置
    store.setState({
      translationRepairItems: [{ path: 'units/b.ini', digest: 'd2', changeCount: 1, changes: [{ line: 2, kind: 'boolean', before: '是', after: 'true' }] }],
      translationRepairError: '又一个旧错误',
      modCheckResult: { issues: [], unitCount: 0, fileCount: 0 },
    })
    bridge.mod.import = vi.fn(async () => ({ name: '导入模组', rootPath: MOCK_PROJECT_ROOT, files: 3 }))
    await store.getState().startModImport('archive')
    s = store.getState()
    expect(s.translationRepairItems).toBeNull()
    expect(s.translationRepairError).toBeNull()
    expect(s.modCheckResult).toBeNull()
  })

  it('一个项目可创建多个对话并正确切换', async () => {
    await store.getState().init()
    await store.getState().openProject()
    const s = store.getState()
    s.createConversation()
    s.createConversation()
    s.createConversation()
    const convs = store.getState().conversations
    expect(convs.length).toBe(3)
    expect(convs.map((c) => c.title)).toEqual(['对话 1', '对话 2', '对话 3'])
    // 切换对话
    store.getState().selectConversation(convs[0].id)
    expect(store.getState().activeConversationId).toBe(convs[0].id)
  })

  it('归档当前对话后自动切到其他对话', async () => {
    await store.getState().init()
    await store.getState().openProject()
    const s = store.getState()
    s.createConversation()
    s.createConversation()
    const [first, second] = store.getState().conversations
    store.getState().selectConversation(second.id)
    store.getState().toggleArchiveConversation(second.id)
    expect(store.getState().activeConversationId).toBe(first.id)
    // 归档的对话仍然存在
    expect(store.getState().conversations.find((c) => c.id === second.id)?.archived).toBe(true)
  })

  it('删除当前对话后自动切到其他对话', async () => {
    await store.getState().init()
    await store.getState().openProject()
    const s = store.getState()
    s.createConversation()
    s.createConversation()
    const [first, second] = store.getState().conversations
    store.getState().selectConversation(second.id)
    store.getState().deleteConversation(second.id)
    expect(store.getState().conversations.length).toBe(1)
    expect(store.getState().activeConversationId).toBe(first.id)
  })

  it('重复打开当前目录时保留项目 ID、对话与未保存的编辑', async () => {
    await store.getState().init()
    await store.getState().openProject()
    store.getState().createConversation()
    await store.getState().openFile(`${MOCK_PROJECT_ROOT}\\units\\rifle.txt`)
    const { activeProjectId, activeConversationId, activeTabId } = store.getState()
    store.getState().updateTabContent(activeTabId!, 'unsaved')
    bridge.project.openFolderDialog = async () => ({
      rootPath: `${MOCK_PROJECT_ROOT.replace(/\\/g, '/').toLowerCase()}/`,
      name: '我的第一个模组',
    })

    await store.getState().openProject()

    const reopened = store.getState()
    expect(reopened.projects).toHaveLength(1)
    expect(reopened).toMatchObject({ activeProjectId, activeConversationId, activeTabId, confirm: null })
    expect(reopened.openTabs[0]).toMatchObject({ content: 'unsaved', dirty: true })
  })

  it('切换项目和重新导入同目录时恢复各自上次的对话', async () => {
    await store.getState().init()
    await store.getState().openProject()
    store.getState().createConversation()
    const a = store.getState()
    bridge.project.openFolderDialog = async () => ({ rootPath: 'C:\\模组\\另一个项目', name: '另一个项目' })
    bridge.project.readDir = async () => []
    await store.getState().openProject()
    store.getState().createConversation()
    const b = store.getState()
    expect(b.activeProjectId).not.toBe(a.activeProjectId)
    expect(b.activeConversationId).not.toBe(a.activeConversationId)

    bridge.mod.import = async () => ({ rootPath: MOCK_PROJECT_ROOT, name: '我的第一个模组' })
    await store.getState().startModImport('folder')
    expect(store.getState().projects).toHaveLength(2)
    expect(store.getState()).toMatchObject({ activeProjectId: a.activeProjectId, activeConversationId: a.activeConversationId })
    await store.getState().selectProject(b.activeProjectId!)
    expect(store.getState()).toMatchObject({ activeProjectId: b.activeProjectId, activeConversationId: b.activeConversationId })
  })

  it('重启后恢复上次对话，但不会恢复其他项目或已删除的会话', async () => {
    const disk = new Map<string, unknown>()
    bridge.store.set = async (key, value) => { disk.set(key, value) }
    bridge.store.get = async (key) => disk.get(key) as Awaited<ReturnType<typeof bridge.store.get>> ?? null
    await store.getState().init()
    await store.getState().openProject()
    store.getState().createConversation()
    const { activeProjectId, activeConversationId, projects, conversations } = store.getState()
    expect(activeConversationId).not.toBeNull()
    await store.getState().flushPersist()

    const restarted = createWorkspaceStore(bridge)
    await restarted.getState().init()
    expect(restarted.getState()).toMatchObject({ activeProjectId, activeConversationId })

    for (const history of [[], conversations.map((conversation) => ({ ...conversation, projectId: 'another-project' }))]) {
      disk.set('workspace', { projects, activeProjectId, conversations: history, lastActiveConversationByProject: { [activeProjectId!]: activeConversationId } })
      const invalidHistory = createWorkspaceStore(bridge)
      await invalidHistory.getState().init()
      expect(invalidHistory.getState()).toMatchObject({ activeProjectId, activeConversationId: null })
    }
  })

  it('打开文件、编辑、保存（含 BOM 与中文内容）', async () => {
    await store.getState().init()
    await store.getState().openProject()
    const s = store.getState()
    const filePath = `${MOCK_PROJECT_ROOT}\\units\\rifle.txt`
    await s.openFile(filePath)
    expect(store.getState().activeTabId).not.toBeNull()
    const tabId = store.getState().activeTabId!
    expect(store.getState().openTabs[0].path).toBe(filePath)

    // 编辑 → 脏标记
    store.getState().updateTabContent(tabId, store.getState().openTabs[0].content + '\n# 中文注释')
    expect(store.getState().openTabs[0].dirty).toBe(true)

    // 保存 → 干净
    await store.getState().saveTab(tabId)
    expect(store.getState().openTabs[0].dirty).toBe(false)

    // 重新读取验证写回成功（用同一个桥实例，内存文件系统保持一致）
    const reloaded = await bridge.project.readFile(MOCK_PROJECT_ROOT, filePath)
    expect(reloaded.content).toContain('中文注释')
  })

  it('编辑历史：同一标签可撤销/重做，并正确更新 dirty', async () => {
    await store.getState().init()
    await store.getState().openProject()
    await store.getState().openFile(`${MOCK_PROJECT_ROOT}\\units\\rifle.txt`)
    const tabId = store.getState().activeTabId!
    const original = store.getState().openTabs[0].content
    const first = `${original}\\n# 第一次`
    const second = `${first}\\n# 第二次`
    store.getState().updateTabContent(tabId, first)
    store.getState().updateTabContent(tabId, second)
    expect(store.getState().canUndoTab(tabId)).toBe(true)
    store.getState().undoTab(tabId)
    expect(store.getState().openTabs[0].content).toBe(first)
    expect(store.getState().openTabs[0].dirty).toBe(true)
    expect(store.getState().canRedoTab(tabId)).toBe(true)
    store.getState().undoTab(tabId)
    expect(store.getState().openTabs[0].content).toBe(original)
    expect(store.getState().openTabs[0].dirty).toBe(false)
    store.getState().redoTab(tabId)
    store.getState().redoTab(tabId)
    expect(store.getState().openTabs[0].content).toBe(second)
    expect(store.getState().openTabs[0].dirty).toBe(true)
  })

  it('编辑历史：撤销后新编辑清空 redo，标签之间历史隔离', async () => {
    await store.getState().init()
    await store.getState().openProject()
    await store.getState().openFile(`${MOCK_PROJECT_ROOT}\\units\\rifle.txt`)
    const firstId = store.getState().activeTabId!
    const firstOriginal = store.getState().openTabs[0].content
    store.getState().updateTabContent(firstId, `${firstOriginal}\\n# A`)
    store.getState().undoTab(firstId)
    store.getState().updateTabContent(firstId, `${firstOriginal}\\n# A2`)
    expect(store.getState().canRedoTab(firstId)).toBe(false)
    await store.getState().openFile(`${MOCK_PROJECT_ROOT}\\units\\tank.txt`)
    const secondId = store.getState().activeTabId!
    const secondOriginal = store.getState().openTabs.find((tab) => tab.id === secondId)!.content
    store.getState().updateTabContent(secondId, `${secondOriginal}\\n# B`)
    store.getState().undoTab(firstId)
    expect(store.getState().openTabs.find((tab) => tab.id === firstId)!.content).toBe(firstOriginal)
    expect(store.getState().openTabs.find((tab) => tab.id === secondId)!.content).toContain('# B')
  })

  it('多标签：关闭中间标签后当前文档仍正确', async () => {
    await store.getState().init()
    await store.getState().openProject()
    const s = store.getState()
    const paths = [`${MOCK_PROJECT_ROOT}\\mod.json`, `${MOCK_PROJECT_ROOT}\\units\\rifle.txt`, `${MOCK_PROJECT_ROOT}\\units\\tank.txt`]
    for (const p of paths) await s.openFile(p)
    expect(store.getState().openTabs.length).toBe(3)

    // 激活第一个标签，关闭中间的第二个 → 当前应回到第一个
    store.getState().setActiveTabId(store.getState().openTabs[0].id)
    store.getState().closeTab(store.getState().openTabs[1].id)
    expect(store.getState().openTabs.length).toBe(2)
    expect(store.getState().activeTabId).toBe(store.getState().openTabs[0].id)
    expect(store.getState().openTabs[0].name).toBe('mod.json')
  })

  it('新建文件/文件夹/重命名/删除', async () => {
    await store.getState().init()
    await store.getState().openProject()
    const s = store.getState()
    await s.createFile(MOCK_PROJECT_ROOT, '新单位.txt')
    await s.createFolder(MOCK_PROJECT_ROOT, '新文件夹')
    const names = (store.getState().treeRoot?.children ?? []).map((n) => n.name)
    expect(names).toContain('新单位.txt')
    expect(names).toContain('新文件夹')

    await s.renameItem(`${MOCK_PROJECT_ROOT}\\新单位.txt`, '改名单位.txt')
    const after = (store.getState().treeRoot?.children ?? []).map((n) => n.name)
    expect(after).toContain('改名单位.txt')
    expect(after).not.toContain('新单位.txt')

    await s.deleteItem(`${MOCK_PROJECT_ROOT}\\新文件夹`)
    const final = (store.getState().treeRoot?.children ?? []).map((n) => n.name)
    expect(final).not.toContain('新文件夹')
  })

  it('重命名/删除时同步单位库打开的正斜杠标签（分隔符差异回归）', async () => {
    await store.getState().init()
    await store.getState().openProject()
    // 单位库/扫描结果给相对路径，openFile 会拼成「根反斜杠 + /units/rifle.txt」的混合写法
    await store.getState().openFile('units/rifle.txt')
    expect(store.getState().openTabs[0].path).toContain('/units/rifle.txt')

    await store.getState().renameItem(`${MOCK_PROJECT_ROOT}\\units\\rifle.txt`, 'rifle2.txt')
    const renamed = store.getState().openTabs[0]
    expect(renamed.path.replace(/\\/g, '/')).toContain('/units/rifle2.txt')
    expect(renamed.name).toBe('rifle2.txt')

    // 删除文件时，同名的正斜杠标签也必须被关闭（否则保存会重新写出已删除的文件）
    store.getState().closeTab(renamed.id)
    await store.getState().openFile('units/tank.txt')
    expect(store.getState().openTabs).toHaveLength(1)
    await store.getState().deleteItem(`${MOCK_PROJECT_ROOT}\\units\\tank.txt`)
    expect(store.getState().openTabs).toHaveLength(0)
  })

  it('刷新项目树后仍可正常工作', async () => {
    await store.getState().init()
    await store.getState().openProject()
    await store.getState().refreshTree()
    expect(store.getState().treeRoot?.children?.length).toBeGreaterThan(0)
  })

  it('打开已损坏中文键：reloadTab 只内存修复且不写盘', async () => {
    const DATA_DIR = path.resolve(__dirname, '../public/data')
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const rel = String(url).replace(/^\.?\//, '').replace(/^data\//, '')
        const file = path.resolve(DATA_DIR, rel)
        if (file !== DATA_DIR && !file.startsWith(DATA_DIR + path.sep)) throw new Error('测试夹具：路径越出数据目录')
        return { ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(file, 'utf8')) } as unknown as Response
      }),
    )
    reloadCodeData()
    await loadCodeData()
    try {
      const broken: MockFileSpec[] = [{
        path: `${MOCK_PROJECT_ROOT}\\units\\broken-reload.ini`,
        content: '[隐藏行动_治疗友军2]\nautoTrigger:true\nisbuilder:true',
      }]
      bridge = createMockBridge(broken)
      store = createWorkspaceStore(bridge)
      await store.getState().init()
      await store.getState().openProject()
      const filePath = `${MOCK_PROJECT_ROOT}\\units\\broken-reload.ini`
      await store.getState().openFile(filePath)
      const tab = store.getState().openTabs.find((t) => t.path === filePath)!
      // 保留旧追踪回译回归；默认展示已改为源码上的双语装饰。
      store.getState().toggleTranslation(tab.id)
      const before = await bridge.project.readFile(MOCK_PROJECT_ROOT, filePath)
      await store.getState().reloadTab(tab.id)
      const after = await bridge.project.readFile(MOCK_PROJECT_ROOT, filePath)
      const reloaded = store.getState().openTabs.find((t) => t.id === tab.id)!
      expect(after.content).toBe(before.content)
      expect(reloaded.pendingRepair).toBe(true)
      expect(reloaded.dirty).toBe(false)
      expect(reloaded.content).toContain('[隐藏行动_治疗友军2]')
      expect(reloaded.content).toContain('自动触发:真')
    } finally {
      vi.unstubAllGlobals()
      reloadCodeData()
    }
  })

  it('完整单位结构中文显示后保存再加载：字段、节名和值区均保持契约', async () => {
    const DATA_DIR = path.resolve(__dirname, '../public/data')
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const rel = String(url).replace(/^\.?\//, '').replace(/^data\//, '')
      const file = path.resolve(DATA_DIR, rel)
      return { ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(file, 'utf8')) } as unknown as Response
    }))
    reloadCodeData()
    await loadCodeData()
    try {
      const original = [
        '[core]', 'name: 亚洲分部医疗兵', 'isbuilder:true',
        '[graphics]', 'image: medic.png', 'image_shadow:AUTO',
        '[attack]', 'canAttackFlyingUnits:true',
        '[movement]', 'movementType:LAND',
        '[隐藏行动_治疗友军2]', 'autoTrigger:if self.血量(lessThan=120)',
        'addWaypoint_type:move', 'addWaypoint_target_nearestUnit_team:own',
        '[炮塔_枪]', 'x: 1', 'y: 2',
        '[抛射体_子弹]', 'life: 10',
        '[效果_闪光]', 'image: flash.png',
        '# 用户中文描述保留',
      ].join('\n')
      const filePath = `${MOCK_PROJECT_ROOT}\\units\\asia-medical-full.ini`
      bridge = createMockBridge([{ path: filePath, content: original }])
      store = createWorkspaceStore(bridge)
      await store.getState().init()
      await store.getState().openProject()
      await store.getState().openFile(filePath)
      const opened = store.getState().openTabs.find((t) => t.path === filePath)!
      // 显式调用兼容动作，继续验证旧中文显示内容的精确回译。
      store.getState().toggleTranslation(opened.id)
      const tab = store.getState().openTabs.find((t) => t.id === opened.id)!
      expect(tab.content).toContain('自动触发')
      expect(tab.content).toContain('添加路径点动作类型')
      expect(tab.content).toContain('[隐藏行动_治疗友军2]')
      expect(tab.content).toContain('亚洲分部医疗兵')
      expect(await store.getState().saveTab(tab.id)).toBe(true)
      const disk = await bridge.project.readFile(MOCK_PROJECT_ROOT, filePath)
      expect(disk.content).toContain('autoTrigger:if self.hp(lessThan=120)')
      expect(disk.content).toContain('isbuilder:true')
      await store.getState().reloadTab(tab.id)
      expect(store.getState().openTabs.find((t) => t.id === tab.id)?.dirty).toBe(false)
    } finally {
      vi.unstubAllGlobals()
      reloadCodeData()
    }
  })
})

describe('M7 收藏（书签）', () => {
  let store: ReturnType<typeof createWorkspaceStore>
  beforeEach(() => {
    // node 测试环境没有 localStorage：给 mock 桥提供最小实现（持久化验证用）
    const mem = new Map<string, string>()
    ;(globalThis as Record<string, unknown>).localStorage = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => { mem.set(k, v) },
      removeItem: (k: string) => { mem.delete(k) },
      clear: () => { mem.clear() },
      key: (i: number) => [...mem.keys()][i] ?? null,
      get length() { return mem.size },
    }
    store = createWorkspaceStore(createMockBridge())
  })

  it('toggleBookmark 收藏/取消收藏，删除项目文件时同步清理', async () => {
    await store.getState().init()
    await store.getState().openProject()
    const path = `${MOCK_PROJECT_ROOT}\\mod.json`
    const s = store.getState()
    s.toggleBookmark(path, false)
    expect(store.getState().bookmarks.some((b) => b.path === path)).toBe(true)
    expect(s.isBookmarked(path)).toBe(true)

    // 再次切换 = 取消
    store.getState().toggleBookmark(path, false)
    expect(store.getState().bookmarks).toEqual([])

    // 收藏后删除文件 → 收藏自动移除
    store.getState().toggleBookmark(path, false)
    await store.getState().deleteItem(path)
    expect(store.getState().bookmarks.some((b) => b.path === path)).toBe(false)
  })

  it('收藏按项目隔离：切换项目后不串显示', async () => {
    await store.getState().init()
    await store.getState().openProject()
    store.getState().toggleBookmark(`${MOCK_PROJECT_ROOT}\\mod.json`, false)
    expect(store.getState().bookmarks.length).toBe(1)
    // 模拟另一个项目
    store.getState().selectProject(store.getState().projects[0].id)
    // 收藏仍存在但属于原项目；isBookmarked 只认当前项目
    expect(store.getState().bookmarks.length).toBe(1)
    expect(store.getState().isBookmarked(`${MOCK_PROJECT_ROOT}\\mod.json`)).toBe(true)
    // 未激活项目时 isBookmarked 为 false（activeProjectId 为 null 场景）
    store.getState().removeProject(store.getState().projects[0].id)
    expect(store.getState().isBookmarked(`${MOCK_PROJECT_ROOT}\\mod.json`)).toBe(false)
  })

  it('项目有正在运行的 AI 对话时拒绝移除，避免流继续写入已删除对话', async () => {
    await store.getState().init()
    await store.getState().openProject()
    store.getState().createConversation()
    const projectId = store.getState().activeProjectId!
    const conversationId = store.getState().activeConversationId!
    store.setState({ aiStreamingConversationId: conversationId })

    store.getState().removeProject(projectId)

    expect(store.getState().projects.some((project) => project.id === projectId)).toBe(true)
    expect(store.getState().conversations.some((conversation) => conversation.id === conversationId)).toBe(true)
    expect(store.getState().toast).toContain('AI 正在回复中')
  })

  it('移除非活动项目不影响当前项目的标签、文件树与活动状态（回归）', async () => {
    await store.getState().init()
    await store.getState().openProject()
    await store.getState().openFile(`${MOCK_PROJECT_ROOT}\\mod.json`)
    const before = store.getState()
    expect(before.openTabs.length).toBe(1)
    expect(before.activeTabId).not.toBeNull()
    expect(before.treeRoot).not.toBeNull()
    // 模拟另一个（非活动）项目
    const other = { id: 'other-project', name: '其他项目', rootPath: 'D:\\other-mod', createdAt: 1, lastOpenedAt: 1 }
    store.setState({ projects: [...before.projects, other] })
    // 移除非活动项目：此前会连当前项目的 openTabs/treeRoot 一起清空，
    // 且 treeRoot 置 null 后无人刷新，文件面板卡在「正在加载项目文件…」
    store.getState().removeProject(other.id)
    const after = store.getState()
    expect(after.projects.some((p) => p.id === other.id)).toBe(false)
    expect(after.activeProjectId).toBe(before.activeProjectId)
    expect(after.openTabs.length).toBe(1)
    expect(after.activeTabId).toBe(before.activeTabId)
    expect(after.treeRoot).not.toBeNull()
  })

  it('删除文件夹时前缀匹配清理其内部收藏', async () => {
    await store.getState().init()
    await store.getState().openProject()
    store.getState().toggleBookmark(`${MOCK_PROJECT_ROOT}\\units`, true)
    store.getState().toggleBookmark(`${MOCK_PROJECT_ROOT}\\units\\tank.txt`, false)
    expect(store.getState().bookmarks.length).toBe(2)
    await store.getState().deleteItem(`${MOCK_PROJECT_ROOT}\\units`)
    expect(store.getState().bookmarks.length).toBe(0)
  })

  it('书签持久化进 workspace 存储', async () => {
    await store.getState().init()
    await store.getState().openProject()
    store.getState().toggleBookmark(`${MOCK_PROJECT_ROOT}\\mod.json`, false)
    // 等待持久化（300ms 防抖）
    await new Promise((r) => setTimeout(r, 400))
    const bridge = createMockBridge()
    const saved = (await bridge.store.get('workspace')) as { bookmarks?: Array<{ path: string; name: string; projectId: string; isDirectory: boolean }> }
    expect(saved.bookmarks?.length).toBe(1)
    expect(saved.bookmarks![0]).toHaveProperty('projectId')
    expect(saved.bookmarks![0]).toHaveProperty('isDirectory')
  })
})

describe('M8 第二轮审查修复回归', () => {
  let store: ReturnType<typeof createWorkspaceStore>
  let bridge: ReturnType<typeof createMockBridge>
  beforeEach(() => {
    const mem = new Map<string, string>()
    ;(globalThis as Record<string, unknown>).localStorage = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => { mem.set(k, v) },
      removeItem: (k: string) => { mem.delete(k) },
      clear: () => { mem.clear() },
      key: (i: number) => [...mem.keys()][i] ?? null,
      get length() { return mem.size },
    }
    bridge = createMockBridge()
    store = createWorkspaceStore(bridge)
  })

  it('selectProject 点击当前项目不短路清空标签', async () => {
    await store.getState().init()
    await store.getState().openProject()
    await store.getState().openFile(`${MOCK_PROJECT_ROOT}\\mod.json`)
    expect(store.getState().openTabs.length).toBe(1)
    await store.getState().selectProject(store.getState().activeProjectId!)
    expect(store.getState().openTabs.length).toBe(1)
    expect(store.getState().activeTabId).not.toBeNull()
  })

  it('saveTab 被外部修改拦截时返回 false 并标记，reloadTab 恢复磁盘内容', async () => {
    await store.getState().init()
    await store.getState().openProject()
    const filePath = `${MOCK_PROJECT_ROOT}\\units\\rifle.txt`
    await store.getState().openFile(filePath)
    const tabId = store.getState().activeTabId!

    // 外部直接改文件（绕过 store），内容长度变化 → mtimeMs 变化 → 保存被拦截
    await bridge.project.writeFile(MOCK_PROJECT_ROOT, filePath, '外部修改后的新内容', { hasBom: false })
    const ok = await store.getState().saveTab(tabId)
    expect(ok).toBe(false)
    expect(store.getState().openTabs.find((t) => t.id === tabId)?.externalChanged).toBe(true)

    // 重新加载：回到磁盘最新内容，清掉标记
    await store.getState().reloadTab(tabId)
    const tab = store.getState().openTabs.find((t) => t.id === tabId)!
    expect(tab.content).toBe('外部修改后的新内容')
    expect(tab.externalChanged).toBe(false)
    expect(tab.dirty).toBe(false)
  })

  it('删除活动标签对应文件后 activeTabId 回退到相邻标签', async () => {
    await store.getState().init()
    await store.getState().openProject()
    const a = `${MOCK_PROJECT_ROOT}\\mod.json`
    const b = `${MOCK_PROJECT_ROOT}\\units\\rifle.txt`
    await store.getState().openFile(a)
    await store.getState().openFile(b)
    const firstId = store.getState().openTabs[0].id
    store.getState().setActiveTabId(store.getState().openTabs[1].id)
    await store.getState().deleteItem(b)
    expect(store.getState().openTabs.length).toBe(1)
    expect(store.getState().activeTabId).toBe(firstId)

    // 删除最后一个活动标签 → null（编辑器回欢迎页，不空白）
    await store.getState().deleteItem(a)
    expect(store.getState().openTabs.length).toBe(0)
    expect(store.getState().activeTabId).toBeNull()
  })
})
