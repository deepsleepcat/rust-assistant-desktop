/**
 * 主进程铁锈战争工具集：AI 可以直接调用的项目操作（由 Electron 执行）。
 *
 * 安全设计：
 * - 所有工具运行在 Electron 主进程（Node），直接使用 fs；
 * - 路径一律经过 requireInsideRoot 校验，限制在项目根目录内；
 * - 前 5 个只读工具 AI 可自由使用；
 * - writeFile 必须经过用户审批（由 beforeToolCall 钩子拦截）。
 */
import path from 'node:path'
import fs from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { Type } from 'typebox'
import { assertNoLinkEscape, isPathInside } from './paths'
import { getHistory, DEFAULT_HISTORY_LIMITS } from './aiHistory'
import { MAX_HUNKS, MAX_TARGET_BYTES, applyUnifiedDiff, parseUnifiedDiff, type DiffHunk } from './applyDiff'
import { lintIniText } from '../src/features/editor/rustDiagnosticsCore'
import type { ProjectTool } from './ohMyPiProtocol'

const pathSchema = Type.String({ description: '相对项目根目录的路径，如 units/rifle.txt' })

/** 把 AI 给的相对路径解析为项目内绝对路径（越界抛错；盘符根/大小写与 paths.ts 一致） */
function resolveInside(rootPath: string, rel: string): string {
  const normalized = String(rel).replace(/^\/+/, '').replace(/\//g, path.sep)
  const abs = path.resolve(rootPath, normalized)
  if (!isPathInside(rootPath, abs)) throw new Error('路径超出项目目录范围')
  return abs
}

/** 词法校验 + 链接逃逸校验（M1：项目内 junction 不能把 AI 的读写重定向到根外） */
async function resolveInsideReal(rootPath: string, rel: string): Promise<string> {
  const abs = resolveInside(rootPath, rel)
  await assertNoLinkEscape(rootPath, abs)
  return abs
}

/** 供主进程审批流程复用：把 AI 相对路径解析为项目内绝对路径（与工具内部同一套校验） */
export function resolveAgentPath(root: string, rel: string): Promise<string> {
  return resolveInsideReal(root, rel)
}

const RUST_DIAGNOSTICS_MAX_FILE_BYTES = 5 * 1024 * 1024
const RUST_DIAGNOSTICS_MAX_ITEMS = 200
const RUST_DIAGNOSTICS_MAX_DETAILS_BYTES = 64 * 1024

type RustCodeEntry = CodeTableEntry & { translate?: string }
type RustValueType = { name: string; type: string; rule?: string; list?: string; describe?: string }
type RustDiagnostic = {
  source: 'disk'
  severity: 'error' | 'warning' | 'info'
  line: number
  column: number
  message: string
  suggestion: string
  ruleId?: string
  evidence?: string
}
type RustDiagnosticData = {
  codes: RustCodeEntry[]
  valueTypes: RustValueType[]
  keyZhToEn: Map<string, string>
  valueZhToEn: Map<string, string>
}

let rustDiagnosticData: Promise<RustDiagnosticData> | null = null

async function loadRustDiagnosticData(): Promise<RustDiagnosticData> {
  if (rustDiagnosticData) return rustDiagnosticData
  rustDiagnosticData = Promise.all([
    loadCodeTable(),
    readPublicDataFile('value_type.json'),
    readPublicDataFile('value_zh.json').catch(() => Buffer.from('{"data":{}}', 'utf8')),
  ]).then(([codes, valueTypesRaw, valueZhRaw]) => {
    const valueTypes = (JSON.parse(valueTypesRaw.toString('utf8')).data ?? []) as RustValueType[]
    const valueZh = (JSON.parse(valueZhRaw.toString('utf8')).data ?? {}) as Record<string, string>
    const keyZhToEn = new Map<string, string>()
    for (const code of codes) if (code.translate && code.code) keyZhToEn.set(code.translate, code.code)
    const valueZhToEn = new Map<string, string>()
    for (const [english, chinese] of Object.entries(valueZh)) if (english && chinese) valueZhToEn.set(chinese, english)
    return { codes, valueTypes, keyZhToEn, valueZhToEn }
  }).catch((err) => {
    rustDiagnosticData = null
    throw new Error(`诊断数据加载失败：${err instanceof Error ? err.message : String(err)}`, { cause: err })
  })
  return rustDiagnosticData
}

function diagnosticLineStarts(content: string): number[] {
  const starts = [0]
  for (let i = 0; i < content.length; i++) if (content[i] === '\n') starts.push(i + 1)
  return starts
}

function diagnosticLineNumber(starts: number[], offset: number): number {
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const mid = (low + high + 1) >> 1
    if (starts[mid] <= offset) low = mid
    else high = mid - 1
  }
  return low + 1
}

function diagnosticResultText(items: RustDiagnostic[], truncated: boolean): string {
  if (items.length === 0) return truncated ? '没有列出诊断项，但结果已截断，请缩小文件范围后重试。' : '未发现问题。'
  const lines = items.map((item) => `第 ${item.line} 行第 ${item.column} 列 [${item.severity}] ${item.message}${item.suggestion ? `；建议：${item.suggestion}` : ''}`)
  return `检查磁盘版本，共返回 ${items.length} 条${truncated ? '，结果已截断' : ''}：\n${lines.join('\n')}`
}

