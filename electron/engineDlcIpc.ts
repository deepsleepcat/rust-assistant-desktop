/**
 * 引擎渲染 DLC IPC（M42）：列出指定目录里的 DLC / 打开目录 / 授权或撤销 / 执行渲染。
 *
 * 主张：单位预览的画面只由引擎渲染产生。引擎 DLC 安装到
 * <userData>/engine-dlc/ 并授权后，即可作为单位预览的渲染路径。
 *
 * 安全边界（对应 engineDlc.ts 的四条，这里补 IPC 层的三条）：
 * - `dlc:grant` 会弹**主进程系统确认框**：授权=允许在本机以用户权限运行该程序。
 *   渲染层被 XSS 后可静默调 IPC，所以必须由不可伪造的系统对话框让用户点确认。
 * - 渲染层不传 DLC id、也不传任何路径给可执行文件：`dlc:render` 只收「要画什么」，
 *   用哪个 DLC 由主进程遍历授权集合决定，渲染层给的一个字段都不参与路径构造。
 * - `dlc:render` 的 unitFile 必须落在已登记的项目根内：不主动把任意路径递给外部程序。
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import type { IpcContext } from './ipcContext'
import type { RegisterHandler } from './ipcTypes'
import { isPathInside, normalizePath } from './paths'
import {
  ENGINE_DLC_LIMITS,
  engineDlcDir,
  engineDlcSupportsAngle,
  isPng,
  readEngineDlcDir,
  runEngineDlcRender,
  scanEngineDlcDir,
  toEngineDlcList,
  type ResolvedEngineDlc,
  type EngineDlcRenderResult,
} from './engineDlc'
import { grantEngineDlc, isEngineDlcAllowed, revokeEngineDlc, snapshotEngineDlc, sameEngineDlcGrant } from './engineDlcTrust'
import { EngineDlcHost } from './engineDlcHost'
import { EngineDlcSessionManager, type DlcSessionRequest, type DlcSessionResult, type DlcSessionUpdateRequest } from './engineDlcSession'

/** 界面传来的布尔值一律重新收敛（IPC 参数不可信） */
function asBoolean(value: unknown): boolean {
  return value === true
}

/** 界面传来的整数收敛到合法范围；非法返回 null */
function asInt(value: unknown, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null
  if (value < min || value > max) return null
  return value
}

async function resolveUnitContent(unitFile: string, supplied: unknown): Promise<{ ok: true; content: string } | { ok: false; reason: string }> {
  const limit = ENGINE_DLC_LIMITS.maxUnitContentBytes
  const oversized = { ok: false as const, reason: '单位文件过大，已拒绝引擎渲染' }
  if (typeof supplied === 'string') {
    return Buffer.byteLength(supplied, 'utf8') > limit ? oversized : { ok: true, content: supplied }
  }
  if (supplied !== undefined) return { ok: false, reason: '单位文件正文必须为字符串' }

  const unreadable = { ok: false as const, reason: '无法读取单位文件' }
  try {
    const before = await fs.lstat(unitFile)
    if (!before.isFile()) return unreadable
    const handle = await fs.open(unitFile, 'r')
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino ||
          normalizePath(await fs.realpath(unitFile)) !== normalizePath(unitFile)) return unreadable
      if (stat.size > limit) return oversized
      const buffer = Buffer.allocUnsafe(stat.size + 1)
      let total = 0
      while (total < buffer.length) {
        const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total)
        if (!bytesRead) break
        total += bytesRead
      }
      if (total > limit) return oversized
      if (total !== stat.size) return { ok: false, reason: '单位文件读取期间发生变化，请重试' }
      const content = buffer.toString('utf8', 0, total)
      return Buffer.byteLength(content, 'utf8') > limit ? oversized : { ok: true, content }
    } finally {
      await handle.close()
    }
  } catch {
    return unreadable
  }
}

