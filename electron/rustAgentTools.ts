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
import { assertNoLinkEscape, isAnyPlatformAbsolute, isPathInside, normalizePath } from './paths'
import { configSetting, findConfigCommentStart, isConfigTrue, parseConfigIni, UNCLOSED_MULTILINE_MESSAGE } from '../src/services/configSyntax'
import { searchProjectFiles } from './projectSearch'
import { isExcluded } from './modScan'
import { getHistory, DEFAULT_HISTORY_LIMITS } from './aiHistory'
import { MAX_HUNKS, MAX_TARGET_BYTES, applyUnifiedDiff, parseUnifiedDiff, type DiffHunk } from './applyDiff'
import { checkLocalNumericRule, lintIniText, RUST_LOCAL_VALUE_RULES } from '../src/features/editor/rustDiagnosticsCore'
import type { AiDiskRead, AiProjectFileSearch, AiProjectTextSearch, AiRustDiagnostics, AiSectionOutline, AiUnitAssetCheck, AiUnitTemplateTrace } from '../src/types/ai'
import type { ProjectTool } from './ohMyPiProtocol'
import { isPreviewableAudio, isPreviewableImage } from '../src/utils/paths'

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
type RustDiagnostic = AiRustDiagnostics['diagnostics'][number]
type RustDiagnosticData = {
  codes: RustCodeEntry[]
  valueTypes: RustValueType[]
  keyZhToEn: Map<string, string>
  sectionZhToEn: Map<string, string>
  valueZhToEn: Map<string, string>
}

let rustDiagnosticData: Promise<RustDiagnosticData> | null = null

async function loadRustDiagnosticData(): Promise<RustDiagnosticData> {
  if (rustDiagnosticData) return rustDiagnosticData
  rustDiagnosticData = Promise.all([
    loadCodeTable(),
    readPublicDataFile('value_type.json'),
    readPublicDataFile('value_zh.json').catch(() => Buffer.from('{"data":{}}', 'utf8')),
    readPublicDataFile('section.json'),
  ]).then(([codes, valueTypesRaw, valueZhRaw, sectionsRaw]) => {
    const valueTypes = (JSON.parse(valueTypesRaw.toString('utf8')).data ?? []) as RustValueType[]
    const valueZh = (JSON.parse(valueZhRaw.toString('utf8')).data ?? {}) as Record<string, string>
    const sections = (JSON.parse(sectionsRaw.toString('utf8')).data ?? []) as Array<{ code?: string; translate?: string }>
    const keyZhToEn = new Map<string, string>()
    for (const code of codes) if (code.translate && code.code) keyZhToEn.set(code.translate, code.code)
    const sectionZhToEn = new Map<string, string>()
    for (const section of sections) if (section.translate && section.code) sectionZhToEn.set(section.translate, section.code)
    const valueZhToEn = new Map<string, string>()
    for (const [english, chinese] of Object.entries(valueZh)) if (english && chinese) valueZhToEn.set(chinese, english)
    return { codes, valueTypes, keyZhToEn, sectionZhToEn, valueZhToEn }
  }).catch((err) => {
    rustDiagnosticData = null
    throw new Error(`诊断数据加载失败：${err instanceof Error ? err.message : String(err)}`, { cause: err })
  })
  return rustDiagnosticData
}

// 和配置解析器采用相同的物理换行定义；切片时保留文件本身的换行符。
const FILE_LINE_BREAK = /\r\n|[\r\n]/