function diagnosticDetailsSize(details: { diagnostics: RustDiagnostic[] }): number {
  return Buffer.byteLength(JSON.stringify(details), 'utf8')
}

export function createRustDiagnosticsTool(rootPath: string): ProjectTool {
  return {
    name: 'rustDiagnostics',
    label: '检查铁锈配置',
    description:
      '只读检查项目内 .ini 或 .template 文件的铁锈战争基础配置语法。检查磁盘版本，不读取编辑器未保存内容，不写文件，不启动模组程序。返回错误、警告、信息、行列号和建议；结果可能因上限被截断。',
    parameters: Type.Object({ path: pathSchema }),
    async execute(_id, params) {
      const relPath = String((params as { path?: unknown }).path ?? '')
      if (!/\.(ini|template)$/i.test(relPath)) throw new Error('rustDiagnostics 仅支持 .ini 和 .template 文件')
      const file = await resolveInsideReal(rootPath, relPath)
      const stat = await fs.stat(file)
      if (stat.size > RUST_DIAGNOSTICS_MAX_FILE_BYTES) {
        return {
          content: [{ type: 'text', text: `文件过大（超过 ${RUST_DIAGNOSTICS_MAX_FILE_BYTES / 1024 / 1024}MB），已拒绝诊断。` }],
          details: { source: 'disk', path: relPath, size: stat.size, rejected: true },
        }
      }
      const buffer = await fs.readFile(file)
      const content = (buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf)
        ? buffer.subarray(3).toString('utf8')
        : buffer.toString('utf8')
      const data = await loadRustDiagnosticData()
      const codeByName = new Map(data.codes.map((code) => [code.code.toLowerCase(), code]))
      const valueTypeByName = new Map(data.valueTypes.map((type) => [type.type.toLowerCase(), type]))
      const lintData = {
        findCode: (key: string) => codeByName.get(key.toLowerCase()),
        findType: (type: string) => valueTypeByName.get(type.toLowerCase()),
        zhToEn: (key: string) => data.keyZhToEn.get(key),
        valueZhToEn: (value: string) => data.valueZhToEn.get(value),
      }
      const starts = diagnosticLineStarts(content)
      const diagnostics: RustDiagnostic[] = lintIniText(content, lintData).map((item) => ({
        source: 'disk',
        severity: item.severity,
        line: diagnosticLineNumber(starts, item.from),
        column: item.from - starts[diagnosticLineNumber(starts, item.from) - 1] + 1,
        message: item.message,
        suggestion: item.message.includes('不符合类型')
          ? '对照代码表修正该键的值'
          : item.message.includes('不在任何')
            ? '把该行移入 [节] 内，或删除此行'
            : '检查该行格式是否符合铁锈战争 .ini 规范',
      }))
      const allCount = diagnostics.length
      let items = diagnostics.slice(0, RUST_DIAGNOSTICS_MAX_ITEMS)
      let truncated = items.length < allCount
      while (items.length > 0 && diagnosticDetailsSize({ diagnostics: items }) > RUST_DIAGNOSTICS_MAX_DETAILS_BYTES) {
        items = items.slice(0, -1)
        truncated = true
      }
      const details = {
        source: 'disk',
        path: relPath,
        size: buffer.length,
        count: allCount,
        returned: items.length,
        truncated,
        unsavedEditorTextChecked: false,
        diagnostics: items,
      }
      return { content: [{ type: 'text', text: diagnosticResultText(items, truncated) }], details }
    },
  }
}

export interface SnapshotInfo {
  id?: string
  skipped: boolean
}

export function takeSnapshotInfo(snapshots: Map<string, SnapshotInfo>, toolCallId: string): SnapshotInfo | null {
  const info = snapshots.get(toolCallId) ?? null
  snapshots.delete(toolCallId)
  return info
}

export function clearSnapshotInfo(snapshots: Map<string, SnapshotInfo>): void {
  snapshots.clear()
}

export function createListProjectTool(rootPath: string): ProjectTool {
  return {
    name: 'listProject',
    label: '列出项目目录',
    description: '列出项目目录内容（相对路径，深度 1 层）。用于了解模组结构。',
    parameters: Type.Object({ path: Type.Optional(pathSchema) }),
    async execute(_id, params) {
      const p = params as { path?: string }
      // L-5：目录也可能是 junction——列表也不能读穿到根外
      const dir = p.path ? await resolveInsideReal(rootPath, p.path) : rootPath
      const entries = await fs.readdir(dir, { withFileTypes: true })
      return {
        content: [{ type: 'text', text: entries.map((e) => `${e.isDirectory() ? '[目录]' : '[文件]'} ${e.name}${e.isDirectory() ? '/' : ''}`).join('\n') || '（空目录）' }],
        details: {},
      }
    },
  }
}

