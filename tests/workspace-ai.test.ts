/**
 * AI 消息流测试（第一线 ②：补核心链路测试——sendAiMessage/respondApproval）。
 * 之前 store 的 AI 流（发消息→工具调用→审批→写后质检→完成）零测试；
 * 这里用 Mock 桥 + 自定义事件序列模拟完整 AI 会话。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createWorkspaceStore } from '../src/stores/workspace'
import { createMockBridge } from '../src/services/mockBridge'
import type { AiLintItem, AiStreamEvent } from '../src/types/ai'
import { groupAiTurnWrites, interruptedTurnDraft } from '../src/utils/conversation'

// M26 审查修复（M1）+ M26-3：写后质检链路真实可测——mock checkAiWrittenFile 返回固定问题，
// 断言其挂到对应 writeFile 工具卡片上、并触发自纠反馈（真实实现依赖主进程文件，测试环境读不到）
const qualityMock = vi.hoisted(() => ({
  checkAiWrittenFile: vi.fn(async (_root: string, relPath: string): Promise<AiLintItem[] | null> =>
    /\.(ini|template)$/i.test(relPath)
      ? [{ line: 3, message: '血量超出推荐范围', severity: 'warning' as const, suggestion: '调低 maxHp' }]
      : null,
  ),
}))

vi.mock('../src/features/ai/aiQualityCheck', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/features/ai/aiQualityCheck')>(),
  checkAiWrittenFile: qualityMock.checkAiWrittenFile,
}))

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** node 测试环境没有 localStorage：mock 桥的存储/用量统计依赖它 */
function setupLocalStorage(): void {
  const mem = new Map<string, string>()
  ;(globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => { mem.set(k, v) },
    removeItem: (k: string) => { mem.delete(k) },
    clear: () => { mem.clear() },
    key: (i: number) => [...mem.keys()][i] ?? null,
    get length() { return mem.size },
  }
}