function diagnosticLineStarts(content: string): number[] {
  const starts = [0]
  const breaks = new RegExp(FILE_LINE_BREAK, 'g')
  while (breaks.exec(content)) starts.push(breaks.lastIndex)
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

function diagnosticResultText(items: RustDiagnostic[], truncated: boolean, rangeLabel: string): string {
  const scope = `磁盘版本${rangeLabel}`
  if (items.length === 0) {
    if (truncated) return `${scope}没有列出诊断项，但结果已截断，请缩小行范围后重试。`
    return `${rangeLabel ? scope : ''}未发现问题。`
  }
  const lines = items.map((item) => `第 ${item.line} 行第 ${item.column} 列 [${item.severity}] ${item.message}${item.suggestion ? `；建议：${item.suggestion}` : ''}`)
  return `检查${scope}，共返回 ${items.length} 条${truncated ? '，结果已截断' : ''}：\n${lines.join('\n')}`
}

function diagnosticDetailsSize(details: { diagnostics: RustDiagnostic[] }): number {
  return Buffer.byteLength(JSON.stringify(details), 'utf8')
}

export function createRustDiagnosticsTool(rootPath: string): ProjectTool {
  return {
    name: 'rustDiagnostics',
    label: '检查铁锈配置',
    description:
      '只读检查项目内 .ini 或 .template 文件的铁锈战争基础配置语法。检查磁盘版本，不读取编辑器未保存内容，不写文件，不启动模组程序。' +
      '可传 startLine/endLine 只列出起始位置落在范围内的诊断，仍使用全文件解析上下文。返回行列号和建议；结果可能因上限被截断。' +
      '审阅单位配置可传 includeSemantics: true，额外检查直接声明的生命值、质量、半径、价格、移动及转向速度；不展开模板或变量。',
    parameters: Type.Object({
      path: pathSchema,
      startLine: Type.Optional(Type.Integer({ minimum: 1, description: '起始行（1 起始，默认首行）' })),
      endLine: Type.Optional(Type.Integer({ minimum: 1, description: '结束行（包含，默认末行）' })),
      includeSemantics: Type.Optional(Type.Boolean({ description: '额外运行文件内数值语义检查（默认关闭）' })),
    }),
    async execute(_id, params) {
      const p = params as { path?: string; startLine?: number; endLine?: number; includeSemantics?: boolean }
      const relPath = String(p.path ?? '')
      if (!/\.(ini|template)$/i.test(relPath)) throw new Error('rustDiagnostics 仅支持 .ini 和 .template 文件')
      for (const line of [p.startLine, p.endLine]) {
        if (line !== undefined && (!Number.isSafeInteger(line) || line < 1)) throw new Error('行号必须是正整数')
      }
      const startLine = p.startLine ?? 1
      if (p.endLine !== undefined && p.endLine < startLine) throw new Error('endLine 不能小于 startLine')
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
      const endLine = p.endLine ?? starts.length
      if (startLine > starts.length || endLine > starts.length) throw new Error(`行范围超出文件（磁盘文件共 ${starts.length} 行）`)
      const range = p.startLine !== undefined || p.endLine !== undefined ? { startLine, endLine } : undefined
      const rangeLabel = range ? `第 ${startLine}–${endLine} 行` : ''
      const from = starts[startLine - 1]
      const next = starts[endLine] ?? Infinity
      const diagnostics: RustDiagnostic[] = []
      const basicErrorLines = new Set<number>()
      let allCount = 0
      for (const item of lintIniText(content, lintData)) {
        if (item.from < from || item.from >= next) continue
        allCount++
        const line = diagnosticLineNumber(starts, item.from)
        if (p.includeSemantics === true && item.severity === 'error') basicErrorLines.add(line)
        if (diagnostics.length >= RUST_DIAGNOSTICS_MAX_ITEMS) continue
        diagnostics.push({
          source: 'disk',
          severity: item.severity,
          line,
          column: item.from - starts[line - 1] + 1,
          message: item.message,
          suggestion: item.message.includes('不符合类型')
            ? '对照代码表修正该键的值'
            : item.message.includes('不在任何')
              ? '把该行移入 [节] 内，或删除此行'
              : '检查该行格式是否符合铁锈战争 .ini 规范',
        })
      }
      let semantics: AiRustDiagnostics['semantics']
      let semanticsNote = ''
      if (p.includeSemantics === true) {
        const parsed = parseConfigIni(content)
        const sectionName = ({ name }: { name: string }) => (data.sectionZhToEn.get(name) ?? name).toLowerCase()
        const keyName = (key: string) => data.keyZhToEn.get(key) ?? key
        const dontLoad = parsed.sections.reduce<string | undefined>((value, section) => {
          if (sectionName(section) !== 'core') return value
          return section.kvs.reduce((latest, entry) => keyName(entry.key).toLowerCase() === 'dont_load' ? entry.value : latest, value)
        }, undefined)
        if (isConfigTrue(dontLoad && (data.valueZhToEn.get(dontLoad) ?? dontLoad))) {
          semantics = 'not-loaded'
          semanticsNote = '\n该文件声明 dont_load，已跳过文件内数值语义检查。'
        } else {
          semantics = 'direct'
          semanticsNote = '\n数值语义仅检查文件内直接声明，不展开模板或变量。'
          for (const rule of RUST_LOCAL_VALUE_RULES) {
            for (const item of checkLocalNumericRule(rule, parsed.sections, sectionName, keyName)) {
              if (item.line < startLine || item.line > endLine || basicErrorLines.has(item.line)) continue
              const value = item.evidence?.trim()
              if (!value || /\$\{|%\{|^IGNORE$/i.test(value)) continue
              allCount++
              if (diagnostics.length < RUST_DIAGNOSTICS_MAX_ITEMS) diagnostics.push({ ...item, source: 'disk', column: 1 })
            }
          }
          diagnostics.sort((a, b) => a.line - b.line || a.column - b.column)
        }
      }
      let items = diagnostics
      let truncated = items.length < allCount
      while (items.length > 0 && diagnosticDetailsSize({ diagnostics: items }) > RUST_DIAGNOSTICS_MAX_DETAILS_BYTES) {
        items = items.slice(0, -1)
        truncated = true
      }
      const details = {
        source: 'disk',
        path: relPath,
        ...(range && { range }),
        ...(semantics && { semantics }),
        size: buffer.length,
        count: allCount,
        returned: items.length,
        truncated,
        unsavedEditorTextChecked: false,
        diagnostics: items,
      } satisfies AiRustDiagnostics & { size: number; returned: number; unsavedEditorTextChecked: false }
      return { content: [{ type: 'text', text: diagnosticResultText(items, truncated, rangeLabel) + semanticsNote }], details }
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
    description: '读取项目内文件（相对路径）。可传 startLine/endLine 按原文件行号读取连续片段，每段最多 200 行；任何读取均受 20,000 字符上限约束。',
    parameters: Type.Object({
      path: pathSchema,
      startLine: Type.Optional(Type.Integer({ minimum: 1, description: '片段起始行（1 起始）' })),
      endLine: Type.Optional(Type.Integer({ minimum: 1, description: '片段结束行（包含，1 起始）' })),
    }),
    async execute(_id, params) {
      const p = params as { path: string; startLine?: number; endLine?: number }
      const file = await resolveInsideReal(rootPath, p.path)
      // 与 fs:readFile 对称的 64MB 上限：AI 是远程模型，可能被项目内恶意内容
      // prompt 注入后反复调用只读工具读大文件 → 全量读入会拖垮主进程
      const st = await fs.stat(file)
      if (st.size > 64 * 1024 * 1024) {
        return {
          content: [{ type: 'text', text: `文件过大（${(st.size / 1024 / 1024).toFixed(1)}MB，超过 64MB 上限），已拒绝读取。` }],
          details: { size: st.size, ok: false },
        }
      }
      const buf = await fs.readFile(file)
      const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
      const fullText = hasBom ? buf.subarray(3).toString('utf8') : buf.toString('utf8')
      const maxChars = 20_000
      const source = { source: 'disk', path: path.relative(rootPath, file).split(path.sep).join('/') } as const
      if (p.startLine === undefined && p.endLine === undefined) {
        const truncated = fullText.length > maxChars
        const splitCrLf = fullText[maxChars - 1] === '\r' && fullText[maxChars] === '\n'
        const text = fullText.slice(0, splitCrLf ? maxChars - 1 : maxChars)
        const notice = truncated ? '\n...（内容过长已截断；可指定 startLine/endLine 分段读取）' : ''
        return {
          content: [{ type: 'text', text: text + notice }],
          details: { size: buf.length, diskRead: { ...source, truncated } satisfies AiDiskRead },
        }
      }

      const startLine = p.startLine ?? 1
      const requestedEnd = p.endLine ?? Infinity
      if (requestedEnd < startLine) throw new Error('endLine 不能小于 startLine')
      const windowEnd = Math.min(requestedEnd, startLine + 199)
      let totalLines = 1
      let startOffset = 0
      let endOffset = fullText.length
      let lastCompleteLine = startLine - 1
      let lastCompleteEnd = 0
      // 不为大文件建逐行数组；同时记下字符预算内最后一个完整行的边界。
      const breaks = new RegExp(FILE_LINE_BREAK, 'g')
      for (let match = breaks.exec(fullText); match; match = breaks.exec(fullText)) {
        if (totalLines >= startLine && totalLines <= windowEnd && match.index <= startOffset + maxChars) {
          lastCompleteLine = totalLines
          lastCompleteEnd = match.index
        }
        if (totalLines === windowEnd) endOffset = match.index
        totalLines++
        if (totalLines === startLine) startOffset = breaks.lastIndex
      }
      if (startLine > totalLines) throw new Error(`起始行超出文件范围（文件共 ${totalLines} 行）`)

      const charTruncated = endOffset - startOffset > maxChars
      const windowTruncated = Math.min(requestedEnd, totalLines) > windowEnd
      const partialLine = charTruncated && lastCompleteLine < startLine
      const endLine = charTruncated ? Math.max(startLine, lastCompleteLine) : Math.min(windowEnd, totalLines)
      const text = fullText.slice(startOffset, charTruncated ? (partialLine ? startOffset + maxChars : lastCompleteEnd) : endOffset)
      const truncated = charTruncated || windowTruncated
      const continuation = partialLine
        ? `；第 ${endLine} 行本身超过字符上限，仅返回了行首${endLine < totalLines ? `，其后可从第 ${endLine + 1} 行继续读` : ''}`
        : `；可从第 ${endLine + 1} 行续读`
      const notice = truncated ? `\n...（内容过长已截断，返回第 ${startLine}-${endLine} 行，共 ${totalLines} 行${continuation}）` : ''
      return {
        content: [{ type: 'text', text: text + notice }],
        details: {
          size: buf.length,
          diskRead: { ...source, truncated, range: { startLine, endLine, totalLines, ...(partialLine ? { partialLine } : {}) } } satisfies AiDiskRead,
        },
      }
    },
  }
}

export function createSearchTool(rootPath: string): ProjectTool {
  return {
    name: 'searchInProject',
    label: '搜索项目文件名',
    description: '在项目及其子目录按文件名或相对路径搜索（大小写不敏感），用于定位单位、模板和素材。最多返回 40 条项目相对路径；搜索文件内容请用 grepInProject。',
    parameters: Type.Object({ query: Type.String({ description: '文件名或部分路径，如 tank.ini、units/heavy/' }) }),
    async execute(_id, params, signal) {
      const query = String((params as { query?: unknown }).query ?? '').trim().replace(/\\/g, '/')
      if (!query) return { content: [{ type: 'text', text: '请输入搜索关键词' }], details: { ok: false } }
      const result = await searchProjectFiles(rootPath, query, false, signal)
      const matches = result.entries.slice(0, 40).map((entry) => entry.relativePath)
      const truncated = result.truncated || matches.length < result.entries.length
      const summary = matches.length
        ? `找到 ${matches.length} 个文件：\n${matches.join('\n')}`
        : `${truncated ? '在已扫描范围内未找到' : '未找到'}包含「${query}」的文件`
      return {
        content: [{ type: 'text', text: summary + (truncated ? '\n搜索结果不完整，请用更具体的文件名或路径缩小范围。' : '') }],
        details: { source: 'disk', query, matches, truncated } satisfies AiProjectFileSearch,
      }
    },
  }
}

const TEMPLATE_TRACE_MAX_LINES = 40
const TEMPLATE_TRACE_MAX_DEPTH = 10
const TEMPLATE_TRACE_MAX_BYTES = 512 * 1024

type TemplateFieldStatus = NonNullable<AiUnitTemplateTrace['field']>['status']
const templateFieldSummary: Record<TemplateFieldStatus, string> = {
  found: '找到按文件级补缺规则选中的原始声明。',
  ignored: '选中的声明为 IGNORE，不回退到更低优先级的字段。',
  missing: '已追踪的文件级配置未提供此字段。',
  incomplete: '追踪不完整，不能确定此字段的来源。',
  notLoaded: '根文件直接声明 dont_load，游戏会跳过此单位。',
}

/** Trace dependencies and optionally the origin of one raw field, not runtime values. */
export function createTemplateTraceTool(rootPath: string): ProjectTool {
  return {
    name: 'traceUnitTemplates',
    label: '追踪单位模板',
    description: '从磁盘追踪 .ini/.template 的 copyFrom、目录模板及 @copyFromSection。可用 field（如 [core] maxHp）找出文件级补缺选中的原始声明及更低优先级的声明，不展开节复制、变量、游戏内置 CORE: 或未保存内容。',
    parameters: Type.Object({
      path: pathSchema,
      field: Type.Optional(Type.String({ description: '可选，精确字段（区分大小写），格式为 [节名] 键名，例如 [core] maxHp' })),
    }),
    async execute(_id, params, signal) {
      const root = path.resolve(rootPath)
      const { path: rawPath, field } = params as { path?: unknown; field?: string }
      const input = String(rawPath ?? '')
      const match = field === undefined ? null : /^\[([^\]\r\n]+)\]\s+([^\r\n]+)$/.exec(field.trim())
      const section = match?.[1].trim()
      const fieldKey = match?.[2].trim()
      if (field !== undefined && (!section || !fieldKey || field.length > 160)) throw new Error('字段格式应为 [节名] 键名，例如 [core] maxHp')
      const fieldLabel = section && fieldKey ? `[${section}] ${fieldKey}` : undefined
      if (!/\.(ini|template)$/i.test(input)) throw new Error('请选择项目内的 .ini 或 .template 文件')
      const start = await resolveInsideReal(root, input)
      const relative = (file: string) => path.relative(root, file).split(path.sep).join('/')
      const entries: AiUnitTemplateTrace['entries'] = []
      const expanded = new Map<string, number>()
      const declarations: Array<{ entry: AiUnitTemplateTrace['entries'][number]; priority: 'first' | 'lower' | 'skipped' }> = []
      let selectedValue: string | undefined
      let skipSetting: string | undefined
      let sectionCopy: { path: string; line: number; value?: string } | undefined
      let incompleteField = false
      let truncated = false
      function hasRoom() {
        if (entries.length < TEMPLATE_TRACE_MAX_LINES) return true
        truncated = true
        return false
      }
      function report(message: string, at?: { path: string; line: number }, targetPath?: string) {
        if (!hasRoom()) return
        if (message.length > 360) {
          truncated = true
          message = `${message.slice(0, 360)}…`
        }
        const detail = { message, ...(targetPath && { targetPath }) }
        const entry = at ? { ...at, ...detail } : detail
        entries.push(entry)
        return entry
      }
      async function load(file: string) {
        signal?.throwIfAborted()
        await assertNoLinkEscape(root, file)
        const stat = await fs.stat(file)
        if (!stat.isFile()) throw new Error('目标不是文件')
        if (stat.size > TEMPLATE_TRACE_MAX_BYTES) throw new Error('目标超过 512 KiB，未读取')
        const multiline = new Map<string, number>()
        const content = await fs.readFile(file, { encoding: 'utf8', signal })
        const ini = parseConfigIni(content, fieldLabel ? (decl) => {
          multiline.set(JSON.stringify([decl.section, decl.key]), decl.line)
        } : undefined)
        return { ini, multiline, key: normalizePath(await fs.realpath(file)) }
      }
      function setting(source: Awaited<ReturnType<typeof load>>, section: string, key: string): { line: number; value?: string } | undefined {
        if (!fieldLabel) return configSetting(source.ini.sections, section, key)
        const multiLine = source.multiline.get(JSON.stringify([section, key]))
        const { keyValues } = source.ini
        for (let i = keyValues.length - 1; i >= 0; i--) {
          const single = keyValues[i]
          if (single.section === section && single.key === key) {
            return multiLine && multiLine > single.line ? { line: multiLine } : single
          }
        }
        return multiLine ? { line: multiLine } : undefined
      }
      function noteField(source: Awaited<ReturnType<typeof load>>, from: string, isRoot: boolean) {
        if (!fieldLabel || !section || !fieldKey) return
        // The skip flag belongs to the destination, including flags inherited from an earlier source.
        const skipped = !isRoot && isConfigTrue(skipSetting)
        const raw = setting(source, section, fieldKey)
        if (raw) {
          const at = { path: from, line: raw.line }
          if (raw.value === undefined && !skipped) {
            incompleteField = true
            report(`${fieldLabel} 为多行值，未展开`, at)
          } else if (raw.value !== undefined) {
            const priority = skipped ? 'skipped' : selectedValue === undefined ? 'first' : 'lower'
            const entry = report(`候选声明：${fieldLabel} = ${raw.value}`, at)
            if (entry) declarations.push({ entry, priority })
            if (priority === 'first') selectedValue = raw.value
          }
        }
        if (skipped) return
        const skip = setting(source, section, '@copyFrom_skipThisSection')
        if (skip && skipSetting === undefined) {
          if (skip.value === undefined || (skip.value !== 'IGNORE' && !/^(?:true|false|0|1)$/i.test(skip.value))) {
            incompleteField = true
            report(`[${section}] @copyFrom_skipThisSection 无法核验`, { path: from, line: skip.line })
          }
          skipSetting = skip.value
        }
        const copy = setting(source, section, '@copyFromSection')
        if (copy && sectionCopy === undefined) sectionCopy = { path: from, ...copy }
      }
      function readError(error: unknown) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code === 'ENOENT' || code === 'ENOTDIR') return '文件不存在'
        if (code) return '无法读取文件'
        return error instanceof Error ? error.message : '无法读取文件'
      }
      async function follow(target: string, reportTarget: (message: string, targetPath?: string) => void, chain: readonly string[]) {
        if (!hasRoom()) return
        if (chain.length > TEMPLATE_TRACE_MAX_DEPTH) {
          truncated = true
          reportTarget(`${relative(target)}（超过追踪深度）`)
          return
        }
        let source: Awaited<ReturnType<typeof load>>
        try {
          source = await load(target)
        } catch (error) {
          signal?.throwIfAborted()
          incompleteField = true
          reportTarget(`${relative(target)}（${readError(error)}）`)
          return
        }
        // The same real file reached through a different alias can resolve relative references differently.
        const status = chain.includes(source.key) ? '循环引用' : (expanded.get(normalizePath(target)) ?? Infinity) <= chain.length ? '已展开' : ''
        if (status === '循环引用') incompleteField = true
        const targetPath = relative(target)
        reportTarget(`${targetPath}${status ? `（${status}）` : ''}`, targetPath)
        if (!status) {
          await trace(target, source, chain)
          if (!source.ini.unclosedMultiline) reportSections(relative(target), source.ini)
        }
      }
      async function trace(file: string, source: Awaited<ReturnType<typeof load>>, parents: readonly string[]) {
        const { ini, key } = source
        const from = relative(file)
        const logicalKey = normalizePath(file)
        const shallowerRepeat = expanded.has(logicalKey)
        expanded.set(logicalKey, parents.length)
        if (ini.unclosedMultiline) {
          incompleteField = true
          report(`${UNCLOSED_MULTILINE_MESSAGE}，未展开此文件`, { path: from, line: ini.unclosedMultiline.line })
          return
        }
        if (!shallowerRepeat) noteField(source, from, parents.length === 0)
        const chain = [...parents, key]
        const copy = setting(source, 'core', 'copyFrom')
        if (copy && copy.value === undefined) {
          incompleteField = true
          report('copyFrom 为多行值，未展开', { path: from, line: copy.line })
        }
        if (!copy?.value || copy.value === 'IGNORE') return
        const reportCopy = (message: string, targetPath?: string) => report(`copyFrom → ${message}`, { path: from, line: copy.line }, targetPath)
        for (const ref of copy.value.split(',').reverse()) {
          signal?.throwIfAborted()
          const raw = ref.trim()
          if (!raw) continue
          if (!hasRoom()) break
          if (raw.includes('..')) {
            incompleteField = true
            reportCopy(`${raw}（不是可追踪的项目内模板路径）`)
            continue
          }
          if (raw.startsWith('CORE:')) {
            incompleteField = true
            reportCopy(`${raw}（游戏内置模板，未核验）`)
            continue
          }
          const isRoot = raw.startsWith('ROOT:')
          const name = (isRoot ? raw.slice(5) : raw).replace(/\\/g, '/')
          if (!name || name.includes(':') || name.includes('${') || isAnyPlatformAbsolute(name)) {
            incompleteField = true
            reportCopy(`${raw}（不是可追踪的项目内模板路径）`)
            continue
          }
          await follow(path.resolve(isRoot ? root : path.dirname(file), name), reportCopy, chain)
        }
      }
      function reportSections(from: string, ini: ReturnType<typeof parseConfigIni>) {
        for (const entry of ini.keyValues) {
          if (entry.key.toLowerCase() !== '@copyfromsection' || !entry.section || !entry.value || entry.value === 'IGNORE') continue
          if (!hasRoom()) break
          report(`[${entry.section}] @copyFromSection → ${entry.value}（节级声明，未展开）`, { path: from, line: entry.line })
        }
      }
      const first = await load(start).catch((error: unknown) => {
        signal?.throwIfAborted()
        throw new Error(`无法检查 ${relative(start)}：${readError(error)}`, { cause: error })
      })
      // 原版先合入显式 copyFrom，再由最近的一份目录模板补缺。
      const isUnit = /\.ini$/i.test(start)
      const dontLoad = isUnit ? setting(first, 'core', 'dont_load') : undefined
      const notLoaded = !first.ini.unclosedMultiline && isConfigTrue(dontLoad?.value)
      if (fieldLabel && dontLoad && dontLoad.value !== 'IGNORE' && !/^(?:true|false|0|1)$/i.test(dontLoad.value ?? '')) {
        incompleteField = true
        report('dont_load 无法核验', { path: relative(start), line: dontLoad.line })
      }
      await trace(start, first, [])
      if (!first.ini.unclosedMultiline && isUnit && !notLoaded) {
        for (let dir = path.dirname(start); isPathInside(root, dir); dir = path.dirname(dir)) {
          signal?.throwIfAborted()
          const candidate = path.join(dir, 'all-units.template')
          const present = await fs.lstat(candidate).then(() => true, (error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return false
            incompleteField = true
            report(`${relative(candidate)}（无法确认目录模板）`)
            return false
          })
          if (present) {
            await follow(candidate, (message, targetPath) => report(`最近的目录模板 → ${message}`, undefined, targetPath), [first.key])
            break
          }
          if (!relative(dir)) break
        }
      }
      const entryPath = relative(start)
      if (!first.ini.unclosedMultiline) reportSections(entryPath, first.ini)
      const unresolvedSectionCopy = selectedValue === undefined && sectionCopy
        && (sectionCopy.value === undefined || (sectionCopy.value.trim() && sectionCopy.value !== 'IGNORE'))
      if (unresolvedSectionCopy && sectionCopy) {
        report(`[${section}] 仍可能由 @copyFromSection 补入，未展开节复制`, { path: sectionCopy.path, line: sectionCopy.line })
      }
      const fieldStatus: TemplateFieldStatus = notLoaded ? 'notLoaded'
        : incompleteField || truncated || unresolvedSectionCopy ? 'incomplete'
        : selectedValue === undefined ? 'missing'
        : selectedValue === 'IGNORE' ? 'ignored' : 'found'
      if (fieldStatus !== 'incomplete' && fieldStatus !== 'notLoaded') {
        for (const { entry, priority } of declarations) {
          const title = priority === 'first' ? '选中的原始声明' : priority === 'lower' ? '优先级更低' : '节继承被跳过'
          entry.message = `${title}${entry.message.slice('候选声明'.length)}`
          if (priority === 'first') {
            // 已确认来源放在首条，以便折叠卡片和短续聊摘要都优先保留它。
            entries.splice(entries.indexOf(entry), 1)
            entries.unshift(entry)
          }
        }
      }
      const lines = entries.map((entry) => entry.path ? `${entry.path}:${entry.line} ${entry.message}` : entry.message)
      const header = `模板追踪（磁盘版本）：${entryPath}${fieldLabel ? `\n${fieldLabel}：${templateFieldSummary[fieldStatus]}` : ''}`
      const notes = truncated ? '\n结果已截断，可选择一个模板文件继续追踪。' : ''
      const fieldNote = fieldLabel ? '\n仅追踪原始声明，不展开变量或节复制，也不验证游戏运行时的最终值。' : ''
      return {
        content: [{ type: 'text', text: `${header}\n${lines.join('\n') || (fieldLabel ? '没有可定位的字段或模板声明。' : '未发现模板依赖声明。')}${notes}${fieldNote}` }],
        details: {
          source: 'disk', path: entryPath, truncated, entries,
          ...(fieldLabel ? { field: { label: fieldLabel, status: fieldStatus } } : {}),
        } satisfies AiUnitTemplateTrace,
      }
    },
  }
}

// 常见、已核对由引擎读取的图片／音效字段。不要按扩展名扫描任意配置值，描述文本也可能出现文件名。
const UNIT_IMAGE_KEYS = new Set([
  'image', 'image_back', 'image_wreak', 'image_turret', 'image_shadow', 'image_shield',
  'image_foot', 'image_end', 'image_foot_shadow', 'image_end_shadow',
  'beamimage', 'beamimagestart', 'beamimageend', 'iconimage',
])
const UNIT_SOUND_KEYS = new Set([
  'shoot_sound', 'alsoplaysound', 'soundonattackorder', 'soundonmoveorder', 'soundonnewselection', 'soundondeath',
])
// Steam 原版 decal_ 的 imageStack 逐项加载，次数和 teamColor(s) 不属于文件名；普通 image 不是列表。
const DECAL_STACK_ITEM = /^([^\n()*]+)(?:\*[+-]?\d+)?(?:\(\s*teamColors?\s*=\s*(?:true|false)\s*\))?$/i

export function createUnitAssetCheckTool(rootPath: string): ProjectTool {
  return {
    name: 'checkUnitAssets',
    label: '核对单位图片与音效',
    description: '检查指定磁盘 .ini/.template 中直接声明的常见图片与音效引用（含 decal_ 节中的 imageStack），返回配置行号、解析后的项目相对路径与文件存在状态。可按节名缩小范围。普通路径基于配置所在目录，ROOT: 基于模组根。游戏内置资源、动态值与继承后的最终值不核验；也不验证文件能否解码。',
    parameters: Type.Object({
      path: pathSchema,
      section: Type.Optional(Type.String({ description: '可选，精确节名，如 graphics 或 turret_1，不带方括号' })),
    }),
    async execute(_id, params, signal) {
      const { path: input = '', section } = params as { path?: string; section?: string }
      if (!/\.(ini|template)$/i.test(input)) throw new Error('请选择项目内的 .ini 或 .template 文件')
      const root = path.resolve(rootPath)
      const file = await resolveInsideReal(root, input)
      const stat = await fs.stat(file)
      if (!stat.isFile() || stat.size > RUST_DIAGNOSTICS_MAX_FILE_BYTES) throw new Error('请选择小于或等于 5 MB 的配置文件')
      const ini = parseConfigIni(await fs.readFile(file, { encoding: 'utf8', signal }))
      const relative = (target: string) => path.relative(root, target).replace(/\\/g, '/')
      const source = relative(file)
      const wantedSection = section?.trim().toLowerCase()
      const lines: string[] = []
      const counts = { found: 0, missing: 0, unchecked: 0 }
      const issues: AiUnitAssetCheck['issues'] = []
      const previews: NonNullable<AiUnitAssetCheck['previews']> = []
      let truncated = false
      const parseError = ini.unclosedMultiline
        ? { line: ini.unclosedMultiline.line, message: `${UNCLOSED_MULTILINE_MESSAGE}，未检查此文件。` }
        : undefined

      entries: for (const entry of parseError ? [] : ini.keyValues) {
        if (!entry.section || (wantedSection && entry.section.toLowerCase() !== wantedSection)) continue
        const key = entry.key.toLowerCase()
        const sound = UNIT_SOUND_KEYS.has(key)
        const decalStack = key === 'imagestack' && entry.section.startsWith('decal_')
        const extraImage = (key === 'image_leg' || key === 'image_middle') && /^(?:leg|arm)_(?:[1-9]|1\d|20)$/.test(entry.section)
          || key === 'chargeeffectimage' && entry.section.startsWith('turret_')
          || key === 'shadowimage' && entry.section.startsWith('projectile_')
        if (!sound && !decalStack && !extraImage && !UNIT_IMAGE_KEYS.has(key)) continue
        const value = entry.value.trim()
        if (!value || /^(?:NONE|IGNORE)$/i.test(value) || (key === 'image_shadow' && /^(?:AUTO|AUTO_ANIMATED)$/i.test(value))) continue
        const report = (status: keyof typeof counts, description: string, previewPath?: string) => {
          counts[status]++
          const message = `[${entry.section}] ${entry.key} → ${description}`
          const modelLine = `${source}:${entry.line} ${message}`
          lines.push(modelLine.length <= 400 ? modelLine : `${modelLine.slice(0, 399)}…`)
          const row = { line: entry.line, message: message.length <= 400 ? message : `${message.slice(0, 399)}…` }
          if (status !== 'found') issues.push({ ...row, status })
          else if (previewPath) previews.push({ ...row, targetPath: previewPath })
        }
        for (const item of sound || decalStack ? value.split(',') : [value]) {
          signal?.throwIfAborted()
          const raw = item.trim()
          if (!raw || (!decalStack && /^NONE$/i.test(raw))) continue
          if (lines.length >= 60) {
            truncated = true
            break entries
          }
          if (raw.includes('${') || raw.includes('%{')) {
            report('unchecked', `${raw}（动态值，未核验）`)
            continue
          }
          const assetPath = decalStack ? DECAL_STACK_ITEM.exec(raw)?.[1] : raw
          if (!assetPath || (decalStack && /^NONE$/i.test(assetPath))) {
            report('unchecked', `${raw}（不是可核验的贴花项，未核验）`)
            continue
          }
          let ref = sound ? assetPath : assetPath.replace(/^SHADOW:/, '')
          const namespace = /^(ROOT|CORE|SHARED):/.exec(ref)?.[1]
          if (namespace) ref = ref.slice(namespace.length + 1)
          if (namespace === 'CORE' || namespace === 'SHARED') {
            report('unchecked', `${raw}（游戏内置或共享资源，未核验）`)
            continue
          }
          if (!sound) ref = ref.replace(/^SHADOW:/, '')
          if (sound) ref = ref.replace(/:\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i, '').trim()
          ref = ref.replace(/\\/g, '/')
          if (!ref || ref.includes(':') || isAnyPlatformAbsolute(ref)) {
            report('unchecked', `${raw}（不是可核验的项目相对路径）`)
            continue
          }
          if (sound && !ref.includes('.')) {
            report('unchecked', `${raw}（可能是游戏内置音效名，未核验）`)
            continue
          }
          if (sound && !/\.(?:ogg|wav)$/i.test(ref)) {
            report('unchecked', `${raw}（引擎仅支持 OGG 或 WAV 音效文件）`)
            continue
          }
          const target = path.resolve(namespace === 'ROOT' ? root : path.dirname(file), ref)
          if (!isPathInside(root, target)) {
            report('unchecked', `${raw}（指向项目目录外，未核验）`)
            continue
          }
          const resolved = relative(target)
          try {
            await assertNoLinkEscape(root, target)
            const exists = (await fs.stat(target)).isFile()
            const previewable = exists && (sound ? isPreviewableAudio(resolved) : isPreviewableImage(resolved))
            report(exists ? 'found' : 'missing', `${resolved}（${exists ? '文件存在' : '不是文件'}）`, previewable ? resolved : undefined)
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code
            if (code === 'ENOENT' || code === 'ENOTDIR') report('missing', `${resolved}（文件缺失）`)
            else report('unchecked', `${resolved}（路径无法访问，未核验）`)
          }
        }
      }
      const message = parseError
        ? `${source}:${parseError.line} ${parseError.message}`
        : lines.join('\n') || '没有找到此范围内可检查的图片或音效声明。'
      const hint = truncated ? '\n结果已截断，可按节名缩小范围后继续检查。' : ''
      return {
        content: [{ type: 'text', text: `图片与音效检查（磁盘版本，仅直接声明）：${source}\n${message}${hint}` }],
        details: { source: 'disk', path: source, counts, truncated, issues, ...(previews.length ? { previews } : {}), ...(parseError ? { parseError } : {}) } satisfies AiUnitAssetCheck,
      }
    },
  }
}

export function createOutlineTool(rootPath: string): ProjectTool {
  return {
    name: 'sectionOutline',
    label: '查看节大纲',
    description: '查看磁盘文件的节（Section）大纲和原始行号，如 [core] [attack] [turret_1]。忽略三引号文本中的伪节，每次最多 80 个节。',
    parameters: Type.Object({
      path: pathSchema,
      startLine: Type.Optional(Type.Integer({ minimum: 1, description: '从此原始行号开始返回节；可按前一页提示继续' })),
    }),
    async execute(_id, params, signal) {
      const p = params as { path: string; startLine?: number }
      const startLine = p.startLine ?? 1
      if (!Number.isSafeInteger(startLine) || startLine < 1) throw new Error('起始行必须为正整数')
      const file = await resolveInsideReal(rootPath, p.path)
      const st = await fs.stat(file)
      if (st.size > 64 * 1024 * 1024) {
        return {
          content: [{ type: 'text', text: `文件过大（${(st.size / 1024 / 1024).toFixed(1)}MB，超过 64MB 上限），已拒绝读取` }],
          details: { size: st.size, ok: false },
        }
      }
      const content = await fs.readFile(file, { encoding: 'utf8', signal })
      const breaks = new RegExp(FILE_LINE_BREAK, 'g')
      const sections: AiSectionOutline['sections'] = []
      let multilineStart: number | undefined
      let nextStartLine: number | undefined
      let offset = 0
      // 大纲只需要节名，不构造大文件的逐行数组或键值对象。
      for (let lineNumber = 1; offset <= content.length; lineNumber++) {
        const newline = breaks.exec(content)
        const line = content.slice(offset, newline?.index ?? content.length)
        offset = newline ? breaks.lastIndex : content.length + 1
        if (multilineStart === undefined && findConfigCommentStart(line) >= 0) continue
        const triple = line.indexOf('"""')
        if (multilineStart !== undefined || triple >= 0) {
          let odd = false
          for (let pos = triple; pos >= 0; pos = line.indexOf('"""', pos + 3)) odd = !odd
          if (odd) multilineStart = multilineStart === undefined ? lineNumber : undefined
          continue
        }
        if (lineNumber < startLine) continue
        const name = /^\s*\[([^\]]*)\]\s*$/.exec(line)?.[1].trim()
        if (name === undefined) continue
        if (sections.length === 80) {
          nextStartLine = lineNumber
          break
        }
        sections.push({ name: name.length > 160 ? `${name.slice(0, 159)}…` : name, line: lineNumber })
      }
      const parseError = multilineStart === undefined ? undefined : { line: multilineStart, message: UNCLOSED_MULTILINE_MESSAGE }
      const outline = sections.length ? sections.map(({ name, line }) => `[${name}] 第 ${line} 行`).join('\n') : '（无节）'
      const note = parseError ? `\n第 ${parseError.line} 行：${parseError.message}` : ''
      const more = nextStartLine ? `\n还有节未显示，可从 startLine: ${nextStartLine} 继续。` : ''
      return {
        content: [{ type: 'text', text: outline + note + more }],
        details: {
          source: 'disk', path: path.relative(rootPath, file).split(path.sep).join('/'), startLine, sections,
          ...(nextStartLine && { nextStartLine }), ...(parseError && { parseError }),
        } satisfies AiSectionOutline,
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
          details: { ok: false },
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
          details: { ok: false },
        }
      }
      if (st.size > MAX_TARGET_BYTES) {
        return {
          content: [{ type: 'text', text: `文件过大（${(st.size / 1024 / 1024).toFixed(1)}MB，超过 64MB 上限），无法应用 diff` }],
          details: { ok: false, size: st.size },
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
/** 单文件大小上限；更大的文本不搜索，结果会标明扫描不完整。 */
const GREP_MAX_FILE_BYTES = 1024 * 1024
/** 单文件搜索行数上限（防单行海量文件拖慢） */
const GREP_MAX_LINES_PER_FILE = 5000
/** 单次 grep 累计读取字节预算（20MB）：防止 AI 反复调用拖垮主进程 */
const GREP_READ_BUDGET = 20 * 1024 * 1024
/** 命中行展示长度上限 */
const GREP_LINE_SHOW = 120

function grepExcerpt(line: string, column: number): string {
  const from = Math.max(0, Math.min(column - Math.floor(GREP_LINE_SHOW / 3), line.length - GREP_LINE_SHOW))
  return `${from > 0 ? '…' : ''}${line.slice(from, from + GREP_LINE_SHOW)}${from + GREP_LINE_SHOW < line.length ? '…' : ''}`
}

/** 只判断单位入口文件中的原始字段，不解析模板或推测游戏最终注册的名字。 */
function matchDirectUnitName(content: string, query: string): { hit?: Omit<AiProjectTextSearch['hits'][number], 'path'>; incomplete: boolean } {
  let multilineName = 0
  let multilineDontLoad = 0
  const ini = parseConfigIni(content, ({ section, key, line }) => {
    if (section !== 'core') return
    if (key === 'name') multilineName = line
    if (key === 'dont_load') multilineDontLoad = line
  })
  if (ini.unclosedMultiline) return { incomplete: true }
  let name: (typeof ini.keyValues)[number] | undefined
  let dontLoad: (typeof ini.keyValues)[number] | undefined
  for (const entry of ini.keyValues) {
    // 全角冒号是编辑器输入兼容，不是磁盘上的引擎语法。
    if (entry.section !== 'core' || content[entry.valueFrom - 1] === '：') continue
    if (entry.key === 'name') name = entry
    if (entry.key === 'dont_load') dontLoad = entry
  }
  if (multilineDontLoad > (dontLoad?.line ?? 0)) return { incomplete: true }
  if (isConfigTrue(dontLoad?.value)) return { incomplete: false }
  if (dontLoad && dontLoad.value !== 'IGNORE' && !/^(?:false|0)$/i.test(dontLoad.value)) return { incomplete: true }
  if (multilineName > (name?.line ?? 0)) return { incomplete: true }
  if (!name || name.value === 'IGNORE' || name.value !== query) return { incomplete: false }
  const text = ini.lines[name.line - 1].replace(/^\ufeff/, '')
  return { hit: { line: name.line, text: grepExcerpt(text, text.lastIndexOf(query)) }, incomplete: false }
}

type UnitReferenceValue = 'single' | 'list' | 'spawnList'

/** 只识别引擎在对应原始节读取的字段，不把同名描述或其他节的键认成引用。 */
function unitReferenceValue(section: string | undefined, key: string): UnitReferenceValue | undefined {
  if (section === 'core') {
    if (key === 'unitsSpawnedOnDeath') return 'spawnList'
    if (key === 'builtFrom_name' || /^(?:builtFrom_(?:[1-9]|[12][0-9])|canBuild_(?:[0-9]|[1-4][0-9]|50))_name$/.test(key)) return 'list'
    const action = /^action_(?:[0-9]|[1-4][0-9]|50)_(.+)$/.exec(key)
    if (!action) return undefined
    key = action[1]
  } else if (section?.startsWith('canBuild_')) {
    return key === 'name' ? 'list' : undefined
  } else if (section?.startsWith('projectile_')) {
    return key === 'spawnUnit' ? 'spawnList' : undefined
  } else if (!section?.startsWith('action_') && !section?.startsWith('hiddenAction_')) {
    return undefined
  }
  if (key === 'convertTo' || key === 'whenBuilding_temporarilyConvertTo') return 'single'
  if (key === 'spawnUnits' || key === 'produceUnits') return 'spawnList'
  return undefined
}

function unitReferenceOffset(value: string, query: string, kind: UnitReferenceValue): number {
  if (kind === 'single') return value === query ? 0 : -1
  let depth = 0
  let from = 0
  for (let i = 0; i <= value.length; i++) {
    const char = value[i]
    if (kind === 'spawnList') {
      if (char === '(') depth++
      else if (char === ')') depth--
      if (depth < 0) return -1
    }
    if (depth !== 0 || (char !== ',' && i !== value.length)) continue
    const raw = value.slice(from, i)
    const leading = raw.length - raw.trimStart().length
    const token = raw.trim()
    const matches = kind === 'list'
      ? token === query
      : token.startsWith(query) && /^(?:\s*\*\s*[+-]?\d+)?\s*(?:\(.*\))?$/.test(token.slice(query.length))
    if (matches) return from + leading
    from = i + 1
  }
  return -1
}

function matchDirectUnitReferences(content: string, query: string, limit: number) {
  let incomplete = false
  const ini = parseConfigIni(content, ({ section, key }) => { incomplete ||= !!unitReferenceValue(section, key) })
  incomplete ||= !!ini.unclosedMultiline
  const hits: Array<Omit<AiProjectTextSearch['hits'][number], 'path'>> = []
  for (const entry of ini.keyValues) {
    const kind = unitReferenceValue(entry.section, entry.key)
    if (!kind || content[entry.valueFrom - 1] === '：') continue
    const match = unitReferenceOffset(entry.value, query, kind)
    if (match < 0) continue
    const raw = ini.lines[entry.line - 1]
    const offset = entry.valueFrom - entry.from
    const leading = raw.slice(offset).search(/\S/)
    const bom = Number(raw.startsWith('\ufeff'))
    hits.push({ line: entry.line, text: grepExcerpt(raw.slice(bom), offset + leading + match - bom), section: entry.section?.slice(0, 120) })
    if (hits.length >= limit) break
  }
  return { hits, incomplete }
}

/** 项目内容搜索：查找普通文本、单位名或字面引用，返回真实文件和行号。只读，无需审批。 */
export function createGrepTool(rootPath: string): ProjectTool {
  return {
    name: 'grepInProject',
    label: '搜索项目内容',
    description:
      '在项目文件中递归搜索文本关键词（大小写不敏感），返回 文件:行号:该行内容。' +
      'unitName 按大小写精确查 .ini 的 [core] name 直接声明，不含禁用单位、别名或继承。' +
      'unitReference 在 .ini/.template 的建造、生成和转换字段中精确反查单位字面引用，不判断模板是否生效，不展开变量或别名。' +
      'path 可限定子目录或单个文件，maxResults 控制结果上限。仅搜索磁盘版本，不包含未保存的编辑内容。',
    parameters: Type.Object({
      query: Type.String({ description: '搜索关键词；unitName 和 unitReference 模式给完整内部名，如 heavyTank' }),
      mode: Type.Optional(Type.String({ description: '默认 text 搜索正文；unitName 查直接声明；unitReference 查已支持字段的原始字面引用' })),
      path: Type.Optional(pathSchema),
      maxResults: Type.Optional(Type.Number({ description: '结果上限（默认 20，最大 50）' })),
    }),
    async execute(_id, params, signal) {
      signal?.throwIfAborted()
      const p = params as { query: string; mode?: string; path?: string; maxResults?: number }
      const keyword = String(p.query ?? '').trim()
      if (!keyword) throw new Error('请输入搜索关键词')
      if (p.mode !== undefined && p.mode !== 'text' && p.mode !== 'unitName' && p.mode !== 'unitReference') {
        throw new Error('搜索模式仅支持 text、unitName 或 unitReference')
      }
      const mode = p.mode === 'unitName' || p.mode === 'unitReference' ? p.mode : undefined
      const byUnitName = mode === 'unitName'
      const byUnitReference = mode === 'unitReference'
      if (byUnitReference && (/[\s,，*(){}$#]/.test(keyword) || /^(?:NONE|IGNORE)$/i.test(keyword))) {
        throw new Error('单位引用查找需要完整的字面内部名，不支持变量、表达式或单位列表')
      }
      const root = rootPath
      const start = p.path ? await resolveInsideReal(root, p.path) : root
      const startStat = await fs.stat(start)
      const singleFile = startStat.isFile()
      if (!singleFile && !startStat.isDirectory()) throw new Error('请选择项目内的文件或目录')
      const relative = (file: string) => path.relative(root, file).split(path.sep).join('/')
      const eligibleFile = (file: string) => byUnitName ? /\.ini$/i.test(file) : !byUnitReference || /\.(?:ini|template)$/i.test(file)
      if (mode && (isExcluded(relative(start)) || (singleFile && !eligibleFile(start)))) {
        throw new Error(byUnitName ? '单位内部名查找仅支持项目配置目录或单位 .ini 文件' : '单位引用查找仅支持项目配置目录或 .ini/.template 文件')
      }
      const limit = Math.min(Math.max(1, Math.floor(Number(p.maxResults) || 20)), 50)
      const lower = keyword.toLowerCase()

      // 迭代式收集文件（显式栈防深层目录递归栈溢出；逐级链接逃逸校验）。
      // visited 按真实路径去重：多个链接指向同一真实目录只进一次，
      // 也防「互为链接的目录环」无限展开（某些环境下 junction 可能被报为目录）
      const files = singleFile ? [start] : []
      const visited = new Set<string>()
      const stack = singleFile ? [] : [start]
      let incomplete = false
      let scannedEntries = 0
      scan: while (stack.length > 0 && files.length < GREP_MAX_FILES) {
        signal?.throwIfAborted()
        const dir = stack.pop() as string
        const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => null)
        if (!entries) {
          incomplete = true
          continue
        }
        for (const e of entries) {
          signal?.throwIfAborted()
          if (++scannedEntries > 50_000 || files.length >= GREP_MAX_FILES) {
            incomplete = true
            break scan
          }
          if (mode && isExcluded(e.name)) continue
          if ((e.isDirectory() || e.isSymbolicLink()) && GREP_SKIP_DIRS.has(e.name)) continue
          const child = path.join(dir, e.name)
          if (e.isDirectory()) {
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
            if (eligibleFile(child)) files.push(child)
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
              } else if (st.isFile() && (eligibleFile(child))) {
                files.push(child)
              }
            } catch {
              continue
            }
          }
        }
      }

      incomplete ||= stack.length > 0
      const hits: AiProjectTextSearch['hits'] = []
      let moreMatches = false
      let readBytes = 0
      if (mode) files.sort()
      for (const f of files) {
        signal?.throwIfAborted()
        if (moreMatches) break
        // TOCTOU 防护：目录校验与读取之间文件可能被替换为指向项目外的链接
        try {
          await assertNoLinkEscape(root, f)
        } catch {
          continue
        }
        const st = await fs.stat(f).catch(() => null)
        if (!st?.isFile()) {
          incomplete = true
          continue
        }
        if (st.size === 0) continue
        if (singleFile && st.size > GREP_MAX_FILE_BYTES) throw new Error('指定文件超过 1 MiB，无法搜索')
        // 仅读前 8 KiB 识别二进制，避免把大型贴图/音效常态误报为文本遗漏。
        const head = Buffer.alloc(Math.min(8192, st.size))
        let isBinary: boolean
        try {
          const fh = await fs.open(f, 'r')
          try {
            const { bytesRead } = await fh.read(head, 0, head.length, 0)
            isBinary = head.subarray(0, bytesRead).includes(0)
          } finally {
            await fh.close()
          }
        } catch {
          incomplete = true
          continue
        }
        if (isBinary) {
          if (singleFile) throw new Error('指定文件是二进制文件，无法搜索文本')
          continue
        }
        if (st.size > GREP_MAX_FILE_BYTES) {
          incomplete = true
          continue
        }
        if (readBytes + st.size > GREP_READ_BUDGET) {
          incomplete = true
          break
        }
        const content = await fs.readFile(f, { encoding: 'utf8', signal }).catch(() => null)
        signal?.throwIfAborted()
        if (content === null) {
          incomplete = true
          continue
        }
        readBytes += st.size
        const rel = relative(f)
        if (byUnitReference) {
          const { hits: matches, incomplete: unchecked } = matchDirectUnitReferences(content, keyword, limit - hits.length + 1)
          incomplete ||= unchecked
          const remaining = limit - hits.length
          moreMatches = matches.length > remaining
          hits.push(...matches.slice(0, remaining).map((hit) => ({ path: rel, ...hit })))
          continue
        }
        if (byUnitName) {
          const { hit, incomplete: unchecked } = matchDirectUnitName(content, keyword)
          incomplete ||= unchecked
          if (hit) {
            if (hits.length === limit) moreMatches = true
            else hits.push({ path: rel, ...hit })
          }
          continue
        }
        const lines = content.split(FILE_LINE_BREAK)
        if (lines.at(-1) === '') lines.pop()
        const scanLines = Math.min(lines.length, GREP_MAX_LINES_PER_FILE)
        incomplete ||= lines.length > scanLines
        for (let i = 0; i < scanLines; i++) {
          const line = lines[i]
          const column = line.toLowerCase().indexOf(lower)
          if (column < 0) continue
          // 多找一条，区分“刚好有 N 条”与“还有命中未显示”。
          if (hits.length === limit) {
            moreMatches = true
            break
          }
          hits.push({ path: rel, line: i + 1, text: grepExcerpt(line, column) })
        }
      }
      signal?.throwIfAborted()
      const query = keyword.slice(0, 120)
      const label = byUnitName ? '直接声明' : byUnitReference ? '字面引用' : '匹配'
      const target = byUnitName ? `单位内部名「${query}」的直接声明` : byUnitReference ? `已支持字段对「${query}」的字面引用` : `包含「${query}」的内容`
      const summary = hits.length
        ? `找到 ${hits.length} 处${label}：\n${hits.map(({ path, line, text, section }) => `${path}:${line}: ${section ? `[${section}] ` : ''}${text}`).join('\n')}`
        : `${incomplete ? '已扫描部分未找到' : '未找到'}${target}`
      const caveat = byUnitName ? '\n只核对磁盘 .ini 中的直接声明，不检查模板继承、别名或游戏运行时注册结果。'
        : byUnitReference ? '\n只查磁盘 .ini/.template 中支持的建造、转换和生成字段，不解析继承、变量、别名或运行时效果。' : ''
      return {
        content: [{
          type: 'text',
          text: `${summary}${moreMatches ? '\n还有匹配未显示，可提高结果上限或缩小范围。' : ''}${incomplete ? '\n扫描不完整：部分文件或声明未检查。' : ''}${caveat}`,
        }],
        details: { source: 'disk', query, ...(mode && { mode }), scope: relative(start) || undefined, hits, moreMatches, incomplete } satisfies AiProjectTextSearch,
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
  demo?: string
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

/** 精确键名、译名和旧名优先；有明确节、无名称命中时才用说明作线索。 */
async function findCodeMatches(entries: CodeTableEntry[], query: string, limit: number, section?: string) {
  const q = query.toLowerCase()
  const aliasRanks = new Map<string, number>()
  for (const { alias, code } of await loadAliasTable()) {
    const key = code.toLowerCase()
    const name = alias.toLowerCase()
    if (name.includes(q)) aliasRanks.set(key, Math.max(aliasRanks.get(key) ?? 0, name === q ? 2 : 1))
  }
  const exact: CodeTableEntry[] = []
  const partial: CodeTableEntry[] = []
  const descriptions: CodeTableEntry[] = []
  for (const entry of entries) {
    if (section && !(entry.section ?? '').split(',').some((token) => {
      const type = token.trim().toLowerCase()
      return type === section || type === 'all'
    })) continue
    const key = entry.code.toLowerCase()
    const translated = entry.translate.toLowerCase()
    const aliasRank = aliasRanks.get(key) ?? 0
    if (key === q || translated === q || aliasRank === 2) exact.push(entry)
    else if (key.includes(q) || translated.includes(q) || aliasRank === 1) partial.push(entry)
    else if (section && entry.description?.toLowerCase().includes(q)) descriptions.push(entry)
  }
  const byDescription = !exact.length && !partial.length && descriptions.length > 0
  return { entries: (byDescription ? descriptions : [...exact, ...partial]).slice(0, limit), byDescription }
}

function formatCodeEntry(entry: CodeTableEntry, prefix = '', byDescription = false): string {
  const demo = entry.demo?.trim()
  const example = demo && (demo.length > 600 ? `${demo.slice(0, 599)}…` : demo)
  return `${prefix}${entry.code}（${entry.translate}）\n  类型: ${entry.type} | 节: ${entry.section}${byDescription ? ' | 仅说明命中' : ''}\n  ${entry.description ?? ''}`
    + (example ? `\n  代码表示例（不是项目源码）：\n    ${example.replace(/\r\n?|\n/g, '\n    ')}` : '')
}

export function createCodeTableTool(): ProjectTool {
  return {
    name: 'codeTable',
    label: '查询代码表',
    description: '查询铁锈战争代码表：输入英文键或中文译名，返回字段说明、类型、所属节和已有示例。已知节时用 queryReference 的 section 参数缩小范围。',
    parameters: Type.Object({ query: Type.String({ description: '键名或中文译名，如 name、价格、maxHp' }) }),
    async execute(_id, params) {
      const p = params as { query: string }
      const query = String(p.query).trim()
      if (!query) return { content: [{ type: 'text', text: '请输入查询关键词' }], details: { count: 0 } }
      try {
        const top = (await findCodeMatches(await loadCodeTable(), query, 10)).entries
        return {
          content: [{
            type: 'text',
            text: top.length ? top.map((e) => formatCodeEntry(e)).join('\n\n') : `代码表中未找到「${query}」`,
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
  needName?: boolean
}

function referenceSectionName(input: string, sections: readonly SectionEntry[]): string {
  const name = input.trim().replace(/^\[([^\]]+)\]$/, '$1').trim().toLowerCase()
  let code = name
  let matchedLength = 0
  for (const section of sections) {
    for (const spelling of [section.code.toLowerCase(), section.translate.toLowerCase()]) {
      if (!spelling || spelling.length <= matchedLength) continue
      if (name === spelling || (section.needName && name.startsWith(`${spelling}_`))) {
        code = section.code.toLowerCase()
        matchedLength = spelling.length
      }
    }
  }
  return code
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
      '查询铁锈战争参考知识库：代码表字段（说明、类型、所属节和已有示例）、逻辑语法词、官方单位名录（不是源码）、节名。' +
      'domain 可选 code / logic / unit / section；通常缺省 all，有 section 则缺省 code。' +
      '已知字段所属节时传 section（支持中文和如 [turret_main] 的命名节）；仅说明命中只作线索。',
    parameters: Type.Object({
      query: Type.String({ description: '关键词（英文或中文），如 maxHp、飞行、坦克、core' }),
      domain: Type.Optional(Type.String({ description: '限定来源：code / logic / unit / section / all' })),
      section: Type.Optional(Type.String({ description: '仅限制代码表字段所属节，如 attack、[炮塔_主炮]、turret_main' })),
    }),
    async execute(_id, params) {
      const p = params as { query: string; domain?: string; section?: string }
      const query = String(p.query).trim()
      if (!query) return { content: [{ type: 'text', text: '请输入查询关键词' }], details: {} }
      const q = query.toLowerCase()
      const data = await loadReferenceData()
      const domain = p.domain ?? (p.section?.trim() ? 'code' : 'all')
      const section = p.section && (domain === 'all' || domain === 'code') ? referenceSectionName(p.section, data.sections) : undefined
      // all 模式每源独立上限（防代码表独占 12 条挤掉其它源）；单域模式 12 条
      const perSourceCap = domain === 'all' ? 4 : 12
      const totalCap = domain === 'all' ? 16 : 12
      const lines: string[] = []
      const push = (text: string): void => { if (lines.length < totalCap) lines.push(text) }

      if ((domain === 'all' || domain === 'code') && data.code.length) {
        const matches = await findCodeMatches(data.code, query, perSourceCap, section)
        for (const entry of matches.entries) push(formatCodeEntry(entry, '[代码表] ', matches.byDescription))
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
        content: [{ type: 'text', text: lines.length ? lines.join('\n\n') : `参考知识中未找到「${query}」${section ? `在 [${section}] 节的字段` : ''}` }],
        details: { count: lines.length, domain, ...(section ? { section } : {}) },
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
    createTemplateTraceTool(rootPath),
    createUnitAssetCheckTool(rootPath),
    createRustDiagnosticsTool(rootPath),
    createWriteFileTool(rootPath, snapshots),
    createApplyDiffTool(rootPath, snapshots),
    createGenerateCheckCasesTool(),
  ]
}

export const createRustProjectTools = createRustAgentTools