export function createReadFileTool(rootPath: string): ProjectTool {
  return {
    name: 'readFile',
    label: '读取文件',
    description: '读取项目内文件内容（相对路径）。用于查看单位定义、模板等。',
    parameters: Type.Object({ path: pathSchema }),
    async execute(_id, params) {
      const p = params as { path: string }
      const file = await resolveInsideReal(rootPath, p.path)
      // 与 fs:readFile 对称的 64MB 上限：AI 是远程模型，可能被项目内恶意内容
      // prompt 注入后反复调用只读工具读大文件 → 全量读入会拖垮主进程
      const st = await fs.stat(file)
      if (st.size > 64 * 1024 * 1024) {
        return {
          content: [{ type: 'text', text: `文件过大（${(st.size / 1024 / 1024).toFixed(1)}MB，超过 64MB 上限），已拒绝读取。可用 sectionOutline 查看结构。` }],
          details: { size: st.size },
        }
      }
      const buf = await fs.readFile(file)
      const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
      const content = (hasBom ? buf.subarray(3).toString('utf8') : buf.toString('utf8')).slice(0, 20000)
      return {
        content: [{ type: 'text', text: content + (content.length >= 20000 ? '\n...（内容过长已截断）' : '') }],
        details: { size: buf.length },
      }
    },
  }
}

export function createSearchTool(rootPath: string): ProjectTool {
  return {
    name: 'searchInProject',
    label: '搜索项目',
    description: '搜索项目根目录第一层文件的文件名中的关键词（不递归子目录、不搜索文件内容）。如需要内容请用 readFile。',
    parameters: Type.Object({ query: Type.String({ description: '搜索关键词' }) }),
    async execute(_id, params) {
      const p = params as { query: string }
      const root = rootPath
      const query = String(p.query).toLowerCase()
      const entries = await fs.readdir(root, { withFileTypes: true })
      const matches = entries.filter((e) => e.name.toLowerCase().includes(query)).map((e) => e.name)
      return {
        content: [{ type: 'text', text: matches.length ? `找到 ${matches.length} 个：\n${matches.join('\n')}` : `未找到包含「${p.query}」的文件` }],
        details: { count: matches.length },
      }
    },
  }
}

export function createOutlineTool(rootPath: string): ProjectTool {
  return {
    name: 'sectionOutline',
    label: '查看节大纲',
    description: '查看文件的节（Section）大纲，如 [core] [attack] [turret_1]。',
    parameters: Type.Object({ path: pathSchema }),
    async execute(_id, params) {
      const p = params as { path: string; content: string }
      const file = await resolveInsideReal(rootPath, p.path)
      // 与 readFile 一致的大小上限：节大纲也需全量读入，超限时给提示而不是 OOM
      const st = await fs.stat(file)
      if (st.size > 64 * 1024 * 1024) {
        return {
          content: [{ type: 'text', text: `文件过大（${(st.size / 1024 / 1024).toFixed(1)}MB，超过 64MB 上限），已拒绝读取` }],
          details: { size: st.size },
        }
      }
      const content = await fs.readFile(file, 'utf8')
      const lines = content.split(/\r?\n/)
      const sections = lines
        .map((line, index) => (/^\s*\[.+?\]\s*$/.test(line) ? `[${line.trim().slice(1, -1)}] 第 ${index + 1} 行` : null))
        .filter((s): s is string => s !== null)
      return {
        content: [{ type: 'text', text: sections.length ? sections.join('\n') : '（无节）' }],
        details: {},
      }
    },
  }
}

/** 写文件：经过审批后调用；用临时文件 + 原子替换，不破坏原文件。
 * 写盘前记录旧内容快照（任务 2）：撤销/历史入口靠快照 id 关联到本次工具调用。 */
export function createWriteFileTool(rootPath: string, snapshots: Map<string, SnapshotInfo>): ProjectTool {
  return {
    name: 'writeFile',
    label: '写入文件',
    description: '写入/修改项目内文件（相对路径，内容为完整文件）。**必须等待用户审批**。',
    parameters: Type.Object({
      path: pathSchema,
      content: Type.String({ description: '完整文件内容（不是增量补丁）' }),
    }),
    async execute(toolCallId, params, signal) {
      const p = params as { path: string; content: string }
      const file = await resolveInsideReal(rootPath, p.path)
      // LOW-2：与 fs:writeFile 的 64MB 上限对称——提示注入诱导 AI 写超大文件
      // 会填满项目所在磁盘，必须限制
      if (Buffer.byteLength(p.content, 'utf8') > 64 * 1024 * 1024) {
        return {
          content: [{ type: 'text', text: '写入失败：内容超过 64MB 上限，请拆分或精简内容' }],
          details: {},
        }
      }
      const existed = await fs.access(file).then(() => true).catch(() => false)
      // 写盘前快照：旧内容（撤销 = 恢复它）；文件不存在也记一条 null 快照（撤销 = 删除新建文件）。
      // 快照失败（读不到/超限）不阻断写入，但记录 skipped 让界面提示「本次修改不可撤销」。
      let snapshot: SnapshotInfo
      try {
        if (existed) {
          const st = await fs.stat(file).catch(() => null)
          if (st && st.size <= DEFAULT_HISTORY_LIMITS.maxEntryBytes) {
            const id = await getHistory().addSnapshot(rootPath, p.path, await fs.readFile(file, 'utf8'))
            if (id) snapshot = { id, skipped: false }
            else snapshot = { skipped: true } // 内容超限（与 stat 上限一致，理论上不会发生）
          } else {
            snapshot = { skipped: true } // 文件过大：快照库有单条上限，跳过
          }
        } else {
          const id = await getHistory().addSnapshot(rootPath, p.path, null)
          if (id) snapshot = { id, skipped: false }
          else snapshot = { skipped: true }
        }
      } catch (err) {
        console.warn('[writeFile] 快照失败，本次写入不可撤销:', err)
        snapshot = { skipped: true }
      }
      snapshots.set(toolCallId, snapshot)
      await fs.mkdir(path.dirname(file), { recursive: true })
      const tmp = path.join(path.dirname(file), `.${path.basename(file)}.ai-${randomUUID()}.tmp`)
      try {
        await fs.writeFile(tmp, p.content, { encoding: 'utf8', signal })
        signal?.throwIfAborted()
        await fs.rename(tmp, file)
      } catch (err) {
        await fs.rm(tmp, { force: true }).catch(() => undefined)
        throw err
      }
      return {
        content: [{ type: 'text', text: `${existed ? '已修改' : '已新增'} ${p.path}（${p.content.length} 字符）` }],
        details: { path: p.path },
      }
    },
  }
}