export function registerEngineDlcIpc(ctx: IpcContext, ipc: RegisterHandler): void {
  /** 指定目录（userData 由主进程提供，渲染层无法影响其位置） */
  const rootOf = (): string => engineDlcDir(ctx.app.getPath('userData'))
  const host = new EngineDlcHost()
  /** 0.2.2 常驻会话管理器：每个编辑器 owner 最多一个会话，sender 销毁即杀 */
  const sessions = new EngineDlcSessionManager()
  const owners = new Set<number>()
  let grantEpoch = 0

  /** 全局常驻预渲染会话（单帧预览专用）：owner 用保留负值，不与任何 webContents id 冲突。
   *  启动/授权后预热（内置单位 OPEN，~2s 后台完成），此后所有 dlc:render 复用这一进程：
   *  热渲染 ~27ms、热切换单位/内容 ~300ms；旧冷路径（每次 ~1.7s+）只作回退保底。 */
  const GLOBAL_RENDER_OWNER = -1
  let globalSessionKey = ''
  let globalSessionDlc: SessionDlc | null = null
  const globalOpenKey = (unitFile: string, unitContent: string): string =>
    `${unitFile}\u0000${crypto.createHash('sha256').update(unitContent).digest('hex')}`

  /** 扫描 + 授权判定：返回界面列表与「当前可用于渲染的 DLC」 */
  const survey = async (): Promise<{ dir: string; dlcs: ReturnType<typeof toEngineDlcList>; active: ResolvedEngineDlc | null }> => {
    const root = rootOf()
    const { dir, items } = await scanEngineDlcDir(root)
    const allowed = new Set<string>()
    let active: ResolvedEngineDlc | null = null
    for (const item of items) {
      if (!item.dlc) continue
      if (!(await isEngineDlcAllowed(ctx, item.dlc))) continue
      allowed.add(item.dlc.id)
      active ??= item.dlc // 按目录名排序后的第一个可用项，结果稳定可预期
    }
    const granted = new Set(ctx.engineDlc.enabled.keys())
    const scanned = new Set(items.map((item) => item.dirName))
    for (const id of granted) {
      if (!scanned.has(id)) items.push({ dirName: id, dlc: null, problem: 'DLC 已移除，仍可撤销授权' })
    }
    return { dir, dlcs: toEngineDlcList(items, allowed, granted), active }
  }

  ipc('dlc:list', async () => {
    const { dir, dlcs } = await survey()
    return { dir, dlcs }
  })

  /** 背景贴图（草/沙/海/雪/石）由 DLC 提供：读当前可用 DLC 的 backgrounds/<kind>.png。
   *  渲染层只传白名单里的种类，不参与任何路径构造；越界/超大/非 PNG 一律拒绝。 */
  const BACKGROUND_KINDS = new Set(['grass', 'sand', 'sea', 'snow', 'stone'])
  ipc('dlc:background', async (_event, payload: unknown) => {
    const kind = typeof payload === 'string' ? payload : null
    if (!kind || !BACKGROUND_KINDS.has(kind)) return { ok: false, reason: '背景种类无效' }
    const { active } = await survey()
    if (!active) return { ok: false, reason: '没有已授权的引擎渲染 DLC' }
    let dir: string
    try {
      dir = normalizePath(await fs.realpath(active.dir))
    } catch {
      return { ok: false, reason: 'DLC 目录不可读' }
    }
    const target = path.join(dir, 'backgrounds', `${kind}.png`)
    let real: string
    try {
      real = await fs.realpath(target)
    } catch {
      return { ok: false, reason: '该 DLC 未提供此背景贴图' }
    }
    if (!isPathInside(dir, normalizePath(real))) return { ok: false, reason: '背景贴图路径越界，已拒绝' }
    const st = await fs.stat(real).catch(() => null)
    if (!st?.isFile() || st.size === 0 || st.size > 2 * 1024 * 1024) return { ok: false, reason: '背景贴图大小不合规' }
    const buffer = await fs.readFile(real)
    if (!isPng(buffer)) return { ok: false, reason: '背景贴图不是有效 PNG' }
    return { ok: true, dataUrl: `data:image/png;base64,${buffer.toString('base64')}` }
  })

  /** 打开指定目录（不存在则创建）。路径由主进程拼出，渲染层传什么都不参与。 */
  ipc('dlc:openDir', async () => {
    const root = rootOf()
    await fs.mkdir(root, { recursive: true })
    const err = await ctx.shell.openPath(root)
    return err ? { ok: false, message: err, dir: root } : { ok: true, dir: root }
  })

  /** 授权/撤销。授权必须先过系统确认框；撤销不需要（回收权限永远安全）。 */
  ipc('dlc:grant', async (_event, dlcId: unknown, enabled: unknown) => {
    if (typeof dlcId !== 'string' || !/^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9])?$/.test(dlcId)) return { ok: false, message: 'DLC 标识无效' }
    const epoch = ++grantEpoch
    if (!asBoolean(enabled)) {
      revokeEngineDlc(ctx, dlcId)
      host.cancelAll()
      sessions.cancelAll()
      globalSessionKey = ''
      globalSessionDlc = null
      return { ok: true, enabled: false }
    }
    const root = rootOf()
    await fs.mkdir(root, { recursive: true })
    const read = await readEngineDlcDir(root, dlcId)
    if (!read.ok) return { ok: false, message: read.problem }
    const snapshot = await snapshotEngineDlc(ctx, read.dlc)

    const size = await fs.stat(read.dlc.entryPath).then((st) => st.size).catch(() => null)
    // 授权=允许在本机执行该程序：用系统对话框确认（渲染层伪造不了对话框）
    const { response } = await ctx.dialog.showMessageBox({
      type: 'warning',
      title: '授权引擎渲染 DLC',
      message: `允许「${read.dlc.name}」在本机运行？`,
      detail:
        '授权后，单位预览可以调用这个程序渲染图片。\n\n' +
        `入口：${snapshot.entry}\n` +
        `参数（JSON）：${JSON.stringify(read.dlc.args)}\n` +
        `工作目录：${read.dlc.dir}\n超时：${read.dlc.timeoutMs} ms\n` +
        `脚本运行时：${ctx.nodeRuntime}\nSHA256：${snapshot.fingerprint}\n` +
        `大小：${size === null ? '未知' : `${Math.round(size / 1024)} KB`}\n\n` +
        '它会以你的用户权限运行，能读写你能读写的一切。请只授权你信任的来源。' +
        '程序文件若被替换，需要重新授权。',
      buttons: ['取消', '授权运行'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    })
    if (response !== 1) return { ok: false, message: '已取消授权' }

    const current = await readEngineDlcDir(root, dlcId)
    if (!current.ok || !sameEngineDlcGrant(snapshot, await snapshotEngineDlc(ctx, current.dlc)) || grantEpoch !== epoch) {
      return { ok: false, message: '确认期间程序或配置已变化，请重新授权' }
    }
    await grantEngineDlc(ctx, current.dlc, snapshot)
    globalSessionKey = ''
    globalSessionDlc = null
    await sessions.close(GLOBAL_RENDER_OWNER)
    // 授权成功即预热全局常驻渲染会话（后台 ~2s，不阻塞授权返回）
    void prewarmGlobalSession()
    return { ok: true, enabled: true, name: read.dlc.name }
  })

  /**
   * 引擎渲染：主进程挑 DLC、写请求、跑子进程、读回 PNG。
   * 收的参数只有「要画什么」，没有任何字段能指定可执行文件。
   */
  const render = async (signal: AbortSignal, payload: unknown): Promise<EngineDlcRenderResult> => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return { ok: false, reason: '渲染参数无效' }
    }
    const input = payload as Record<string, unknown>

    const projectRoot = input.projectRoot
    if (typeof projectRoot !== 'string' || !projectRoot) return { ok: false, reason: '项目目录为空' }
    const normalizedRoot = normalizePath(projectRoot)
    if (!ctx.roots.has(normalizedRoot)) return { ok: false, reason: '项目目录未登记，无法引擎渲染' }

    const unitFile = input.unitFile
    if (typeof unitFile !== 'string' || !unitFile) return { ok: false, reason: '单位文件路径为空' }
    const lexicalUnit = path.resolve(unitFile)
    if (!isPathInside(normalizedRoot, lexicalUnit)) return { ok: false as const, reason: '单位文件不在项目目录内，已拒绝' }
    let absUnit: string
    try {
      const realRoot = await fs.realpath(normalizedRoot)
      absUnit = await fs.realpath(lexicalUnit)
      if (!isPathInside(realRoot, absUnit)) return { ok: false as const, reason: '单位文件链接指向项目目录外，已拒绝' }
    } catch {
      return { ok: false as const, reason: '无法校验单位文件真实路径，已拒绝' }
    }

    const frame = asInt(input.frame, 0, 10_000)
    const direction = asInt(input.direction, 0, 3599)
    const width = asInt(input.width, 1, 4096)
    const height = asInt(input.height, 1, 4096)
    if (frame === null || direction === null || width === null || height === null) {
      return { ok: false, reason: '渲染参数超出允许范围' }
    }
    // 0.2.3+：任意机体角度（度）。缺省/null = 旧的方向档位渲染
    let angle: number | null = null
    if (input.angle !== undefined && input.angle !== null) {
      if (typeof input.angle !== 'number' || !Number.isFinite(input.angle) || Math.abs(input.angle) > 100000) {
        return { ok: false, reason: '角度参数超出允许范围' }
      }
      angle = input.angle
    }
    const animationState = input.animationState
    if (typeof animationState !== 'string' || !['idle', 'moving', 'attack'].includes(animationState)) {
      return { ok: false, reason: '动画状态无效' }
    }
    // 动画时间轴（与 frame 互斥）：number = 按时间轴渲染；缺省/null = 静态帧
    let timeMs: number | null = null
    if (input.timeMs !== undefined && input.timeMs !== null) {
      timeMs = asInt(input.timeMs, 0, 3_600_000)
      if (timeMs === null) return { ok: false, reason: '动画时间轴超出允许范围' }
    }
    const team = input.team === undefined ? -1 : asInt(input.team, -1, 9)
    if (team === null) return { ok: false, reason: '队伍参数超出允许范围' }
    const includeMeta = input.includeMeta === true

    const unit = await resolveUnitContent(absUnit, input.unitContent)
    if (!unit.ok) return unit

    let active: ResolvedEngineDlc | null = null
    let picked: SessionDlc | null = null
    const sessionAlive = sessions.has(GLOBAL_RENDER_OWNER)
    if (sessionAlive && globalSessionDlc && ctx.engineDlc.enabled.has(globalSessionDlc.dlc.id)) {
      picked = globalSessionDlc
      active = globalSessionDlc.dlc
    } else {
      if (sessionAlive) await sessions.close(GLOBAL_RENDER_OWNER)
      globalSessionKey = ''
      globalSessionDlc = null
      const { items } = await scanEngineDlcDir(rootOf())
      for (const { dlc } of items) {
        if (signal.aborted) return { ok: false, reason: '引擎渲染已取消' }
        if (!dlc || (active && !dlc.sessionHostPath) || !(await isEngineDlcAllowed(ctx, dlc))) continue
        active ??= dlc
        if (dlc.sessionHostPath) {
          picked = { dlc, sessionHostPath: dlc.sessionHostPath }
          break
        }
      }
    }
    if (!active) return { ok: false, reason: '没有已授权的引擎渲染 DLC' }

    const sessionRouted = picked ? await renderViaGlobalSession(signal, picked, {
      unitFile: absUnit,
      unitContent: unit.content,
      projectRoot: normalizedRoot,
      frame,
      timeMs,
      team,
      includeMeta,
      direction,
      angle,
      animationState,
      showWreck: asBoolean(input.showWreck),
      width,
      height,
    }) : null
    if (sessionRouted !== null) return sessionRouted

    return await runEngineDlcRender(
      active,
      {
        unitFile: absUnit,
        unitContent: unit.content,
        projectRoot: normalizedRoot,
        gamePath: typeof input.gamePath === 'string' ? input.gamePath : '',
        frame,
        direction,
        angle,
        animationState,
        showWreck: asBoolean(input.showWreck),
        width,
        height,
      },
      {
        execPath: ctx.nodeRuntime, signal,
        beforeSpawn: async () => {
          if (signal.aborted) return false
          const fresh = await readEngineDlcDir(rootOf(), active.id)
          if (!fresh.ok || !(await isEngineDlcAllowed(ctx, fresh.dlc))) return false
          const sameConfig = sameEngineDlcGrant(await snapshotEngineDlc(ctx, active), await snapshotEngineDlc(ctx, fresh.dlc))
          const realRoot = await fs.realpath(normalizedRoot)
          return !signal.aborted && sameConfig && isPathInside(realRoot, await fs.realpath(absUnit))
        },
      },
    )
  }

  ipc('dlc:render', async (event: Electron.IpcMainInvokeEvent | undefined, payload: unknown) => {
    const owner = event?.sender?.id ?? 0
    if (event?.sender?.isDestroyed()) return { ok: false, reason: '预览窗口已关闭' }
    if (event?.sender && !owners.has(owner)) {
      owners.add(owner)
      // 只关该 sender 自己的资源：cancelAll 会误杀其他窗口正在使用的渲染/会话
      event.sender.once('destroyed', () => { host.cancel(owner); void sessions.close(owner); owners.delete(owner) })
    }
    const input = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {}
    const requestId = typeof input.requestId === 'string' ? input.requestId : 'legacy'
    if (requestId.length > 128) return { ok: false, reason: '请求标识无效' }
    if (input.cancel === true) {
      host.cancel(owner, requestId)
      return { ok: false, reason: '引擎渲染已取消' }
    }
    return host.run(owner, requestId, (signal) => render(signal, payload))
  })

  // ── 0.2.2 常驻会话（炮塔拖动实时预览）───────────────────────────────────
  // 会话链路不收任何可执行路径：用哪个 DLC 由主进程从「已授权且带 session-host.cjs」
  // 的集合里挑选（优先 0.2.2+ 目录）；渲染层传的字段全部是「要画什么」。

  const asFinite = (value: unknown, limit: number): number | null =>
    typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= limit ? value : null

  /** 收敛会话视图（拖动编辑固定静态模式；不接受 frame/timeMs/turretAngle） */
  const asSessionView = (value: unknown): { ok: true; view: Record<string, unknown> } | { ok: false; reason: string } => {
    if (value === undefined) return { ok: true, view: {} }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, reason: '会话视图参数无效' }
    const input = value as Record<string, unknown>
    const view: Record<string, unknown> = {}
    if (input.direction !== undefined) {
      const direction = asInt(input.direction, 0, 3599)
      if (direction === null) return { ok: false, reason: '会话朝向超出允许范围' }
      view.direction = direction
    }
    if (input.angle !== undefined) {
      const angle = asFinite(input.angle, 100000)
      if (angle === null) return { ok: false, reason: '会话角度超出允许范围' }
      view.angle = angle
    }
    if (input.animationState !== undefined) {
      if (typeof input.animationState !== 'string' || !['idle', 'moving', 'attack'].includes(input.animationState)) {
        return { ok: false, reason: '动画状态无效' }
      }
      view.animationState = input.animationState
    }
    if (input.showWreck !== undefined) view.showWreck = asBoolean(input.showWreck)
    if (input.team !== undefined) {
      const team = asInt(input.team, -1, 9)
      if (team === null) return { ok: false, reason: '队伍参数超出允许范围' }
      view.team = team
    }
    if (input.position !== undefined) {
      if (!input.position || typeof input.position !== 'object') return { ok: false, reason: '位置参数无效' }
      const position = input.position as Record<string, unknown>
      const x = asFinite(position.x, 1000000)
      const y = asFinite(position.y, 1000000)
      if (x === null || y === null) return { ok: false, reason: '位置参数超出允许范围' }
      view.position = { x, y }
    }
    for (const banned of ['frame', 'timeMs', 'turretAngle']) {
      if (input[banned] !== undefined) return { ok: false, reason: `会话编辑不支持 ${banned}（仅静态预览）` }
    }
    return { ok: true, view }
  }

  const asSessionSize = (value: unknown): { ok: true; size: { width: number; height: number } } | { ok: false; reason: string } => {
    if (value === undefined) return { ok: true, size: { width: 480, height: 360 } }
    if (!value || typeof value !== 'object') return { ok: false, reason: '会话尺寸参数无效' }
    const input = value as Record<string, unknown>
    const width = asInt(input.width, 1, 4096)
    const height = asInt(input.height, 1, 4096)
    if (width === null || height === null) return { ok: false, reason: '会话尺寸超出允许范围（1..4096）' }
    return { ok: true, size: { width, height } }
  }

  const asTurretOverrides = (value: unknown): { ok: true; overrides: Array<{ index: number; worldX: number; worldY: number }> } | { ok: false; reason: string } => {
    if (value === undefined) return { ok: true, overrides: [] }
    if (!Array.isArray(value)) return { ok: false, reason: '炮塔覆盖参数必须是数组' }
    if (value.length > 64) return { ok: false, reason: '炮塔覆盖一次最多 64 个' }
    const overrides: Array<{ index: number; worldX: number; worldY: number }> = []
    const seen = new Set<number>()
    for (const item of value) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return { ok: false, reason: '炮塔覆盖项无效' }
      const input = item as Record<string, unknown>
      const index = asInt(input.index, 1, 64)
      const worldX = asFinite(input.worldX, 1000000)
      const worldY = asFinite(input.worldY, 1000000)
      if (index === null || worldX === null || worldY === null) return { ok: false, reason: '炮塔覆盖数值超出允许范围' }
      if (seen.has(index)) return { ok: false, reason: `炮塔 ${index} 重复覆盖` }
      seen.add(index)
      overrides.push({ index, worldX, worldY })
    }
    return { ok: true, overrides }
  }

  type SessionDlc = { dlc: ResolvedEngineDlc; sessionHostPath: string }

  /** 找「已授权且带会话宿主」的 DLC：按目录名序稳定选择第一个可用项 */
  const surveySessionDlc = async (): Promise<SessionDlc | { reason: string }> => {
    const root = rootOf()
    const { items } = await scanEngineDlcDir(root)
    for (const item of items) {
      if (!item.dlc || !item.dlc.sessionHostPath) continue
      if (!(await isEngineDlcAllowed(ctx, item.dlc))) continue
      return { dlc: item.dlc, sessionHostPath: item.dlc.sessionHostPath }
    }
    return { reason: '没有支持常驻会话的已授权引擎 DLC（需要 0.2.2+ 并在设置中授权）' }
  }

  /** 单帧渲染参数（已通过 render() 顶部校验） */
  interface GlobalRenderArgs {
    unitFile: string
    unitContent: string
    projectRoot: string
    frame: number
    /** 动画时间轴；null = 静态帧（与 frame 互斥，二选一进 view） */
    timeMs: number | null
    /** 队伍号 -1..9（-1 = 默认贴图） */
    team: number
    /** 回传炮塔锚点/坐标映射元数据 */
    includeMeta: boolean
    direction: number
    /** 0.2.3+：任意机体角度；null = 按 direction 档位 */
    angle: number | null
    animationState: string
    showWreck: boolean
    width: number
    height: number
  }

  /** 走全局常驻会话渲染一帧；返回 null = 会话不可用/本次失败，调用方回退冷路径 */
  const renderViaGlobalSession = async (signal: AbortSignal, picked: SessionDlc, args: GlobalRenderArgs): Promise<EngineDlcRenderResult | null> => {
    if (signal.aborted) return { ok: false, reason: '引擎渲染已取消' }
    const key = globalOpenKey(args.unitFile, args.unitContent)
    // view 字段直通 render-session.cjs 的 normalizeView（team/timeMs 均原生支持）；
    // frame 与 timeMs 互斥（DLC 侧同时给两个会报错），播放走 timeMs、静态走 frame
    const view: NonNullable<DlcSessionRequest['view']> = {
      direction: args.direction,
      animationState: args.animationState,
      showWreck: args.showWreck,
      team: args.team,
    }
    // 0.2.3+ DLC 按任意角度原生渲染；旧 DLC 只认 direction（忽略 angle），行为不变
    if (args.angle !== null && engineDlcSupportsAngle(picked.dlc.version)) view.angle = args.angle
    // timeMs 与 frame 互斥：静态帧必须显式把 timeMs 置 null，否则会话合并上一条视图的
    // timeMs 后会报「timeMs 与 frame 不可同时设置」（播放↔暂停切换的坑）
    if (args.timeMs !== null) {
      view.timeMs = args.timeMs
    } else {
      view.timeMs = null
      view.frame = args.frame
    }
    const request = {
      unitFile: args.unitFile,
      unitContent: args.unitContent,
      projectRoot: args.projectRoot,
      view,
      size: { width: args.width, height: args.height },
      outputFormat: 'png' as const,
    }
    try {
      let result: DlcSessionResult
      if (!sessions.has(GLOBAL_RENDER_OWNER)) {
        // 常驻不空闲自杀（idleTimeoutMs=0）：预热/复用的核心，杀掉就只能回冷路径
        result = await sessions.open(GLOBAL_RENDER_OWNER, ctx.nodeRuntime, picked.sessionHostPath, picked.dlc.dir, picked.dlc.id, request, { idleTimeoutMs: 0 })
      } else if (key !== globalSessionKey) {
        // 单位文件或内容变化：同一 JVM 内 RESET+OPEN（热切换 ~300ms）
        result = await sessions.reopen(GLOBAL_RENDER_OWNER, request)
      } else {
        // 同单位同内容，仅视图/尺寸变化：纯热渲染（~30ms）
        result = await sessions.update(GLOBAL_RENDER_OWNER, { view: request.view, size: request.size })
      }
      if (signal.aborted) return { ok: false, reason: '引擎渲染已取消' }
      if (!result.ok) throw new Error(result.reason)
      const pngBase64 = result.frame.pngBase64
      if (!pngBase64) throw new Error('会话未返回 PNG 帧')
      globalSessionKey = key
      globalSessionDlc = picked
      if (args.includeMeta) {
        // 锚点/坐标映射只有会话帧有；冷路径回退没有（调用方按缺省处理）
        return {
          ok: true,
          dataUrl: `data:image/png;base64,${pngBase64}`,
          turrets: result.frame.turrets,
          coordinateMapping: result.frame.coordinateMapping,
          // 0.2.3+ 会话帧会带回实际生效角度；宿主侧据此判断原生角度是否真的生效
          ...(typeof result.frame.bodyAngle === 'number' ? { bodyAngle: result.frame.bodyAngle } : {}),
        }
      }
      return { ok: true, dataUrl: `data:image/png;base64,${pngBase64}` }
    } catch (error) {
      // 会话状态不可信：整关，下次渲染自动重建；本次回退冷路径保证出图
      globalSessionKey = ''
      globalSessionDlc = null
      void sessions.close(GLOBAL_RENDER_OWNER)
      console.warn('[engine-dlc] 全局会话渲染失败，回退冷路径：', error instanceof Error ? error.message : String(error))
      return null
    }
  }

  /** 启动/授权后预热：用 DLC 自带内置单位（bomber）OPEN 一次，JVM+引擎上下文整体热身。
   *  失败静默——首次真实渲染会自动重建会话。 */
  const prewarmGlobalSession = async (): Promise<void> => {
    try {
      if (sessions.has(GLOBAL_RENDER_OWNER)) return
      const picked = await surveySessionDlc()
      if ('reason' in picked) return
      const engineRoot = normalizePath(path.join(picked.dlc.dir, 'engine'))
      const warmupUnit = normalizePath(path.join(engineRoot, 'assets', 'units', 'bomber', 'bomber.ini'))
      const st = await fs.stat(warmupUnit).catch(() => null)
      if (!st?.isFile()) return
      const opened = await sessions.open(GLOBAL_RENDER_OWNER, ctx.nodeRuntime, picked.sessionHostPath, picked.dlc.dir, picked.dlc.id, {
        unitFile: warmupUnit,
        projectRoot: engineRoot,
        view: { frame: 0, direction: 0, animationState: 'idle', showWreck: false },
        size: { width: 64, height: 64 },
        outputFormat: 'png',
      }, { idleTimeoutMs: 0 })
      if (!opened.ok) return
      globalSessionDlc = picked
      globalSessionKey = 'warmup' // 哨兵键：与任何真实渲染键不匹配 → 首次渲染走热切换 reopen
    } catch (error) {
      console.warn('[engine-dlc] 全局会话预热失败（首次渲染将重建）：', error instanceof Error ? error.message : String(error))
    }
  }

  // 注册后延迟预热：避开启动瞬间的 IO 高峰；未授权时 surveySessionDlc 会直接返回
  const prewarmTimer = setTimeout(() => void prewarmGlobalSession(), 4000)
  prewarmTimer.unref?.()

  ipc('dlc:sessionOpen', async (event: Electron.IpcMainInvokeEvent | undefined, payload: unknown) => {
    const owner = event?.sender?.id ?? 0
    if (event?.sender?.isDestroyed()) return { ok: false, reason: '编辑器窗口已关闭' }
    if (event?.sender && !owners.has(owner)) {
      owners.add(owner)
      event.sender.once('destroyed', () => { void sessions.close(owner); owners.delete(owner) })
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { ok: false, reason: '会话参数无效' }
    const input = payload as Record<string, unknown>

    const projectRoot = input.projectRoot
    if (typeof projectRoot !== 'string' || !projectRoot) return { ok: false, reason: '项目目录为空' }
    const normalizedRoot = normalizePath(projectRoot)
    if (!ctx.roots.has(normalizedRoot)) return { ok: false, reason: '项目目录未登记，无法打开引擎会话' }

    const unitFile = input.unitFile
    if (typeof unitFile !== 'string' || !unitFile) return { ok: false, reason: '单位文件路径为空' }
    let absUnit: string
    try {
      const realRoot = await fs.realpath(normalizedRoot)
      absUnit = await fs.realpath(path.resolve(unitFile))
      if (!isPathInside(realRoot, absUnit)) return { ok: false, reason: '单位文件链接指向项目目录外，已拒绝' }
    } catch {
      return { ok: false, reason: '无法校验单位文件真实路径，已拒绝' }
    }

    const view = asSessionView(input.view)
    if (!view.ok) return view
    const size = asSessionSize(input.size)
    if (!size.ok) return size

    const picked = await surveySessionDlc()
    if ('reason' in picked) return { ok: false, reason: picked.reason }
    const unit = await resolveUnitContent(absUnit, input.unitContent)
    if (!unit.ok) return unit

    // 打开前+启动时双重校验授权（防确认窗口期间被替换/撤销）
    const fresh = await readEngineDlcDir(rootOf(), picked.dlc.id)
    if (!fresh.ok || !fresh.dlc.sessionHostPath || !(await isEngineDlcAllowed(ctx, fresh.dlc))) {
      return { ok: false, reason: '引擎 DLC 授权已失效，请重新授权' }
    }
    return sessions.open(owner, ctx.nodeRuntime, fresh.dlc.sessionHostPath, fresh.dlc.dir, fresh.dlc.id, {
      unitFile: absUnit,
      unitContent: unit.content,
      projectRoot: normalizedRoot,
      view: view.view,
      size: size.size,
    })
  })

  ipc('dlc:sessionUpdate', async (event: Electron.IpcMainInvokeEvent | undefined, payload: unknown) => {
    const owner = event?.sender?.id ?? 0
    if (event?.sender?.isDestroyed()) return { ok: false, reason: '编辑器窗口已关闭' }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { ok: false, reason: '会话更新参数无效' }
    const input = payload as Record<string, unknown>
    const update: DlcSessionUpdateRequest = {}
    const view = asSessionView(input.view)
    if (!view.ok) return view
    if (Object.keys(view.view).length > 0) update.view = view.view
    const size = asSessionSize(input.size)
    if (!size.ok) return size
    if (input.size !== undefined) update.size = size.size
    const overrides = asTurretOverrides(input.turretOverrides)
    if (!overrides.ok) return overrides
    if (overrides.overrides.length > 0) update.turretOverrides = overrides.overrides
    if (input.turretOverridesReset !== undefined) {
      if (typeof input.turretOverridesReset !== 'boolean') return { ok: false, reason: 'turretOverridesReset 必须为布尔值' }
      update.turretOverridesReset = input.turretOverridesReset
    }
    return sessions.update(owner, update)
  })

  ipc('dlc:sessionClose', async (event: Electron.IpcMainInvokeEvent | undefined) => {
    const owner = event?.sender?.id ?? 0
    await sessions.close(owner)
    return { ok: true }
  })
}