describe('AI 消息流（sendAiMessage）', () => {
  let bridge: ReturnType<typeof createMockBridge>
  let store: ReturnType<typeof createWorkspaceStore>
  let convId: string
  /** 测试自持的 AI 事件监听器（模拟主进程推送） */
  let listeners: Set<(e: AiStreamEvent) => void>
  let emit: (e: AiStreamEvent) => void

  beforeEach(async () => {
    qualityMock.checkAiWrittenFile.mockClear()
    setupLocalStorage()
    bridge = createMockBridge()
    store = createWorkspaceStore(bridge)
    await store.getState().init()
    await store.getState().openProject()
    store.getState().createConversation()
    convId = store.getState().conversations[0].id

    listeners = new Set()
    emit = (e) => listeners.forEach((l) => l(e))
    bridge.ai.onAiEvent = (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    }
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('全链路：流式回复 → 工具调用 → 审批 → 写后质检 → 自纠反馈 → 完成', async () => {
    let approvedPayload: { id: string; approved: boolean } | null = null
    let releaseApproval!: () => void
    const approvalResolved = new Promise<void>((resolve) => { releaseApproval = resolve })
    const feedbackLint = vi.fn(async (_msg: string) => true)
    bridge.ai.approve = async (r) => {
      approvedPayload = r
      releaseApproval()
      return true
    }
    bridge.ai.feedbackLint = feedbackLint
    bridge.ai.stream = async () => {
      emit({ type: 'delta', text: '好的，我来创建。' })
      await sleep(5)
      emit({ type: 'tool_start', name: 'writeFile', args: { path: 'units/new.ini', content: '[core]\nname="新单位"\n' } })
      await sleep(5)
      emit({ type: 'approval_request', id: 'appr-1', tool: 'writeFile', path: 'units/new.ini', contentPreview: '[core]', contentLength: 22, diff: null, diffSummary: null, oldExists: false, newFile: true })
      // 主进程会在审批响应前暂停工具链；保持弹窗打开，避免 done 事件抢先清除状态。
      await approvalResolved
      emit({ type: 'tool_end', name: 'writeFile', ok: true, summary: '已新增 units/new.ini', path: 'units/new.ini', snapshotId: 'snap-1', snapshotSkipped: false })
      emit({ type: 'review_writes' })
      await vi.waitFor(() => expect(feedbackLint).toHaveBeenCalledTimes(1))
      emit({ type: 'done', fullText: '写好了' })
      return { outcome: 'completed' as const }
    }

    const send = store.getState().sendAiMessage(convId, '帮我新建一个单位')

    // 审批弹窗出现：内容预览 + 新文件标记
    await vi.waitFor(() => expect(store.getState().pendingApproval?.id).toBe('appr-1'))
    expect(store.getState().pendingApproval?.newFile).toBe(true)
    expect(store.getState().pendingApproval?.path).toBe('units/new.ini')

    // 用户批准 → 主进程收到审批响应
    await store.getState().respondApproval(true)
    expect(approvedPayload).toMatchObject({ id: 'appr-1', approved: true })

    await send
    // 写后质检是异步 IIFE（不阻塞流）：给一点时间让 lint 结果挂到工具卡片
    await sleep(80)

    const conv = store.getState().conversations.find((c) => c.id === convId)!
    // 消息：用户 + AI 流式填充
    expect(conv.messages.map((m) => m.role)).toEqual(['user', 'assistant'])
    expect(conv.messages[0].content).toBe('帮我新建一个单位')
    expect(conv.messages[1].content).toContain('好的，我来创建')
    // 工具卡片：tool_start（content 已剥离防持久化膨胀）+ tool_end（带快照 id）
    const starts = (conv.toolEvents ?? []).filter((t) => t.type === 'tool_start')
    expect(starts.length).toBe(1)
    expect(starts[0].args).not.toHaveProperty('content')
    expect(starts[0].args).toHaveProperty('path')
    const ends = (conv.toolEvents ?? []).filter((t) => t.type === 'tool_end')
    expect(ends.length).toBe(1)
    expect(ends[0].ok).toBe(true)
    expect(ends[0].path).toBe('units/new.ini')
    expect(ends[0].snapshotId).toBe('snap-1')
    // 写后质检结果挂到本次 writeFile 的工具卡片上（文件 + 行号 + 建议）
    expect(ends[0].lint).toEqual([
      { line: 3, message: '血量超出推荐范围', severity: 'warning', suggestion: '调低 maxHp' },
    ])
    // M26-3 自纠闭环：质检问题已回传给主进程（格式化后的修正指令，含行号与 writeFile 提示）
    expect(feedbackLint).toHaveBeenCalledTimes(1)
    const feedback = String(feedbackLint.mock.calls[0][0])
    expect(feedback).toContain('第3行')
    expect(feedback).toContain('血量超出推荐范围')
    expect(feedback).toContain('writeFile')
    // 流结束：锁释放、审批清空
    expect(store.getState().aiStreamingConversationId).toBeNull()
    expect(store.getState().pendingApproval).toBeNull()
  })

  it('质检无问题时回传空串（立即释放主进程等待窗口，不触发修正）', async () => {
    const feedbackLint = vi.fn(async (_msg: string) => true)
    bridge.ai.feedbackLint = feedbackLint
    qualityMock.checkAiWrittenFile.mockResolvedValueOnce([])
    bridge.ai.stream = async () => {
      emit({ type: 'tool_start', toolCallId: 'write-ok', name: 'writeFile', args: { path: 'units/ok.ini', content: '[core]' } })
      await sleep(5)
      emit({ type: 'tool_end', toolCallId: 'write-ok', name: 'writeFile', ok: true, summary: '已修改 units/ok.ini', path: 'units/ok.ini', snapshotId: 's1', snapshotSkipped: false })
      emit({ type: 'review_writes' })
      await vi.waitFor(() => expect(feedbackLint).toHaveBeenCalledTimes(1))
      emit({ type: 'done', fullText: '完成' })
      return { outcome: 'completed' as const }
    }
    await store.getState().sendAiMessage(convId, '写个文件')
    await sleep(80)
    expect(feedbackLint).toHaveBeenCalledWith('', expect.any(String), 'write-ok')
    const ends = (store.getState().conversations.find((c) => c.id === convId)!.toolEvents ?? []).filter((t) => t.type === 'tool_end')
    expect(ends[0].lint).toBeUndefined() // 无问题：不挂 lint 卡片
  })

  it('等整批落盘后只扫描一次，未保存的中间版本不质检，反馈区分同一行的不同文件', async () => {
    let unitNames = ['carrier']
    const scanResources = vi.fn(async () => ({ files: [], unitNames: [...unitNames] }))
    bridge.mod.scanResources = scanResources
    const feedbackLint = vi.fn(async (_msg: string, _requestId?: string, _toolCallId?: string) => true)
    bridge.ai.feedbackLint = feedbackLint
    bridge.ai.stream = async () => {
      const write = (id: string, path: string) => emit({ type: 'tool_end', toolCallId: id, name: 'writeFile', ok: true, summary: '已写入', path })
      write('carrier-old', 'units/carrier.ini')
      await Promise.resolve()
      expect(qualityMock.checkAiWrittenFile).not.toHaveBeenCalled()
      expect(scanResources).not.toHaveBeenCalled()
      unitNames = ['carrier', 'heavyTank']
      write('tank', 'units/tank.ini')
      write('carrier-final', '/units/./carrier.ini')
      emit({ type: 'review_writes' })
      await vi.waitFor(() => expect(feedbackLint).toHaveBeenCalledTimes(3))
      return { outcome: 'completed' as const }
    }
    await store.getState().sendAiMessage(convId, '让航母生产新建的坦克')
    expect(scanResources).toHaveBeenCalledTimes(1)
    expect(qualityMock.checkAiWrittenFile).toHaveBeenCalledTimes(2)
    expect(qualityMock.checkAiWrittenFile).toHaveBeenCalledWith(expect.any(String), '/units/./carrier.ini', expect.objectContaining({ unitNames: new Set(['carrier', 'heavyTank']) }))
    expect(feedbackLint).toHaveBeenCalledWith('', expect.any(String), 'carrier-old')
    expect(feedbackLint).toHaveBeenCalledWith(expect.stringContaining('units/tank.ini'), expect.any(String), 'tank')
    expect(feedbackLint).toHaveBeenCalledWith(expect.stringContaining('units/./carrier.ini'), expect.any(String), 'carrier-final')
    const cards = store.getState().conversations[0].toolEvents ?? []
    expect(cards.filter((t) => t.lint).map((t) => t.toolCallId).sort()).toEqual(['carrier-final', 'tank'])
  })

  it('自纠改写同一个配置时保留两次写入和快照，只展示最终版本的诊断，不再反馈', async () => {
    const feedbackLint = vi.fn(async (_msg: string) => true)
    bridge.ai.feedbackLint = feedbackLint
    const finalFinding = { line: 8, message: '仍有未核对的引用', severity: 'warning' as const, suggestion: '' }
    qualityMock.checkAiWrittenFile
      .mockResolvedValueOnce([{ line: 3, message: '首批问题', severity: 'error', suggestion: '' }])
      .mockResolvedValueOnce([finalFinding])
    bridge.ai.stream = async () => {
      emit({ type: 'tool_end', toolCallId: 'initial', name: 'writeFile', ok: true, summary: '已写入', path: 'units/coil.ini', snapshotId: 'initial-snapshot' })
      emit({ type: 'review_writes' })
      await vi.waitFor(() => expect(feedbackLint).toHaveBeenCalledWith(expect.stringContaining('首批问题'), expect.any(String), 'initial'))
      emit({ type: 'tool_end', toolCallId: 'repair', name: 'applyDiff', ok: true, summary: '已修正', path: '/units/./coil.ini', snapshotId: 'repair-snapshot' })
      return { outcome: 'completed' as const }
    }

    await store.getState().sendAiMessage(convId, '修复线圈单位')
    const cards = () => store.getState().conversations[0].toolEvents?.filter((event) => event.type === 'tool_end') ?? []
    await vi.waitFor(() => expect(cards().find((card) => card.toolCallId === 'repair')?.lint).toEqual([finalFinding]))
    expect(cards()).toMatchObject([
      { toolCallId: 'initial', ok: true, snapshotId: 'initial-snapshot' },
      { toolCallId: 'repair', ok: true, snapshotId: 'repair-snapshot' },
    ])
    expect(cards()[0].lint).toBeUndefined()
    expect(qualityMock.checkAiWrittenFile).toHaveBeenCalledTimes(2)
    expect(feedbackLint).toHaveBeenCalledTimes(1)
  })

  it('停止后仍检查已经落盘的配置，不反馈、不等待检查才解锁', async () => {
    const feedbackLint = vi.fn(async (_msg: string) => true)
    bridge.ai.feedbackLint = feedbackLint
    const finding = { line: 2, message: '磁盘版本存在问题', severity: 'error' as const, suggestion: '' }
    let finishCheck!: () => void
    qualityMock.checkAiWrittenFile.mockImplementationOnce(() =>
      new Promise((resolve) => { finishCheck = () => resolve([finding]) }),
    )
    bridge.ai.stream = async () => {
      emit({ type: 'tool_end', toolCallId: 'saved', name: 'writeFile', ok: true, summary: '已写入', path: 'units/coil.ini', snapshotId: 'before-stop' })
      return { outcome: 'stopped' as const }
    }

    await store.getState().sendAiMessage(convId, '修改线圈单位')
    expect(store.getState().aiStreamingConversationId).toBeNull()
    expect(store.getState().conversations[0].messages.at(-1)?.outcome).toBe('stopped')
    await vi.waitFor(() => expect(qualityMock.checkAiWrittenFile).toHaveBeenCalledTimes(1))
    finishCheck()
    await vi.waitFor(() => expect(store.getState().conversations[0].toolEvents?.[0]).toMatchObject({
      ok: true, snapshotId: 'before-stop', lint: [finding],
    }))
    expect(feedbackLint).not.toHaveBeenCalled()
  })

  it('只读 rustDiagnostics 保存结构化卡片数据且不触发写后自纠', async () => {
    const feedbackLint = vi.fn(async (_msg: string) => true)
    bridge.ai.feedbackLint = feedbackLint
    const rustDiagnostics = {
      source: 'disk' as const,
      path: 'units/bad.ini',
      count: 1,
      truncated: false,
      diagnostics: [{ source: 'disk' as const, line: 2, column: 1, message: '未知键', severity: 'warning' as const, suggestion: '检查键名' }],
    }
    bridge.ai.stream = async () => {
      emit({ type: 'tool_start', name: 'rustDiagnostics', args: { path: 'units/bad.ini' } })
      emit({ type: 'tool_end', name: 'rustDiagnostics', ok: true, summary: '检查磁盘版本：1 条诊断', rustDiagnostics })
      emit({ type: 'done', fullText: '检查完成' })
      return { outcome: 'completed' as const }
    }
    await store.getState().sendAiMessage(convId, '检查这个配置')
    const ended = (store.getState().conversations.find((c) => c.id === convId)!.toolEvents ?? []).find((t) => t.type === 'tool_end')
    expect(ended?.rustDiagnostics).toEqual(rustDiagnostics)
    expect(feedbackLint).not.toHaveBeenCalled()
    expect(qualityMock.checkAiWrittenFile).not.toHaveBeenCalled()
  })

  it.each([
    ['unitName', { path: 'units/tank/tank.ini', line: 2, text: 'name: heavyTank' }, '单位内部名「heavyTank」（units）：1 处直接声明（未检查继承或别名）\nunits/tank/tank.ini:2 name: heavyTank'],
    ['unitReference', { path: 'units/carrier.ini', line: 4, section: 'action_deploy', text: 'spawnUnits: heavyTank' }, '单位引用「heavyTank」（units）：1 处字面引用（不代表运行时生效）\nunits/carrier.ini:4 [action_deploy] spawnUnits: heavyTank'],
  ] as const)('资源、搜索（%s）、模板和范围诊断随会话保存，重启续聊仍有文件及行号，不执行写后质检', async (mode, hit, searchEvidence) => {
    const unitAssetCheck = {
      source: 'disk' as const, path: 'units/tank/tank.ini', counts: { found: 1, missing: 1, unchecked: 0 }, truncated: false,
      issues: [{ line: 8, status: 'missing' as const, message: '[graphics] image → units/tank/missing.png（文件缺失）' }],
      previews: [{ line: 9, message: '[graphics] image_turret → units/tank/turret.png（文件存在）', targetPath: 'units/tank/turret.png' }],
    }
    const projectTextSearch = {
      source: 'disk' as const, mode, query: 'heavyTank', scope: 'units', moreMatches: false, incomplete: false,
      hits: [hit],
    }
    const unitTemplateTrace = {
      source: 'disk' as const, path: 'units/tank/tank.ini', truncated: false,
      field: { label: '[graphics] image', status: 'found' as const },
      entries: [
        { path: 'units/tank/base.template', line: 3, message: '选中的原始声明：[graphics] image = missing.png' },
        { message: '最近的目录模板 → all-units.template', targetPath: 'all-units.template' },
      ],
    }
    const rustDiagnostics = {
      source: 'disk' as const, path: 'units/tank/tank.ini', range: { startLine: 5, endLine: 9 }, count: 1, truncated: false,
      semantics: 'direct' as const,
      diagnostics: [{ source: 'disk' as const, line: 7, column: 1, message: '生命值不能为负数', severity: 'error' as const, suggestion: '改成 ≥ 0 的数值', ruleId: 'checkPositiveCoreStats' }],
    }
    bridge.ai.stream = async () => {
      emit({ type: 'tool_end', name: 'checkUnitAssets', ok: true, summary: '图片与音效核对完成', unitAssetCheck })
      emit({ type: 'tool_end', name: 'grepInProject', ok: true, summary: '搜索磁盘文本完成', projectTextSearch })
      emit({ type: 'tool_end', name: 'traceUnitTemplates', ok: true, summary: '模板追踪完成', unitTemplateTrace })
      emit({ type: 'tool_end', name: 'rustDiagnostics', ok: true, summary: '检查磁盘版本第 5–9 行', rustDiagnostics })
      return { outcome: 'completed' }
    }
    await store.getState().sendAiMessage(convId, '坦克的贴图为什么没显示？')
    await store.getState().flushPersist()
    const restarted = createWorkspaceStore(bridge)
    await restarted.getState().init()

    const history = restarted.getState().conversations.find((c) => c.id === convId)?.toolEvents
    expect(history?.find((t) => t.name === 'checkUnitAssets')?.unitAssetCheck).toEqual(unitAssetCheck)
    expect(history?.find((t) => t.name === 'grepInProject')?.projectTextSearch).toEqual(projectTextSearch)
    expect(history?.find((t) => t.name === 'traceUnitTemplates')?.unitTemplateTrace).toEqual(unitTemplateTrace)
    expect(history?.find((t) => t.name === 'rustDiagnostics')?.rustDiagnostics).toEqual(rustDiagnostics)

    const nextStream = vi.fn<typeof bridge.ai.stream>().mockResolvedValue({ outcome: 'completed' })
    bridge.ai.stream = nextStream
    await restarted.getState().sendAiMessage(convId, '上次提到的声明在哪个文件？')
    const nextRequest = nextStream.mock.calls[0][0]
    expect(nextRequest).toMatchObject({ recentDiskEvidence: [
      expect.stringContaining('units/tank/tank.ini:8 [graphics] image → units/tank/missing.png'),
      expect.stringContaining(searchEvidence),
      expect.stringContaining('units/tank/base.template:3 选中的原始声明：[graphics] image = missing.png'),
      expect.stringContaining('配置诊断（含直接声明的数值检查，不展开模板或变量）：units/tank/tank.ini 第 5–9 行；1 条\nunits/tank/tank.ini:7 [error] 生命值不能为负数'),
    ] })
    expect(qualityMock.checkAiWrittenFile).not.toHaveBeenCalled()
  })

  it('重开对话后可引用指定配置诊断，只附所选条目的旧磁盘位置和建议', async () => {
    const path = 'units/tank.ini'
    const diagnostics = [
      { source: 'disk' as const, severity: 'warning' as const, line: 4, column: 1, message: '先核对字段名', suggestion: '查代码表' },
      { source: 'disk' as const, severity: 'error' as const, line: 4, column: 8, message: '生命值不能为负数',
        suggestion: '改为非负值', ruleId: 'checkPositiveCoreStats', evidence: 'maxHp: -10' },
    ]
    bridge.ai.stream = async () => {
      emit({ type: 'tool_end', name: 'rustDiagnostics', ok: true, summary: '两条诊断',
        rustDiagnostics: { source: 'disk', path, diagnostics, count: diagnostics.length, truncated: false } })
      return { outcome: 'completed' }
    }
    await store.getState().sendAiMessage(convId, '检查坦克配置')
    await store.getState().flushPersist()
    const restarted = createWorkspaceStore(bridge)
    await restarted.getState().init()
    const stream = vi.fn<typeof bridge.ai.stream>().mockResolvedValue({ outcome: 'completed' })
    bridge.ai.stream = stream
    const tool = restarted.getState().conversations.find((c) => c.id === convId)?.toolEvents?.[0]
    expect(tool?.rustDiagnostics?.diagnostics).toEqual(diagnostics)
    expect(restarted.getState().addAiToolFindingDraft(convId, tool!.id, 2)).toBe(false)
    expect(restarted.getState().addAiToolFindingDraft(convId, tool!.id, 1)).toBe(true)
    expect(restarted.getState().addAiToolFindingDraft(convId, tool!.id, 1)).toBe(true)
    const reference = { kind: 'modCheck', source: '配置诊断', severity: 'error', message: '生命值不能为负数',
      locations: [{ path, line: 4, column: 8 }], ruleId: 'checkPositiveCoreStats', suggestion: '改为非负值' }
    expect(restarted.getState().aiContextDrafts[convId]).toEqual([reference])
    expect(stream).not.toHaveBeenCalled()

    await restarted.getState().sendAiMessage(convId, '只解释这一条', restarted.getState().aiContextDrafts[convId])
    expect(stream.mock.calls[0][0].messages.at(-1)).toMatchObject({ content: '只解释这一条', contextReference: reference })
  })

  it('重开对话后保留真实的读取回执，并以范围和路径续聊', async () => {
    const diskRead = {
      source: 'disk' as const, path: 'units/tank/tank.ini', truncated: true,
      range: { startLine: 7, endLine: 7, totalLines: 32, partialLine: true as const },
    }
    const summary = '读取磁盘：第 7–7 行（共 32 行；末行仅读到行首）'
    bridge.ai.stream = async () => {
      emit({ type: 'tool_end', name: 'readFile', ok: true, summary, diskRead })
      return { outcome: 'completed' }
    }
    await store.getState().sendAiMessage(convId, '读一下坦克的攻击配置')
    await store.getState().flushPersist()
    const restarted = createWorkspaceStore(bridge)
    await restarted.getState().init()
    expect(restarted.getState().conversations.find((c) => c.id === convId)?.toolEvents?.[0]?.diskRead).toEqual(diskRead)

    const nextStream = vi.fn<typeof bridge.ai.stream>().mockResolvedValue({ outcome: 'completed' })
    bridge.ai.stream = nextStream
    await restarted.getState().sendAiMessage(convId, '接着读剩下的行')
    const previous = nextStream.mock.calls[0][0].messages.find((message) => message.role === 'assistant')
    expect(previous?.toolActions).toEqual([{ name: 'readFile', path: 'units/tank/tank.ini', ok: true, summary }])
    expect(nextStream.mock.calls[0][0].recentDiskEvidence).toBeUndefined()
  })

  it('重开对话后，仍保留节大纲分页、跳转行号与续聊证据', async () => {
    const sectionOutline = {
      source: 'disk' as const, path: 'units/tank/tank.ini', startLine: 10, nextStartLine: 190,
      sections: [{ name: 'turret_1', line: 12 }],
    }
    bridge.ai.stream = async () => {
      emit({ type: 'tool_end', name: 'sectionOutline', ok: true, summary: '配置节大纲', sectionOutline })
      return { outcome: 'completed' }
    }
    await store.getState().sendAiMessage(convId, '找一下坦克的炮塔配置')
    await store.getState().flushPersist()
    const restarted = createWorkspaceStore(bridge)
    await restarted.getState().init()
    expect(restarted.getState().conversations.find((c) => c.id === convId)?.toolEvents?.[0]?.sectionOutline).toEqual(sectionOutline)

    const nextStream = vi.fn<typeof bridge.ai.stream>().mockResolvedValue({ outcome: 'completed' })
    bridge.ai.stream = nextStream
    await restarted.getState().sendAiMessage(convId, '刚才找到的节在哪？')
    expect(nextStream.mock.calls[0][0].recentDiskEvidence).toEqual([
      '配置节大纲：units/tank/tank.ini，从第 10 行起；1 个节；可从第 190 行继续\nunits/tank/tank.ini:12 [turret_1]',
    ])
  })

  it('重开时保留文件名搜索的路径，并在续聊区分未查正文、列表不完整', async () => {
    const projectFileSearch = {
      source: 'disk' as const, query: 'tank', truncated: true,
      matches: ['units/a/tank.ini', 'units/b/tank.ini', 'units/tank.png'],
    }
    bridge.ai.stream = async () => {
      emit({ type: 'tool_end', name: 'searchInProject', ok: true, summary: '搜索项目文件名', projectFileSearch })
      return { outcome: 'completed' }
    }
    await store.getState().sendAiMessage(convId, '找所有坦克文件')
    await store.getState().flushPersist()
    const restarted = createWorkspaceStore(bridge)
    await restarted.getState().init()
    expect(restarted.getState().conversations.find((c) => c.id === convId)?.toolEvents?.[0]?.projectFileSearch).toEqual(projectFileSearch)

    const nextStream = vi.fn<typeof bridge.ai.stream>().mockResolvedValue({ outcome: 'completed' })
    bridge.ai.stream = nextStream
    await restarted.getState().sendAiMessage(convId, '给我上次找到的两个配置路径')
    expect(nextStream.mock.calls[0][0].recentDiskEvidence).toEqual([
      '文件名或路径「tank」：3 个文件；原搜索结果不完整（未查正文）\nunits/a/tank.ini\nunits/b/tank.ini\nunits/tank.png',
    ])
  })

  it('只引用用户选中的磁盘搜索结果，不自动发送，并在重启后续聊', async () => {
    const hit = { path: 'units/factory.ini', line: 21, text: 'name: scout', section: 'canBuild_scout' }
    bridge.ai.stream = async () => {
      emit({ type: 'tool_end', name: 'searchInProject', ok: true, summary: '搜索路径', projectFileSearch: {
        source: 'disk', query: 'scout', matches: ['backup/scout.ini', 'units/scout.ini'], truncated: false,
      } })
      emit({ type: 'tool_end', name: 'grepInProject', ok: true, summary: '搜索单位引用', projectTextSearch: {
        source: 'disk', mode: 'unitReference', query: 'scout', hits: [hit], moreMatches: true, incomplete: false,
      } })
      return { outcome: 'completed' }
    }
    await store.getState().sendAiMessage(convId, '查侦察车')
    await store.getState().flushPersist()
    const reopened = createWorkspaceStore(bridge)
    await reopened.getState().init()
    const state = reopened.getState()
    const [paths, hits] = state.conversations.find((c) => c.id === convId)!.toolEvents!
    const follow = vi.fn<typeof bridge.ai.stream>().mockResolvedValue({ outcome: 'completed' })
    bridge.ai.stream = follow
    const other = state.createConversation()!
    expect(state.addAiToolFindingDraft(other, paths.id, 1)).toBe(false)
    expect(state.addAiToolFindingDraft(convId, paths.id, 2)).toBe(false)
    reopened.setState({ activeProjectId: 'other-project' })
    expect(state.addAiToolFindingDraft(convId, paths.id, 1)).toBe(false)
    reopened.setState({ activeProjectId: state.activeProjectId })
    state.selectConversation(convId)
    expect(state.addAiToolFindingDraft(convId, paths.id, 1)).toBe(true)
    expect(state.addAiToolFindingDraft(convId, hits.id, 0)).toBe(true)
    expect(state.addAiToolFindingDraft(convId, hits.id, 0)).toBe(true)
    const expected = [
      { kind: 'diskSearch', mode: 'path', query: 'scout', path: 'units/scout.ini' },
      { kind: 'diskSearch', mode: 'unitReference', query: 'scout', path: hit.path, match: { line: hit.line, text: hit.text, section: hit.section } },
    ]
    const draft = reopened.getState().aiContextDrafts[convId]
    expect(draft).toEqual(expected)
    expect(follow).not.toHaveBeenCalled()
    await state.sendAiMessage(convId, '核对这个工厂的建造配置', draft)
    expect(follow.mock.calls[0][0].messages.at(-1)?.contextReferences).toEqual(expected)
    await reopened.getState().flushPersist()
    const resumed = createWorkspaceStore(bridge)
    await resumed.getState().init()
    await resumed.getState().sendAiMessage(convId, '继续核对')
    expect(follow.mock.calls[1][0].messages.find((message) => message.content === '核对这个工厂的建造配置')?.contextReferences).toEqual(expected)
  })

  it('审批被拒绝：响应传 false，弹窗关闭', async () => {
    let approvedPayload: { id: string; approved: boolean } | null = null
    bridge.ai.approve = async (r) => {
      approvedPayload = r
      return true
    }
    bridge.ai.stream = async () => {
      emit({ type: 'approval_request', id: 'appr-2', tool: 'writeFile', path: 'units/x.txt', contentPreview: 'x', contentLength: 1 })
      await sleep(5)
      emit({ type: 'done', fullText: '好的，不写' })
      return { outcome: 'completed' as const }
    }
    const send = store.getState().sendAiMessage(convId, '写个文件')
    await vi.waitFor(() => expect(store.getState().pendingApproval?.id).toBe('appr-2'))
    await store.getState().respondApproval(false)
    expect(approvedPayload).toMatchObject({ id: 'appr-2', approved: false })
    await send
    expect(store.getState().pendingApproval).toBeNull()
  })

  it('错误事件：写入失败消息并释放通道', async () => {
    bridge.ai.stream = async () => {
      emit({ type: 'error', message: 'API Key 无效，请在设置中检查' })
      return { outcome: 'error' as const, message: 'API Key 无效，请在设置中检查' }
    }
    await store.getState().sendAiMessage(convId, '你好')
    const conv = store.getState().conversations.find((c) => c.id === convId)!
    expect(conv.messages[1].content).toContain('AI 请求失败：API Key 无效')
    expect(store.getState().aiStreamingConversationId).toBeNull()
    expect(store.getState().toast).toContain('API Key 无效')
  })

  it('stream 返回 Promise 失败：同样落失败消息，不锁死通道', async () => {
    bridge.ai.stream = async () => {
      throw new Error('网络连接失败')
    }
    await store.getState().sendAiMessage(convId, '你好')
    const conv = store.getState().conversations.find((c) => c.id === convId)!
    expect(conv.messages[1].content).toContain('AI 请求失败：网络连接失败')
    expect(store.getState().aiStreamingConversationId).toBeNull()
  })

  it('流中断后保留部分回复与失败原因，重开续聊不转发本地原因', async () => {
    const content = '已定位坦克模板'
    const outcomeDetail = '连接中断'
    bridge.ai.stream = async () => {
      emit({ type: 'delta', text: content })
      emit({ type: 'error', message: '流状态异常' })
      return { outcome: 'error', message: outcomeDetail }
    }
    await store.getState().sendAiMessage(convId, '检查坦克配置')
    await store.getState().flushPersist()
    const reopened = createWorkspaceStore(bridge)
    await reopened.getState().init()
    expect(reopened.getState().conversations.find((c) => c.id === convId)?.messages[1]).toMatchObject({
      role: 'assistant', content, outcome: 'error', outcomeDetail,
    })
    const follow = vi.fn<typeof bridge.ai.stream>().mockResolvedValue({ outcome: 'completed' })
    bridge.ai.stream = follow
    await reopened.getState().sendAiMessage(convId, '继续检查')
    const previous = follow.mock.calls[0][0].messages.find((message) => message.role === 'assistant')
    expect(previous).toMatchObject({ content, outcome: 'error' })
    expect(previous).not.toHaveProperty('outcomeDetail')
  })

  it('空白消息直接忽略（不调用 stream）', async () => {
    let called = false
    bridge.ai.stream = async () => {
      called = true
      return { outcome: 'completed' as const }
    }
    await store.getState().sendAiMessage(convId, '   ')
    expect(called).toBe(false)
    const conv = store.getState().conversations.find((c) => c.id === convId)!
    expect(conv.messages.length).toBe(0)
  })

  it('流式回复中拒绝第二条消息（提示不打扰，不重复入队）', async () => {
    bridge.ai.stream = async () => {
      await new Promise<void>(() => { /* 永不结束：模拟挂起流 */ })
      return { outcome: 'completed' as const }
    }
    void store.getState().sendAiMessage(convId, '第一条')
    await vi.waitFor(() => expect(store.getState().aiStreamingConversationId).toBe(convId))
    await store.getState().sendAiMessage(convId, '第二条')
    const conv = store.getState().conversations.find((c) => c.id === convId)!
    expect(conv.messages.filter((m) => m.role === 'user').length).toBe(1)
    expect(store.getState().toast).toContain('AI 正在回复中')
  })

  it('写文件被拒/失败（tool_end ok=false）：不质检，也不加入成功写入的反馈批次', async () => {
    const feedbackLint = vi.fn(async (_msg: string) => true)
    bridge.ai.feedbackLint = feedbackLint
    bridge.ai.stream = async () => {
      emit({ type: 'tool_start', toolCallId: 'write-rejected', name: 'writeFile', args: { path: 'units/x.ini', content: '[core]' } })
      await sleep(5)
      emit({ type: 'tool_end', toolCallId: 'write-rejected', name: 'writeFile', ok: false, summary: '用户拒绝了此修改', path: 'units/x.ini' })
      await sleep(5)
      emit({ type: 'done', fullText: '好的，不写' })
      return { outcome: 'completed' as const }
    }
    await store.getState().sendAiMessage(convId, '写个文件')
    expect(feedbackLint).not.toHaveBeenCalled()
    expect(qualityMock.checkAiWrittenFile).not.toHaveBeenCalled() // 被拒不质检
  })

  it('用户停止：保留部分回复、记录 stopped，并去重重复 Stop', async () => {
    let requestId = ''
    let releaseStream!: () => void
    let markStarted!: () => void
    const streamStarted = new Promise<void>((resolve) => { markStarted = resolve })
    const streamRelease = new Promise<void>((resolve) => { releaseStream = resolve })
    let abortCalls = 0
    bridge.ai.stream = async (params) => {
      requestId = params.requestId ?? ''
      emit({ type: 'delta', text: '不应出现的旧运行内容', requestId: 'stale-request' })
      emit({ type: 'delta', text: '这是已经生成的部分回复', requestId })
      markStarted()
      await streamRelease
      return { requestId, outcome: 'stopped' as const }
    }
    bridge.ai.streamAbort = async (id) => {
      abortCalls += 1
      return { aborted: true, requestId: id }
    }

    const send = store.getState().sendAiMessage(convId, '请开始处理')
    await streamStarted
    await vi.waitFor(() => expect(store.getState().aiStreamingConversationId).toBe(convId))

    const stop = store.getState().stopAiMessage(convId)
    await vi.waitFor(() => expect(store.getState().aiStopping).toBe(true))
    await store.getState().stopAiMessage(convId)
    expect(abortCalls).toBe(1)

    releaseStream()
    await stop
    await send

    const assistant = store.getState().conversations.find((c) => c.id === convId)!.messages[1]
    expect(assistant.content).toContain('这是已经生成的部分回复')
    expect(assistant.content).not.toContain('不应出现的旧运行内容')
    expect(assistant.outcome).toBe('stopped')
    expect(store.getState().aiStreamingConversationId).toBeNull()
    expect(store.getState().aiStopping).toBe(false)
    expect(store.getState().toast).toContain('已生成的部分回复和已写入文件均已保留')
  })

  it.each(['stopped', 'error'] as const)('从最新的 %s 结果起草续聊，保留原快照和已写状态', async (outcome) => {
    const references = [
      { path: 'units/tank.ini', startLine: 2, endLine: 2, content: 'maxHp: 500' },
      { path: 'templates/heavy.template', startLine: 1, endLine: 2, content: '[core]\nmass: 5000' },
    ]
    const request = '请和重型模板对比，并改坦克配置。'
    const stream = vi.fn<typeof bridge.ai.stream>()
      .mockImplementationOnce(async () => {
        emit({ type: 'tool_end', toolCallId: 'changed', name: 'applyDiff', path: 'units/tank.ini', ok: true, summary: '修改成功' })
        emit({ type: 'tool_end', toolCallId: 'failed', name: 'writeFile', path: 'units/other.ini', ok: false, summary: '写入未完成' })
        return { outcome }
      })
      .mockResolvedValueOnce({ outcome: 'completed' })
    bridge.ai.stream = stream
    await store.getState().sendAiMessage(convId, request, references)
    const conversation = store.getState().conversations.find((c) => c.id === convId)!
    const draft = interruptedTurnDraft(conversation)!
    expect(draft.assistantId).toBe(conversation.messages[1].id)
    expect(draft.references).toEqual(references)
    expect(draft.text).toContain(request)
    expect(draft.text).toContain('上一轮已写入的文件：units/tank.ini。')
    expect(draft.text).not.toContain('units/other.ini')
    expect(stream).toHaveBeenCalledTimes(1)
    expect(store.getState().conversations.find((c) => c.id === convId)?.messages).toHaveLength(2)

    await store.getState().sendAiMessage(convId, draft.text, draft.references)
    const sent = stream.mock.calls[1][0].messages
    expect(sent.at(-1)).toMatchObject({ role: 'user', content: draft.text, contextReferences: references })
    expect(sent.at(-2)).toMatchObject({ outcome, toolActions: [expect.objectContaining({ path: 'units/tank.ini', ok: true }), expect.objectContaining({ path: 'units/other.ini', ok: false })] })
    expect(interruptedTurnDraft(store.getState().conversations.find((c) => c.id === convId))).toBeUndefined()
  })

  it('按轮合并实际写入，复写同一路径只列一次，保留随后恢复的记录', async () => {
    bridge.ai.stream = async () => {
      emit({ type: 'tool_end', name: 'writeFile', ok: true, path: 'Units\\Tank.ini', summary: '创建文件' })
      emit({ type: 'tool_end', name: 'applyDiff', ok: true, path: '/units/./tank.ini', summary: '修改文件' })
      emit({ type: 'tool_end', name: 'writeFile', ok: false, path: 'units/scout.ini', summary: '未写入' })
      emit({ type: 'tool_end', name: 'readFile', ok: true, path: 'units/base.ini', summary: '读文件' })
      return { outcome: 'stopped' }
    }
    await store.getState().sendAiMessage(convId, '调整坦克')
    bridge.ai.historyRestore = async () => ({ ok: true, deleted: true })
    await store.getState().aiRestoreFileVersion('units/tank.ini', 'synthetic-snapshot')
    const first = store.getState().conversations.find((c) => c.id === convId)!
    expect(interruptedTurnDraft(first)?.text).toContain('units/tank.ini（随后恢复到创建前，当时已删除）')
    expect([...groupAiTurnWrites(first.toolEvents ?? []).get(first.messages[1].id)!.files.values()]).toEqual([
      { path: 'units/tank.ini', count: 2, restoredAfter: 'deleted' },
    ])

    bridge.ai.stream = async () => {
      emit({ type: 'tool_end', name: 'writeFile', ok: true, path: 'units/tank.ini', summary: '重新创建文件' })
      return { outcome: 'completed' }
    }
    await store.getState().sendAiMessage(convId, '重新创建调整后的坦克')
    const second = store.getState().conversations.find((c) => c.id === convId)!
    const turns = groupAiTurnWrites(second.toolEvents ?? [])
    expect(turns.size).toBe(2)
    expect(turns.get(first.messages[1].id)?.lastResultId).toBe(first.toolEvents?.at(-1)?.id)
    expect([...turns.get(second.messages[3].id)!.files.values()]).toEqual([
      { path: 'units/tank.ini', count: 1, restoredAfter: undefined },
    ])
  })

  it('不接受其他项目的会话发送，调用方可同步保留原草稿', () => {
    const stream = vi.fn<typeof bridge.ai.stream>().mockResolvedValue({ outcome: 'completed' })
    bridge.ai.stream = stream
    const before = store.getState().conversations
    store.setState({ activeProjectId: 'switched-project' })
    const accepted = store.getState().sendAiMessage(convId, '保留我还没发送的文字', {
      path: 'units/tank.ini', startLine: 2, endLine: 2, content: 'maxHp: 500',
    })
    expect(accepted).toBeUndefined()
    expect(store.getState().conversations).toBe(before)
    expect(stream).not.toHaveBeenCalled()
  })

  it('续聊时把此前助手终态和对应工具摘要传给主进程', async () => {
    const oldAssistantId = 'assistant-previous'
    store.setState((state) => ({
      conversations: state.conversations.map((conversation) => conversation.id === convId
        ? {
            ...conversation,
            messages: [...conversation.messages, {
              id: oldAssistantId,
              role: 'assistant' as const,
              content: '',
              outcome: 'stopped' as const,
              createdAt: Date.now(),
            }],
            toolEvents: [{
              id: 'tool-end-previous',
              type: 'tool_end' as const,
              name: 'applyDiff',
              assistantMessageId: oldAssistantId,
              path: 'units/tank.ini',
              ok: false,
              summary: 'diff 应用失败：上下文不匹配',
              createdAt: Date.now(),
            }],
          }
        : conversation),
    }))

    let sentMessages: Array<{ role: string; content: string; outcome?: string; toolActions?: Array<{ name: string; path?: string; ok: boolean; summary: string }> }> = []
    bridge.ai.stream = async (params) => {
      sentMessages = params.messages
      emit({ type: 'done', fullText: '明白' })
      return { outcome: 'completed' as const }
    }

    await store.getState().sendAiMessage(convId, '请从失败处继续')
    expect(sentMessages[0]).toMatchObject({
      role: 'assistant',
      outcome: 'stopped',
      toolActions: [{ name: 'applyDiff', path: 'units/tank.ini', ok: false, summary: 'diff 应用失败：上下文不匹配' }],
    })
  })

  it('续聊保留较早的成功写入，即使该轮随后执行了许多读取', async () => {
    const assistantId = 'previous-write'
    const end = (id: string, name: string, path: string, ok = true) => ({
      id, type: 'tool_end' as const, assistantMessageId: assistantId, name, path, ok, summary: id, createdAt: 1,
    })
    const reads = Array.from({ length: 7 }, (_, i) => end(`read-${i}`, 'readFile', 'units/tank.ini'))
    store.setState((state) => ({
      conversations: state.conversations.map((conversation) => conversation.id === convId ? {
        ...conversation,
        messages: [{ id: assistantId, role: 'assistant' as const, content: '', outcome: 'stopped' as const, createdAt: 1 }],
        toolEvents: [end('patch-failed', 'applyDiff', 'units/old.ini', false), end('patch-applied', 'applyDiff', 'units/tank.ini'), ...reads],
      } : conversation),
    }))
    const stream = vi.fn<typeof bridge.ai.stream>().mockResolvedValue({ outcome: 'completed' })
    bridge.ai.stream = stream
    await store.getState().sendAiMessage(convId, '继续刚才的工作')
    const actions = stream.mock.calls[0][0].messages[0].toolActions
    expect(actions?.map((action) => action.summary)).toEqual(['patch-applied', ...reads.slice(1).map((tool) => tool.summary)])
    expect(actions?.[0]).toEqual({ name: 'applyDiff', path: 'units/tank.ini', ok: true, summary: 'patch-applied' })
  })

  it.each(['reused-id', undefined])('新一轮缺少开始事件时不借用旧一轮参数（%s）', async (toolCallId) => {
    bridge.ai.stream = async () => {
      emit({ type: 'tool_start', name: 'checkUnitAssets', toolCallId, args: { path: 'units/old.ini', section: 'graphics' } })
      return { outcome: 'completed' }
    }
    await store.getState().sendAiMessage(convId, '检查旧单位贴图')
    bridge.ai.stream = async () => {
      emit({ type: 'tool_end', name: 'checkUnitAssets', toolCallId, ok: true, summary: '新单位资源检查完成' })
      return { outcome: 'completed' }
    }
    await store.getState().sendAiMessage(convId, '检查新单位资源')
    expect(store.getState().conversations.find((c) => c.id === convId)?.toolEvents?.at(-1)).toMatchObject({
      type: 'tool_end', name: 'checkUnitAssets', args: undefined,
    })
  })

  it.each([false, true])('恢复历史后续聊会重读目标，不把旧写入当成现状（删除：%s）', async (deleted) => {
    bridge.ai.stream = async () => {
      emit({ type: 'tool_end', name: 'applyDiff', ok: true, summary: '已修改旧版坦克', path: 'units/tank.ini', snapshotId: 's1' })
      emit({ type: 'tool_end', name: 'writeFile', ok: true, summary: '已修改侦察兵', path: 'units/scout.ini', snapshotId: 's2' })
      return { outcome: 'completed' }
    }
    await store.getState().sendAiMessage(convId, '修改坦克和侦察兵')
    const original = store.getState().conversations.find((c) => c.id === convId)!
    const other = { ...original, id: 'other-project-chat', projectId: 'other-mod' }
    store.setState((state) => ({ conversations: [...state.conversations, other] }))
    const restore = vi.fn<typeof bridge.ai.historyRestore>().mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: true, deleted })
    bridge.ai.historyRestore = restore
    await store.getState().aiRestoreFileVersion('units/tank.ini', 's1')
    expect(store.getState().conversations.find((c) => c.id === convId)?.toolEvents?.[0]).not.toHaveProperty('restoredAfter')
    await store.getState().aiRestoreFileVersion('units/tank.ini', 's1')
    expect(store.getState().conversations.find((c) => c.id === other.id)).toBe(other)
    await store.getState().flushPersist()
    const restarted = createWorkspaceStore(bridge)
    await restarted.getState().init()
    const stream = vi.fn<typeof bridge.ai.stream>().mockResolvedValue({ outcome: 'completed' })
    bridge.ai.stream = stream
    await restarted.getState().sendAiMessage(convId, '继续调整坦克')
    const action = stream.mock.calls[0][0].messages.find((message) => message.toolActions?.length)?.toolActions
    expect(action).toMatchObject([
      { name: 'applyDiff', path: 'units/tank.ini', ok: true, summary: expect.stringContaining(deleted ? '随后用户恢复到文件创建前，文件当时已删除' : '随后用户恢复了该文件的历史版本') },
      { name: 'writeFile', path: 'units/scout.ini', ok: true, summary: '已修改侦察兵' },
    ])
    expect(action?.[0].summary).toContain('继续前重新读取磁盘')
  })

  it('超过 200 条仍可在原对话续聊，只截发给模型的旧轮次，不删本地记录', async () => {
    const previous = Array.from({ length: 111 }, (_, i) => [
      { id: `u-${i}`, role: 'user' as const, content: `旧问题 ${i}`, createdAt: i },
      { id: `a-${i}`, role: 'assistant' as const, content: `旧回答 ${i}`, createdAt: i },
    ]).flat()
    store.setState((state) => ({ conversations: state.conversations.map((c) => c.id === convId ? { ...c, messages: previous } : c) }))
    const stream = vi.fn<typeof bridge.ai.stream>().mockResolvedValue({ outcome: 'completed' })
    bridge.ai.stream = stream
    const reference = { path: 'units/tank/tank.ini', content: 'maxHp: 430', startLine: 10, endLine: 10 }
    await store.getState().sendAiMessage(convId, '继续审查', reference)
    const sent = stream.mock.calls[0][0]
    expect(sent.messages.length).toBeLessThanOrEqual(200)
    expect(sent.messages[0].role).toBe('user')
    expect(sent.messages[0].content).not.toBe('旧问题 0')
    expect(sent.messages.at(-2)?.content).toBe('旧回答 110')
    expect(sent.messages.at(-1)).toMatchObject({ role: 'user', content: '继续审查', contextReference: reference })
    expect(sent).toMatchObject({ omittedHistoryCount: previous.length + 1 - sent.messages.length })
    expect(store.getState().conversations.find((c) => c.id === convId)?.messages).toHaveLength(previous.length + 2)
  })

  it.each([false, true])('历史选区正文计入续聊预算，不挤掉本轮引用和最新完整轮次，多条=%s', async (multiple) => {
    const oldReference = { path: 'units/base.template', startLine: 1, endLine: 500, content: 'x'.repeat(130_000) }
    const savedReferences = multiple
      ? { contextReferences: [{ ...oldReference, content: 'x'.repeat(50_000) }, { ...oldReference, path: 'other.template', content: 'y'.repeat(50_000) }] }
      : { contextReference: oldReference }
    const previous = [
      { id: 'u-long', role: 'user' as const, content: '检查超长模板', ...savedReferences, createdAt: 1 },
      { id: 'a-long', role: 'assistant' as const, content: '超长模板已查', createdAt: 2 },
      { id: 'u-new', role: 'user' as const, content: '确认另一处', createdAt: 3 },
      { id: 'a-new', role: 'assistant' as const, content: '另一处已查', createdAt: 4 },
    ]
    store.setState((state) => ({ conversations: state.conversations.map((c) => c.id === convId ? { ...c, messages: previous } : c) }))
    const stream = vi.fn<typeof bridge.ai.stream>().mockResolvedValue({ outcome: 'completed' })
    bridge.ai.stream = stream
    const reference = { path: 'units/tank.ini', startLine: 3, endLine: 3, content: 'name: Tank' }
    await store.getState().sendAiMessage(convId, '现在看这里', reference)
    const sent = stream.mock.calls[0][0]
    expect(sent).toMatchObject({ omittedHistoryCount: 2 })
    expect(sent.messages.map((m) => m.content)).toEqual(['确认另一处', '另一处已查', '现在看这里'])
    expect(sent.messages.at(-1)?.contextReference).toEqual(reference)
    expect(store.getState().conversations.find((c) => c.id === convId)?.messages[0]).toMatchObject(savedReferences)
  })

  it('允许回看已归档对话，取消归档前不发送或丢弃引用草稿', async () => {
    const stream = vi.fn<typeof bridge.ai.stream>().mockResolvedValue({ outcome: 'completed' })
    bridge.ai.stream = stream
    await store.getState().sendAiMessage(convId, '先看看坦克配置')
    const history = store.getState().conversations.find((c) => c.id === convId)?.messages
    const reference = { path: 'units/tank.ini', startLine: 3, endLine: 3, content: 'name: Tank' }
    expect(store.getState().addAiContextDraft(convId, reference)).toBe(true)
    expect(store.getState().toggleArchiveConversation(convId)).toBe(true)
    store.getState().selectConversation(convId)
    expect(store.getState().activeConversationId).toBe(convId)

    const draft = store.getState().aiContextDrafts[convId]
    expect(store.getState().sendAiMessage(convId, '继续审查这个单位', draft)).toBeUndefined()
    expect(stream).toHaveBeenCalledTimes(1)
    expect(store.getState().conversations.find((c) => c.id === convId)?.messages).toEqual(history)
    expect(store.getState().aiContextDrafts[convId]).toEqual([reference])

    expect(store.getState().toggleArchiveConversation(convId)).toBe(true)
    await store.getState().sendAiMessage(convId, '继续审查这个单位', store.getState().aiContextDrafts[convId])
    expect(stream).toHaveBeenCalledTimes(2)
    expect(stream.mock.calls[1][0].messages.at(-1)).toMatchObject({ content: '继续审查这个单位', contextReference: reference })
  })

  it('运行中的对话不能删除，其他对话可删，流结束后可删除', async () => {
    store.getState().createConversation()
    const otherId = store.getState().activeConversationId!
    let releaseStream!: () => void
    const streamRelease = new Promise<void>((resolve) => { releaseStream = resolve })
    bridge.ai.stream = async () => {
      await streamRelease
      return { outcome: 'completed' as const }
    }

    const send = store.getState().sendAiMessage(convId, '继续检查模组')
    await vi.waitFor(() => expect(store.getState().aiStreamingConversationId).toBe(convId))

    expect(store.getState().deleteConversation(convId)).toBe(false)
    expect(store.getState().toggleArchiveConversation(convId)).toBe(false)
    expect(store.getState().conversations.find((conversation) => conversation.id === convId)?.archived).toBe(false)
    expect(store.getState().conversations.some((conversation) => conversation.id === convId)).toBe(true)
    expect(store.getState().deleteConversation(otherId)).toBe(true)
    expect(store.getState().conversations.some((conversation) => conversation.id === otherId)).toBe(false)

    releaseStream()
    await send
    expect(store.getState().toggleArchiveConversation(convId)).toBe(true)
    expect(store.getState().deleteConversation(convId)).toBe(true)
    expect(store.getState().conversations.some((conversation) => conversation.id === convId)).toBe(false)
  })

  it('停止请求失败：通知用户但保持发送锁，直到权威终态返回', async () => {
    let releaseStream!: () => void
    const streamRelease = new Promise<void>((resolve) => { releaseStream = resolve })
    bridge.ai.stream = async () => {
      await streamRelease
      return { outcome: 'completed' as const }
    }
    bridge.ai.streamAbort = async () => {
      throw new Error('主进程暂时不可用')
    }

    const send = store.getState().sendAiMessage(convId, '请停止')
    await vi.waitFor(() => expect(store.getState().aiStreamingConversationId).toBe(convId))
    await store.getState().stopAiMessage(convId)
    expect(store.getState().toast).toContain('停止 AI 请求失败：主进程暂时不可用')
    expect(store.getState().aiStreamingConversationId).toBe(convId)
    expect(store.getState().aiStopping).toBe(false)

    releaseStream()
    await send
    expect(store.getState().aiStreamingConversationId).toBeNull()
  })

  it('stream 返回不匹配的 requestId：不污染消息，但安全释放发送通道', async () => {
    bridge.ai.stream = async () => ({ requestId: 'stale-request', outcome: 'completed' as const })

    await store.getState().sendAiMessage(convId, '检查运行 ID')

    const assistant = store.getState().conversations.find((c) => c.id === convId)!.messages[1]
    expect(assistant.outcome).toBe('error')
    expect(assistant.content).toContain('AI 请求失败：AI 请求返回了不匹配的运行 ID')
    expect(store.getState().aiStreamingConversationId).toBeNull()
    expect(store.getState().aiStopping).toBe(false)
  })

  it('5 分钟看门狗：请求停止但等待权威终态，不提前解锁', async () => {
    vi.useFakeTimers()
    let aborted = false
    bridge.ai.streamAbort = async () => {
      aborted = true
      return { aborted: true }
    }
    bridge.ai.stream = async () => {
      await new Promise<void>(() => { /* 永不结束且无事件 */ })
      return { outcome: 'completed' as const }
    }
    void store.getState().sendAiMessage(convId, '你好')
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 1000)
    expect(aborted).toBe(true)
    expect(store.getState().aiStreamingConversationId).toBe(convId)
    expect(store.getState().aiStopping).toBe(true)
    expect(store.getState().pendingApproval).toBeNull()
  })

  it('审批过期（主进程返回 false）：明确提示未生效', async () => {
    bridge.ai.approve = async () => false // 120s 超时后主进程已按拒绝处理
    bridge.ai.stream = async () => {
      emit({ type: 'approval_request', id: 'appr-3', tool: 'writeFile', path: 'units/x.txt', contentPreview: 'x', contentLength: 1 })
      await sleep(5)
      emit({ type: 'done', fullText: '完成' })
      return { outcome: 'completed' as const }
    }
    const send = store.getState().sendAiMessage(convId, '写个文件')
    await vi.waitFor(() => expect(store.getState().pendingApproval?.id).toBe('appr-3'))
    await store.getState().respondApproval(true)
    expect(store.getState().toast).toContain('审批已过期')
    await send
  })

  it('reasoning（思考过程）实时追加', async () => {
    bridge.ai.stream = async () => {
      emit({ type: 'reasoning', text: '思考第一步' })
      await sleep(5)
      emit({ type: 'reasoning', text: '，思考第二步' })
      await sleep(5)
      emit({ type: 'done', fullText: '' })
      return { outcome: 'completed' as const }
    }
    await store.getState().sendAiMessage(convId, '想一想')
    const conv = store.getState().conversations.find((c) => c.id === convId)!
    expect(conv.messages[1].reasoning).toContain('思考第一步')
    expect(conv.messages[1].reasoning).toContain('思考第二步')
  })

  it('不把旧项目会话的消息发送到当前模组，且同项目的其他会话仍可发送', async () => {
    const rootB = 'C:\\模组\\另一个项目'
    bridge.project.openFolderDialog = async () => ({ rootPath: rootB, name: '另一个项目' })
    bridge.project.readDir = async () => []
    await store.getState().openProject()
    store.getState().createConversation()
    const targetId = store.getState().activeConversationId!
    store.getState().createConversation()
    expect(store.getState().activeConversationId).not.toBe(targetId)
    const stream = vi.spyOn(bridge.ai, 'stream').mockResolvedValue({ outcome: 'completed' })
    const contextReference = { path: 'units/tank.ini', startLine: 2, endLine: 2, content: 'maxHp: 777' }

    await store.getState().sendAiMessage(convId, '上一项目的消息', contextReference)

    expect(stream).not.toHaveBeenCalled()
    expect(store.getState().conversations.find((c) => c.id === convId)?.messages).toEqual([])
    expect(store.getState().aiStreamingConversationId).toBeNull()

    await store.getState().sendAiMessage(targetId, '检查当前模组', contextReference)

    expect(stream).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      messages: [expect.objectContaining({ content: '检查当前模组', contextReference })],
    }), rootB)
  })

  it('M32：打开标签后系统提示词注入当前查看文件（多文件时 AI 知道用户在哪个）', async () => {
    let capturedPrompt = ''
    bridge.ai.stream = async (params) => {
      capturedPrompt = params.systemPrompt ?? ''
      emit({ type: 'done', fullText: '好' })
      return { outcome: 'completed' as const }
    }
    // 打开两个文件，激活 tank.ini
    await store.getState().openFile('units/tank/tank.ini')
    await store.getState().openFile('units/rifle/rifle.ini')
    const tabs = store.getState().openTabs
    const tankTab = tabs.find((t) => t.name === 'tank.ini')!
    store.getState().setActiveTabId(tankTab.id)
    const unsavedContent = '# 测试\n[core]\nname: tank\n[attack]\n[core]\ndisplayText: """\n[伪节]\n"""\nmaxHp: 777'
    store.getState().updateTabContent(tankTab.id, unsavedContent)
    store.getState().setEditorPos({ tabId: tankTab.id, line: 7, col: 2 })
    const rifleTab = tabs.find((t) => t.name === 'rifle.ini')!
    const subscribe = bridge.ai.onAiEvent
    bridge.ai.onAiEvent = (listener) => {
      store.getState().setActiveTabId(rifleTab.id)
      store.getState().setEditorPos({ tabId: rifleTab.id, line: 1, col: 1 })
      return subscribe(listener)
    }
    await store.getState().sendAiMessage(convId, '看下这一节')
    expect(capturedPrompt).toContain('当前打开的编辑器标签')
    expect(capturedPrompt).toContain('tank.ini（用户当前正在查看）')
    expect(capturedPrompt).toContain('rifle.ini') // 未激活的文件也列出（不带「正在查看」标记）
    expect(capturedPrompt).not.toContain('rifle.ini（用户当前正在查看）')
    expect(capturedPrompt).toContain('可按需使用只读工具核对磁盘内容')
    expect(capturedPrompt).toContain('readFile 不会包含编辑器内存中的未保存内容')
    expect(capturedPrompt).toContain('任何文件修改仍须先展示方案并通过审批')
    expect(capturedPrompt).toContain(`当前编辑器未保存内容：${tankTab.path}`)
    expect(capturedPrompt).toContain(unsavedContent)
    expect(capturedPrompt).toContain('这是编辑器内存中的最新版本，可能与磁盘不同')
    expect(capturedPrompt).toContain('units/tank/tank.ini 第 7 行，所在节 [core]（节头第 5 行）')
    expect(capturedPrompt).toContain('该文件有未保存修改，磁盘行号可能不同')
    expect(capturedPrompt).toContain('以明确引用为准')
  })

  it('发送时不把其他标签的光标或节前注释认作当前节', async () => {
    const stream = vi.spyOn(bridge.ai, 'stream').mockResolvedValue({ outcome: 'completed' })
    await store.getState().openFile('units/tank/tank.ini')
    const tabId = store.getState().activeTabId!
    store.getState().updateTabContent(tabId, '# 文件说明\n[core]\nname: tank')

    store.getState().setEditorPos({ tabId: 'stale-tab', line: 3, col: 1 })
    await store.getState().sendAiMessage(convId, '看下当前文件')
    expect(stream.mock.calls.at(-1)?.[0].systemPrompt).not.toContain('发送时的编辑器光标')

    store.getState().setEditorPos({ tabId, line: 1, col: 1 })
    await store.getState().sendAiMessage(convId, '看看文件说明')
    expect(stream.mock.calls.at(-1)?.[0].systemPrompt).not.toContain('发送时的编辑器光标')
  })

  it.each(['completed', 'stopped'] as const)('审批不刷新树；真正落盘后即使对话 %s 也显示新文件', async (outcome) => {
    let releaseWrite!: () => void
    const writePending = new Promise<void>((resolve) => { releaseWrite = resolve })
    const root = store.getState().treeRoot!.path
    const file = { name: 'ai-new.ini', path: `${root}/ai-new.ini`, isDirectory: false, size: 12, mtimeMs: 1 }
    let committed = false
    bridge.project.readDir = vi.fn(async () => committed ? [file] : [])
    bridge.ai.approve = async () => true
    bridge.ai.stream = async () => {
      emit({ type: 'approval_request', id: 'new-file', tool: 'writeFile', path: file.name, contentPreview: '[core]', contentLength: 12, newFile: true })
      await writePending
      committed = true
      emit({ type: 'tool_end', name: 'writeFile', ok: true, summary: '已创建', path: file.name })
      return { outcome }
    }

    const send = store.getState().sendAiMessage(convId, '新建一个单位')
    try {
      await store.getState().respondApproval(true)
      expect(bridge.project.readDir).not.toHaveBeenCalled()
      expect(store.getState().treeRoot?.children?.some((node) => node.name === file.name)).toBe(false)
    } finally {
      releaseWrite()
      await send
    }
    await vi.waitFor(() => expect(store.getState().treeRoot?.children?.map((node) => node.name)).toContain(file.name))
    expect(bridge.project.readDir).toHaveBeenCalledTimes(1)
  })

  it('前一次 AI 写入的刷新还在读目录时，下一次写入只补一次新刷新', async () => {
    const root = store.getState().treeRoot!.path
    const file = (name: string) => ({ name, path: `${root}/${name}`, isDirectory: false, size: 12, mtimeMs: 1 })
    let finishFirstRead!: (entries: ReturnType<typeof file>[]) => void
    const firstRead = new Promise<ReturnType<typeof file>[]>((resolve) => { finishFirstRead = resolve })
    const readDir = vi.fn(async () => [file('a.ini'), file('b.ini'), file('c.ini')]).mockReturnValueOnce(firstRead)
    bridge.project.readDir = readDir
    bridge.ai.stream = async () => {
      for (const path of ['a.ini', 'b.ini', 'c.ini']) {
        emit({ type: 'tool_end', name: 'writeFile', ok: true, summary: '已创建', path })
      }
      return { outcome: 'completed' as const }
    }

    await store.getState().sendAiMessage(convId, '新建多个单位')
    try {
      expect(readDir).toHaveBeenCalledTimes(1)
    } finally {
      finishFirstRead([file('a.ini')])
    }
    await vi.waitFor(() => expect(store.getState().treeRoot?.children?.map((node) => node.name)).toEqual(['a.ini', 'b.ini', 'c.ini']))
    expect(readDir).toHaveBeenCalledTimes(2)
  })

  it.each(['units/tank/tank.ini', 'units/./tank//tank.ini', '/units/tank/tank.ini'])('AI 写入 %s 时标记外部修改但保留编辑器草稿', async (path) => {
    await store.getState().openFile('units/tank/tank.ini')
    const tab = store.getState().openTabs.find((item) => item.name === 'tank.ini')!
    const unsavedContent = `${tab.content}\nmaxHp: 777`
    store.getState().updateTabContent(tab.id, unsavedContent)

    bridge.ai.stream = async () => {
      emit({ type: 'tool_start', name: 'applyDiff', toolCallId: 'ai-write-1', args: { path } })
      emit({ type: 'tool_end', name: 'applyDiff', toolCallId: 'ai-write-1', ok: true, summary: '已应用补丁', path })
      emit({ type: 'done', fullText: '已修改。' })
      return { outcome: 'completed' as const }
    }

    await store.getState().sendAiMessage(convId, '修一下这个单位')
    const updated = store.getState().openTabs.find((item) => item.id === tab.id)!
    expect(updated.externalChanged).toBe(true)
    expect(updated.content).toBe(unsavedContent)
    expect(updated.dirty).toBe(true)
  })

  it.each([true, false])('问诊断只附加草稿而不调用模型，有活跃会话=%s', async (hasActive) => {
    await store.getState().openFile('units/tank/tank.ini')
    const tabId = store.getState().activeTabId!
    const otherId = store.getState().createConversation()!
    const otherReference = { path: 'units/scout.ini', startLine: 2, endLine: 2, content: 'name: Scout' }
    store.getState().addAiContextDraft(otherId, otherReference)
    store.getState().selectConversation(convId)
    if (!hasActive) store.setState({ activeConversationId: null })
    store.setState({ aiPanelOpen: false, rightPanelTab: 'codeTable' })
    const stream = vi.fn<typeof bridge.ai.stream>().mockResolvedValue({ outcome: 'completed' })
    bridge.ai.stream = stream
    const reference = {
      path: 'units/tank/tank.ini', startLine: 4, endLine: 4, content: 'maxHp: -25',
      diagnostic: { severity: 'warning' as const, message: '生命值必须为正', ruleId: 'positiveCoreStats' },
    }

    store.getState().askAiAboutEditorDiagnostic('stale-tab', reference)
    expect(store.getState().aiPanelOpen).toBe(false)
    store.getState().askAiAboutEditorDiagnostic(tabId, reference)
    const state = store.getState()
    const id = state.activeConversationId!
    expect(id === convId).toBe(hasActive)
    expect(state.conversations.find((c) => c.id === id)).toMatchObject({ projectId: state.activeProjectId, messages: [] })
    expect(state.aiComposerRequest).toEqual({ conversationId: id })
    expect(state.aiPanelOpen).toBe(true)
    expect(state.rightPanelTab).toBe('ai')
    expect(state.aiContextDrafts).toEqual({ [id]: [reference], [otherId]: [otherReference] })
    expect(stream).not.toHaveBeenCalled()

    await state.sendAiMessage(id, '为什么会报警？', state.aiContextDrafts[id])
    expect(stream.mock.calls[0][0].messages.at(-1)).toMatchObject({ content: '为什么会报警？', contextReference: reference })
    await store.getState().flushPersist()
    const reopened = createWorkspaceStore(bridge)
    await reopened.getState().init()
    expect(reopened.getState().aiContextDrafts).toEqual({})
    expect(reopened.getState().conversations.find((c) => c.id === id)?.messages[0].contextReference).toEqual(reference)
    expect(reopened.getState().conversations.find((c) => c.id === otherId)?.messages).toEqual([])
  })

  it('只引用光标所在的同名配置节，保存附加时的未保存正文', async () => {
    const stream = vi.spyOn(bridge.ai, 'stream').mockResolvedValue({ outcome: 'completed' })
    await store.getState().openFile('units/tank/tank.ini')
    const state = store.getState()
    const tabId = state.activeTabId!
    const sectionLines = ['[core]', 'displayText: """', '[伪节]', '"""', 'maxHp: 777']
    const content = ['# 说明', '[core]', 'name: tank', ...sectionLines, '[attack]', 'canAttack: true'].join('\r\n')
    state.updateTabContent(tabId, content)
    state.setEditorPos({ tabId: 'another-tab', line: 6, col: 1 })
    expect(state.addAiActiveSectionDraft(convId)).toBe(false)
    state.setEditorPos({ tabId, line: 1, col: 1 })
    expect(state.addAiActiveSectionDraft(convId)).toBe(false)
    state.setEditorPos({ tabId, line: 6, col: 1 })
    expect(state.addAiActiveSectionDraft('other-conversation')).toBe(false)
    expect(store.getState().aiContextDrafts[convId]).toBeUndefined()

    const selection = { path: 'units/tank/tank.ini', startLine: 4, endLine: 8, content: sectionLines.join('\n') }
    state.addAiContextDraft(convId, selection)
    expect(state.addAiActiveSectionDraft(convId)).toBe(true)
    expect(state.addAiActiveSectionDraft(convId)).toBe(true)
    state.updateTabContent(tabId, content.replace('777', '888'))
    const expected = [selection, { ...selection, section: { name: 'core' } }]
    expect(store.getState().aiContextDrafts[convId]).toEqual(expected)
    expect(stream).not.toHaveBeenCalled()
    state.removeAiContextDraft(convId, selection)
    await state.sendAiMessage(convId, '解释这一节', store.getState().aiContextDrafts[convId])
    expect(stream.mock.calls[0][0].messages.at(-1)?.contextReference).toEqual(expected[1])
  })

  it('长配置节只附加能容纳的完整开头，标明实际行和截断', async () => {
    await store.getState().openFile('units/tank/tank.ini')
    const state = store.getState()
    const tabId = state.activeTabId!
    state.updateTabContent(tabId, `[core]\rname: tank\rdisplayText: ${'文'.repeat(12_000)}\rmaxHp: 777`)
    state.setEditorPos({ tabId, line: 4, col: 1 })
    expect(state.addAiActiveSectionDraft(convId)).toBe(true)
    expect(store.getState().aiContextDrafts[convId]).toEqual([{
      path: 'units/tank/tank.ini', startLine: 1, endLine: 2, content: '[core]\nname: tank', section: { name: 'core', truncated: true },
    }])
  })

  it('模组检查可在无活动编辑器时加入现有草稿，按项目隔离并随续聊保留', async () => {
    const stream = vi.fn<typeof bridge.ai.stream>().mockResolvedValue({ outcome: 'completed' })
    bridge.ai.stream = stream
    const state = store.getState()
    const projectId = state.activeProjectId!
    store.setState({ activeSurface: 'dashboard' })
    expect(state.activeTabId).toBeNull()
    const selection = { path: 'units/scout.ini', startLine: 3, endLine: 3, content: 'name: Scout' }
    state.addAiContextDraft(convId, selection)
    const issue = {
      kind: 'modCheck' as const, source: '单位检查' as const, severity: 'error' as const, message: '单位名重复',
      locations: [{ path: 'units/a.ini', line: 8 }, ...Array.from({ length: 12 }, (_, i) => ({ path: `units/variant-${i}.ini` }))],
    }
    expect(state.askAiAboutModCheck('other-project', issue)).toBe(false)
    expect(store.getState().aiContextDrafts[convId]).toEqual([selection])
    expect(state.askAiAboutModCheck(projectId, issue)).toBe(true)
    expect(state.askAiAboutModCheck(projectId, issue)).toBe(true)
    const expected = [selection, { ...issue, locations: issue.locations.slice(0, 12), omittedLocations: 1 }]
    expect(store.getState().aiContextDrafts[convId]).toEqual(expected)
    expect(store.getState()).toMatchObject({ activeSurface: 'editor', rightPanelTab: 'ai', aiPanelOpen: true, aiComposerRequest: { conversationId: convId } })
    expect(stream).not.toHaveBeenCalled()

    await state.sendAiMessage(convId, '哪个单位需要改名？', store.getState().aiContextDrafts[convId])
    expect(stream.mock.calls[0][0].messages[0].contextReferences).toEqual(expected)
    await store.getState().flushPersist()
    const reopened = createWorkspaceStore(bridge)
    await reopened.getState().init()
    await reopened.getState().sendAiMessage(convId, '继续检查引用')
    expect(stream.mock.calls[1][0].messages[0].contextReferences).toEqual(expected)
  })

  it('可在一条消息中比较多个编辑器快照、逐条移除，并在重启后续聊', async () => {
    await store.getState().openFile('units/tank/tank.ini')
    const tabId = store.getState().activeTabId!
    const first = { path: 'units/scout.ini', startLine: 4, endLine: 4, content: 'maxHp: 95' }
    const removed = { path: 'base.template', startLine: 2, endLine: 2, content: 'maxHp: 50' }
    const second = {
      path: 'units/tank/tank.ini', startLine: 4, endLine: 4, content: 'maxHp: -25',
      diagnostic: { severity: 'warning' as const, message: '生命值必须为正' },
    }
    const anotherDiagnostic = { ...second, diagnostic: { ...second.diagnostic, message: '另一条诊断' } }
    const stream = vi.fn<typeof bridge.ai.stream>().mockResolvedValue({ outcome: 'completed' })
    bridge.ai.stream = stream
    store.getState().addAiContextDraft(convId, first)
    store.getState().addAiContextDraft(convId, { ...first })
    store.getState().addAiContextDraft(convId, removed)
    store.getState().askAiAboutEditorDiagnostic(tabId, second)
    store.getState().askAiAboutEditorDiagnostic(tabId, anotherDiagnostic)
    store.getState().addAiContextDraft(convId, { ...first, content: 'maxHp: 120' })
    expect(store.getState().toast).toContain('最多引用 4 处')
    expect(store.getState().aiContextDrafts[convId]).toEqual([first, removed, second, anotherDiagnostic])
    expect(stream).not.toHaveBeenCalled()
    store.getState().removeAiContextDraft(convId, removed)
    store.getState().removeAiContextDraft(convId, anotherDiagnostic)
    const attachments = store.getState().aiContextDrafts[convId]
    expect(attachments).toEqual([first, second])
    store.getState().removeAiContextDraft(convId)
    await store.getState().sendAiMessage(convId, '比较两个单位的生命值', attachments)
    expect(stream.mock.calls[0][0].messages[0]).toMatchObject({ content: '比较两个单位的生命值', contextReferences: attachments })

    await store.getState().flushPersist()
    const reopened = createWorkspaceStore(bridge)
    await reopened.getState().init()
    expect(reopened.getState().aiContextDrafts).toEqual({})
    expect(reopened.getState().conversations.find((c) => c.id === convId)?.messages[0].contextReferences).toEqual(attachments)
    await reopened.getState().sendAiMessage(convId, '给出建议')
    expect(stream.mock.calls[1][0].messages[0].contextReferences).toEqual(attachments)
  })

  it('发送时将编辑器选区快照传给模型并保存在对话历史', async () => {
    let capturedMessages: Parameters<typeof bridge.ai.stream>[0]['messages'] = []
    bridge.ai.stream = async (params) => {
      capturedMessages = params.messages
      emit({ type: 'done', fullText: '这里有一个配置问题。' })
      return { outcome: 'completed' as const }
    }
    const contextReference = {
      path: 'units/tank/tank.ini',
      startLine: 4,
      endLine: 6,
      content: '[core]\\nmaxHp: 500\\nprice: 700',
    }

    await store.getState().sendAiMessage(convId, '帮我审查这段单位配置', contextReference)

    expect(capturedMessages[0]).toMatchObject({
      role: 'user',
      content: '帮我审查这段单位配置',
      contextReference,
    })
    expect(store.getState().conversations.find((c) => c.id === convId)?.messages[0].contextReference).toEqual(contextReference)
  })

  it('未打开任何文件时系统提示词不加标签上下文', async () => {
    let capturedPrompt = ''
    bridge.ai.stream = async (params) => {
      capturedPrompt = params.systemPrompt ?? ''
      emit({ type: 'done', fullText: '好' })
      return { outcome: 'completed' as const }
    }
    await store.getState().sendAiMessage(convId, '你好')
    expect(capturedPrompt).not.toContain('当前打开的编辑器标签')
  })
})