/** 局部补丁编辑（M27-1）：对已有文件应用 unified diff（不改动 diff 之外的内容）。
 * 与 writeFile 相同的安全边界：路径校验、大小上限、写前快照（撤销入口）、原子替换。
 * 审批流程在 ai.ts 的 beforeToolCall 中与 writeFile 共用（应用后的完整内容参与行级 diff 预览）。 */
export function createApplyDiffTool(rootPath: string, snapshots: Map<string, SnapshotInfo>): ProjectTool {
  return {
    name: 'applyDiff',
    label: '局部修改文件',
    description:
      '对已有文件应用 unified diff 做局部修改（只改 diff 覆盖的行，其余内容不动）。' +
      'diff 格式：@@ -旧起始行[,旧行数] +新起始行[,新行数] @@ 头 + 行块（空格=上下文行、-=删除行、+=新增行）。' +
      '先 readFile 查看当前内容再生成 diff；diff 中的上下文行必须与文件实际内容一致，' +
      '行号/行数不符会被拒绝。新建文件请用 writeFile。**必须等待用户审批**。',
    parameters: Type.Object({
      path: pathSchema,
      diff: Type.String({ description: 'unified diff 补丁（@@ 头 + 行块）' }),
    }),
    async execute(toolCallId, params, signal) {
      const p = params as { path: string; diff: string }
      const file = await resolveInsideReal(rootPath, p.path)
      const st = await fs.stat(file).catch(() => null)
      if (!st?.isFile()) {
        return {
          content: [{ type: 'text', text: '目标文件不存在：applyDiff 只能修改已有文件，新建文件请用 writeFile' }],
          details: {},
        }
      }
      if (st.size > MAX_TARGET_BYTES) {
        return {
          content: [{ type: 'text', text: `文件过大（${(st.size / 1024 / 1024).toFixed(1)}MB，超过 64MB 上限），无法应用 diff` }],
          details: { size: st.size },
        }
      }
      let hunks: DiffHunk[]
      try {
        hunks = parseUnifiedDiff(p.diff)
      } catch (err) {
        return {
          content: [{ type: 'text', text: `diff 解析失败：${err instanceof Error ? err.message : String(err)}。请修正后重试` }],
          details: { ok: false },
        }
      }
      if (hunks.length > MAX_HUNKS) {
        return {
          content: [{ type: 'text', text: `diff 片段过多（${hunks.length} 个，超过 ${MAX_HUNKS} 个上限）：请精简为少量精确修改` }],
          details: { ok: false },
        }
      }
      // BOM 剥离后应用（readFile 工具给 AI 看的内容也是剥 BOM 的——AI 按所见
      // 内容生成 diff，第 1 行 hunk 才不会误拒；写回时保留 BOM 原样）
      const buf = await fs.readFile(file)
      const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
      const oldText = hasBom ? buf.subarray(3).toString('utf8') : buf.toString('utf8')
      const applied = applyUnifiedDiff(oldText, hunks)
      if (!applied.ok) {
        return { content: [{ type: 'text', text: `diff 应用失败：${applied.error}` }], details: { ok: false } }
      }
      // 写盘前快照（撤销入口）：与 writeFile 同一机制；文件过大时跳过（不可撤销提示）。
      // 快照存原始字节内容（含 BOM）：撤销恢复 = 与修改前完全一致
      let snapshot: SnapshotInfo
      try {
        if (st.size <= DEFAULT_HISTORY_LIMITS.maxEntryBytes) {
          const id = await getHistory().addSnapshot(rootPath, p.path, buf.toString('utf8'))
          if (id) snapshot = { id, skipped: false }
          else snapshot = { skipped: true }
        } else {
          snapshot = { skipped: true }
        }
      } catch (err) {
        console.warn('[applyDiff] 快照失败，本次修改不可撤销:', err)
        snapshot = { skipped: true }
      }
      snapshots.set(toolCallId, snapshot)
      const tmp = path.join(path.dirname(file), `.${path.basename(file)}.ai-${randomUUID()}.tmp`)
      try {
        await fs.writeFile(tmp, (hasBom ? '\uFEFF' : '') + applied.text, 'utf8')
        signal?.throwIfAborted()
        await fs.rename(tmp, file)
      } catch (err) {
        await fs.rm(tmp, { force: true }).catch(() => undefined)
        throw err
      }
      return {
        content: [{ type: 'text', text: `已应用补丁到 ${p.path}（${hunks.length} 个片段）` }],
        details: { path: p.path, hunks: hunks.length },
      }
    },
  }
}

/** grep 跳过目录：工具链/版本库/构建产物，防止误搜无关内容与拖慢遍历 */
const GREP_SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.zcode', 'build', 'coverage', '.vite'])
/** 单次 grep 遍历文件数上限（防止超大项目递归把主进程卡死） */
const GREP_MAX_FILES = 2000
/** 单文件大小上限（1MB）：大文件不可能是合理搜索目标 */
const GREP_MAX_FILE_BYTES = 1024 * 1024
/** 单文件搜索行数上限（防单行海量文件拖慢） */
const GREP_MAX_LINES_PER_FILE = 5000
/** 单次 grep 累计读取字节预算（20MB）：防止 AI 反复调用拖垮主进程 */
const GREP_READ_BUDGET = 20 * 1024 * 1024
/** 命中行展示长度上限 */
const GREP_LINE_SHOW = 120

/** 项目内容搜索（M27-1）：递归搜索文本关键词，返回 文件:行号:该行内容。
 * 只读工具（无需审批）。安全边界：目录遍历逐级做链接逃逸校验（junction 不能把
 * 搜索引到项目外）；二进制/超大文件/工具链目录一律跳过。 */
export function createGrepTool(rootPath: string): ProjectTool {
  return {
    name: 'grepInProject',
    label: '搜索项目内容',
    description:
      '在项目文件中递归搜索文本关键词（大小写不敏感），返回 文件:行号:该行内容。' +
      '用于定位引用关系、查找重复定义/调用点。可限定子目录（path 参数），maxResults 控制结果上限。',
    parameters: Type.Object({
      query: Type.String({ description: '搜索关键词，如 isFlying、maxHp、单位名' }),
      path: Type.Optional(pathSchema),
      maxResults: Type.Optional(Type.Number({ description: '结果上限（默认 20，最大 50）' })),
    }),
    async execute(_id, params) {
      const p = params as { query: string; path?: string; maxResults?: number }
      const keyword = String(p.query ?? '').trim()
      if (!keyword) return { content: [{ type: 'text', text: '请输入搜索关键词' }], details: {} }
      const root = rootPath
      const start = p.path ? await resolveInsideReal(root, p.path) : root
      const limit = Math.min(Math.max(1, Math.floor(Number(p.maxResults) || 20)), 50)
      const lower = keyword.toLowerCase()

      // 迭代式收集文件（显式栈防深层目录递归栈溢出；逐级链接逃逸校验）。
      // visited 按真实路径去重：多个链接指向同一真实目录只进一次，
      // 也防「互为链接的目录环」无限展开（某些环境下 junction 可能被报为目录）
      const files: string[] = []
      const visited = new Set<string>()
      const stack: string[] = [start]
      while (stack.length > 0 && files.length < GREP_MAX_FILES) {
        const dir = stack.pop() as string
        const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => null)
        if (!entries) continue
        for (const e of entries) {
          if (files.length >= GREP_MAX_FILES) break
          const child = path.join(dir, e.name)
          if (e.isDirectory()) {
            if (GREP_SKIP_DIRS.has(e.name)) continue
            // 目录本身也可能被替换为链接（junction）：真实路径在项目内才进入
            try {
              const real = await fs.realpath(child)
              await assertNoLinkEscape(root, child)
              if (visited.has(real)) continue
              visited.add(real)
            } catch {
              continue // 链接指向项目外/不可解析：跳过
            }
            stack.push(child)
          } else if (e.isFile()) {
            files.push(child)
          } else if (e.isSymbolicLink()) {
            // 符号链接文件/目录：目标在项目内才跟随（防链接把搜索引到项目外）
            try {
              const real = await fs.realpath(child)
              await assertNoLinkEscape(root, child)
              const st = await fs.stat(child)
              if (st.isDirectory()) {
                if (visited.has(real)) continue
                visited.add(real)
                stack.push(child)
              } else if (st.isFile()) {
                files.push(child)
              }
            } catch {
              continue
            }
          }
        }
      }

      const hits: string[] = []
      let readBytes = 0
      for (const f of files) {
        if (hits.length >= limit || readBytes >= GREP_READ_BUDGET) break
        // TOCTOU 防护：目录校验与读取之间文件可能被替换为指向项目外的链接
        try {
          await assertNoLinkEscape(root, f)
        } catch {
          continue
        }
        const st = await fs.stat(f).catch(() => null)
        if (!st?.isFile() || st.size === 0 || st.size > GREP_MAX_FILE_BYTES) continue
        // 二进制检测：读前 8KB 查 NUL 字节（文本文件不会含 NUL）；读取失败跳过该文件
        const head = Buffer.alloc(Math.min(8192, st.size))
        let isBinary: boolean
        try {
          const fh = await fs.open(f, 'r')
          try {
            await fh.read(head, 0, head.length, 0)
          } finally {
            await fh.close()
          }
          isBinary = head.includes(0)
        } catch {
          continue
        }
        if (isBinary) continue
        const content = await fs.readFile(f, 'utf8').catch(() => null)
        if (content === null) continue
        readBytes += content.length
        const rel = path.relative(root, f).split(path.sep).join('/')
        const lines = content.split(/\r?\n/)
        const scanLines = Math.min(lines.length, GREP_MAX_LINES_PER_FILE)
        for (let i = 0; i < scanLines; i++) {
          if (hits.length >= limit) break
          const line = lines[i]
          if (line.toLowerCase().includes(lower)) {
            hits.push(`${rel}:${i + 1}: ${line.slice(0, GREP_LINE_SHOW)}`)
          }
        }
      }
      const truncated = readBytes >= GREP_READ_BUDGET || files.length >= GREP_MAX_FILES
      return {
        content: [
          {
            type: 'text',
            text: hits.length
              ? `找到 ${hits.length} 处匹配：\n${hits.join('\n')}${truncated ? '\n（搜索达到预算上限，结果可能不完整）' : ''}`
              : `未找到包含「${keyword}」的内容`,
          },
        ],
        details: { count: hits.length, truncated },
      }
    },
  }
}

/** 读取 public/data 下的数据文件：
 * 生产（dist-electron/electron）用 __dirname 定位；测试环境（vitest 无真实 __dirname）
 * 回退到进程工作目录定位。仅「文件不存在」（ENOENT）才尝试下一候选——
 * 权限/损坏等真实错误直接抛出，避免诊断失真。 */
async function readPublicDataFile(name: string): Promise<Buffer> {
  const candidates = [
    path.join(__dirname, '..', '..', 'public', 'data', name),
    path.join(process.cwd(), 'public', 'data', name),
  ]
  for (const p of candidates) {
    try {
      return await fs.readFile(p)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
      // 该候选不存在：尝试下一个
    }
  }
  throw new Error(`数据文件不存在：${name}`)
}

/** 代码表查询：直接读 public/data/code.json（主进程 Node 环境用 fs，不用 fetch） */
interface CodeTableEntry {
  code: string
  translate: string
  description: string
  type: string
  section: string
}
interface AliasEntry {
  alias: string
  code: string
}
let codeTableCache: CodeTableEntry[] | null = null
/** M35：字段别名缓存（旧字段名 → 现行 code；查询时把别名命中映射到目标字段） */
let aliasTableCache: AliasEntry[] | null = null

async function loadCodeTable(): Promise<CodeTableEntry[]> {
  if (codeTableCache) return codeTableCache
  const raw = await readPublicDataFile('code.json')
  const parsed = JSON.parse(raw.toString('utf8')) as { data?: CodeTableEntry[] }
  codeTableCache = parsed.data ?? []
  return codeTableCache
}

async function loadAliasTable(): Promise<AliasEntry[]> {
  if (aliasTableCache) return aliasTableCache
  const raw = await readPublicDataFile('aliases.json')
  const parsed = JSON.parse(raw.toString('utf8')) as { data?: AliasEntry[] }
  aliasTableCache = parsed.data ?? []
  return aliasTableCache
}

/** 字段是否命中查询（code/translate/别名 任一命中；别名大小写不敏感） */
async function codeEntryMatches(e: CodeTableEntry, q: string, rawQuery: string): Promise<boolean> {
  if (e.code.toLowerCase().includes(q) || e.translate.includes(rawQuery)) return true
  const target = e.code.toLowerCase()
  for (const a of await loadAliasTable()) {
    if (a.code.toLowerCase() === target && a.alias.toLowerCase().includes(q)) return true
  }
  return false
}

export function createCodeTableTool(): ProjectTool {
  return {
    name: 'codeTable',
    label: '查询代码表',
    description: '查询铁锈战争代码表：输入英文键或中文译名，返回字段说明/值类型/所属节。',
    parameters: Type.Object({ query: Type.String({ description: '键名或中文译名，如 name、价格、maxHp' }) }),
    async execute(_id, params) {
      const p = params as { query: string }
      try {
        const entries = await loadCodeTable()
        const q = String(p.query).trim().toLowerCase()
        const matches: CodeTableEntry[] = []
        for (const e of entries) {
          if (await codeEntryMatches(e, q, String(p.query).trim())) matches.push(e)
        }
        const top = matches.slice(0, 10)
        return {
          content: [{
            type: 'text',
            text: top.length
              ? top.map((e) => `${e.code}（${e.translate}）\n  类型: ${e.type} | 节: ${e.section}\n  ${e.description}`).join('\n\n')
              : `代码表中未找到「${p.query}」`,
          }],
          details: { count: top.length },
        }
      } catch (err) {
        throw new Error(`代码表加载失败：${err instanceof Error ? err.message : String(err)}`, { cause: err })
      }
    },
  }
}

/** ── M26-3 参考知识检索（query_reference）：代码表/逻辑词库/单位库/节 多源查询 ── */

interface VocabEntry {
  word: string
  explanation: string
}
interface UnitEntry {
  name: string
  zhName?: string
  zhDesc?: string
}
interface SectionEntry {
  code: string
  translate: string
}
interface ReferenceData {
  code: CodeTableEntry[]
  vocab: VocabEntry[]
  units: UnitEntry[]
  sections: SectionEntry[]
}
let referenceCache: ReferenceData | null = null

/** 全量加载参考数据（每文件缓存；任一文件失败降级为空数组，不阻塞其它源）。
 * 代码表加载失败时不写缓存（下次调用重试），避免整进程生命周期内代码表源永久失效 */
async function loadReferenceData(): Promise<ReferenceData> {
  if (referenceCache) return referenceCache
  const [codeRaw, vocabRaw, dialectRaw, unitsRaw, sectionRaw] = await Promise.all([
    loadCodeTable().catch(() => null),
    readPublicDataFile('vocabulary.json')
      .then((b) => (JSON.parse(b.toString('utf8')).words ?? []) as VocabEntry[])
      .catch(() => []),
    readPublicDataFile('dialect.json')
      .then((b) => (JSON.parse(b.toString('utf8')).words ?? []) as VocabEntry[])
      .catch(() => []),
    readPublicDataFile('units.json')
      .then((b) => (JSON.parse(b.toString('utf8')).data ?? []) as UnitEntry[])
      .catch(() => []),
    readPublicDataFile('section.json')
      .then((b) => (JSON.parse(b.toString('utf8')).data ?? []) as SectionEntry[])
      .catch(() => []),
  ])
  if (codeRaw) {
    referenceCache = { code: codeRaw, vocab: [...vocabRaw, ...dialectRaw], units: unitsRaw, sections: sectionRaw }
    return referenceCache
  }
  // 代码表失败：本次返回其余源（不缓存，下次调用重试）
  return { code: [], vocab: [...vocabRaw, ...dialectRaw], units: unitsRaw, sections: sectionRaw }
}

/** 查询参考知识（M26-3）：多源检索，返回带来源标注的条目。
 * domain 限定来源：code=代码表 / logic=逻辑词库 / unit=单位库 / section=节 / all=全部。 */
export function createQueryReferenceTool(): ProjectTool {
  return {
    name: 'queryReference',
    label: '查询参考知识',
    description:
      '查询铁锈战争参考知识库（多源）：代码表字段（英文键或中文译名 → 说明/值类型/所属节）、逻辑语法词（谓词/函数，如 isFlying、breadUnitMemory）、官方单位、节名。' +
      'domain 可选 code / logic / unit / section（缺省 all）。比 codeTable 覆盖更广，遇到不认识的字段、逻辑词或单位名先用它查。',
    parameters: Type.Object({
      query: Type.String({ description: '关键词（英文或中文），如 maxHp、飞行、坦克、core' }),
      domain: Type.Optional(Type.String({ description: '限定来源：code / logic / unit / section（缺省 all）' })),
    }),
    async execute(_id, params) {
      const p = params as { query: string; domain?: string }
      const q = String(p.query).trim().toLowerCase()
      if (!q) return { content: [{ type: 'text', text: '请输入查询关键词' }], details: {} }
      const domain = p.domain ?? 'all'
      const data = await loadReferenceData()
      // all 模式每源独立上限（防代码表独占 12 条挤掉其它源）；单域模式 12 条
      const perSourceCap = domain === 'all' ? 4 : 12
      const totalCap = domain === 'all' ? 16 : 12
      const lines: string[] = []
      const push = (text: string): void => { if (lines.length < totalCap) lines.push(text) }

      if (domain === 'all' || domain === 'code') {
        let count = 0
        for (const e of data.code) {
          if (await codeEntryMatches(e, q, p.query.trim())) {
            push(`[代码表] ${e.code}（${e.translate}）\n  类型: ${e.type} | 节: ${e.section}\n  ${e.description ?? ''}`)
            if (++count >= perSourceCap) break
          }
        }
      }
      if (domain === 'all' || domain === 'logic') {
        let count = 0
        for (const v of data.vocab) {
          if (v.word.toLowerCase().includes(q) || (v.explanation ?? '').includes(p.query.trim())) {
            push(`[逻辑词库] ${v.word}\n  ${v.explanation}`)
            if (++count >= perSourceCap) break
          }
        }
      }
      if (domain === 'all' || domain === 'unit') {
        let count = 0
        for (const u of data.units) {
          if (u.name.toLowerCase().includes(q) || (u.zhName ?? '').includes(p.query.trim())) {
            push(`[单位] ${u.name}${u.zhName ? `（${u.zhName}）` : ''}\n  ${u.zhDesc ?? ''}`)
            if (++count >= perSourceCap) break
          }
        }
      }
      if (domain === 'all' || domain === 'section') {
        let count = 0
        for (const s of data.sections) {
          if (s.code.toLowerCase().includes(q) || s.translate.includes(p.query.trim())) {
            push(`[节] ${s.code}（${s.translate}）`)
            if (++count >= perSourceCap) break
          }
        }
      }
      return {
        content: [{ type: 'text', text: lines.length ? lines.join('\n\n') : `参考知识中未找到「${p.query}」` }],
        details: { count: lines.length, domain },
      }
    },
  }
}

/** 检查用例生成（M19，P2 任务 3）：AI 生成声明式检查规则（JSON），
 * 界面可「试运行」验证后保存为项目规则（rules/*.json）。
 * 安全边界：只接受声明式 schema（validateRuleSet 校验），不执行任何脚本。 */
export function createGenerateCheckCasesTool(): ProjectTool {
  return {
    name: 'generateCheckCases',
    label: '生成检查用例',
    description:
      '生成针对单位文件的声明式检查用例（JSON 数组）。规则元素：{id, title, description?, section?, key, severity?(error/warning/info), check:{type, min?, max?, values?, pattern?}}。' +
      'check.type 只能是 numeric-range / required-key / forbidden-value / regex-match / enum-value。' +
      '先 readFile 查看目标单位，用例必须贴合实际字段与数值；规则只做键值校验，不能表达任意逻辑。',
    parameters: Type.Object({
      targetPath: Type.Optional(pathSchema),
      rules: Type.Array(
        Type.Object({
          id: Type.String(),
          title: Type.String(),
          description: Type.Optional(Type.String()),
          section: Type.Optional(Type.String()),
          key: Type.Optional(Type.String()),
          severity: Type.Optional(Type.String()),
          check: Type.Any(),
        }),
      ),
      note: Type.Optional(Type.String({ description: '用例说明（写给用户看的简短说明）' })),
    }),
    async execute(_id, params) {
      const p = params as { targetPath?: string; rules: unknown[]; note?: string }
      const { validateRuleSet } = await import('../src/features/editor/semanticChecks/ruleSchema.js')
      const v = validateRuleSet({ formatVersion: 1, name: 'AI 生成规则', rules: p.rules })
      if (!v.ok) {
        return {
          content: [
            {
              type: 'text',
              text: `检查用例格式有误，请修正后重试：\n${v.errors.join('\n')}\n（用例只能使用声明式检查：numeric-range/required-key/forbidden-value/regex-match/enum-value）`,
            },
          ],
          details: { ok: false, errors: v.errors },
        }
      }
      const lines = v.set.rules.map(
        (r) => `- ${r.title}（${r.id}）：${r.description ?? describeCheck(r.check)}${r.section ? `，节 [${r.section}]` : ''}${r.key ? `，键 ${r.key}` : ''}${r.severity ? `，级别 ${r.severity}` : ''}`,
      )
      const targetLine = p.targetPath ? `目标文件：${p.targetPath}\n` : ''
      const noteLine = p.note ? `说明：${p.note}\n` : ''
      return {
        content: [
          {
            type: 'text',
            text: `已生成 ${v.set.rules.length} 条检查用例：\n${lines.join('\n')}\n\n${targetLine}${noteLine}点击卡片上的「试运行」验证用例，验证通过后可「保存为项目规则」（写入项目 rules/ 目录，编辑器/质检/报告即时生效）。`,
          },
        ],
        details: { ok: true, rules: v.set.rules, targetPath: p.targetPath ?? null, note: p.note ?? null },
      }
    },
  }
}

/** 检查类型的人类可读描述（工具结果展示用） */
function describeCheck(check: { type: string; min?: number; max?: number; values?: string[]; pattern?: string }): string {
  switch (check.type) {
    case 'numeric-range':
      return `数值 ${check.min !== undefined ? `≥ ${check.min}` : ''}${check.min !== undefined && check.max !== undefined ? ' 且 ' : ''}${check.max !== undefined ? `≤ ${check.max}` : ''}`
    case 'required-key':
      return '节内必须存在该键'
    case 'forbidden-value':
      return `禁用值：${(check.values ?? []).join('、')}`
    case 'enum-value':
      return `允许值：${(check.values ?? []).join('、')}`
    case 'regex-match':
      return `匹配 ${check.pattern}`
    default:
      return check.type
  }
}

export function createRustAgentTools(rootPath: string, snapshots: Map<string, SnapshotInfo>): ProjectTool[] {
  return [
    createListProjectTool(rootPath),
    createReadFileTool(rootPath),
    createSearchTool(rootPath),
    createCodeTableTool(),
    createQueryReferenceTool(),
    createOutlineTool(rootPath),
    createGrepTool(rootPath),
    createRustDiagnosticsTool(rootPath),
    createWriteFileTool(rootPath, snapshots),
    createApplyDiffTool(rootPath, snapshots),
    createGenerateCheckCasesTool(),
  ]
}

export const createRustProjectTools = createRustAgentTools
