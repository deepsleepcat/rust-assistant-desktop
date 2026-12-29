/**
 * AI 修改后自动质检（任务 3 + M10 语义升级）：
 * writeFile 成功后，读取刚写入的文件跑一遍现有 rustLint + M10 语义检查器，
 * 把诊断转成「文件 + 行号 + 原因 + 修复建议 + 证据」的可操作清单，
 * 展示在对话工具卡片里。
 *
 * 设计：lint 数据层（代码表/值类型/词典）只在渲染层加载过，质检也放在渲染层
 * （一批写入结束后触发）；lint 与撤销/历史完全独立——质检发现问题不影响撤销。
 * 性能：行号用单趟预计算的起始偏移表 O(1) 查（诊断可能数千条，逐条重扫是 O(n²)）；
 * 清单上限 200 条，其余折叠为一条汇总（UI 一次性渲染数万条会卡死）。
 */
import type { AiLintItem } from '../../types/ai'
import { lintIniText, semanticInputContent } from '../editor/rustLint'
import { findCodeByCode, findValueType, getAllCodes, getKeyZhToEnDict, getLogicIdentifierZhToEnDict, getValueZhToEnDict, getZhToEnDict, loadCodeData, resolveValueZhToEn, versionNameToNumber } from '../../services/codeData'
import { runSemanticChecks, type CustomRule } from '../editor/semanticChecks'
import { defaultSemanticCheckerConfig, enabledRuleIds } from '../editor/semanticChecks/registry'
import { loadProjectRuleSets } from '../editor/semanticChecks/customRules'
import { joinProjectPath } from '../../utils/projectPath'

export { joinProjectPath }

/** 清单上限：超出后折叠为汇总条目（防大文件产生数万条诊断拖垮渲染） */
const MAX_LINT_ITEMS = 200
/** 超过此体积的文件跳过质检（lint 是单趟 O(n)，超大文件在渲染线程跑会卡界面）。
 * 与编辑器 rustLint 的 2MB 语义上限不同：质检是一次性动作（非每次输入），
 * 且覆盖「AI 写大文件后的完整检查」场景，故保留 5MB 上限 */
const MAX_LINT_FILE_CHARS = 5 * 1024 * 1024

/** 每行起始偏移表（单趟构建，行号查询 O(1)） */
export function lineStarts(content: string): number[] {
  const starts = [0]
  for (let i = 0; i < content.length; i++) {
    if (content[i] === '\n') starts.push(i + 1)
  }
  return starts
}

/** 偏移量 → 行号（从 1 起；二分查找起始偏移表） */
export function lineNumberAt(starts: number[], offset: number): number {
  let lo = 0
  let hi = starts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (starts[mid] <= offset) lo = mid
    else hi = mid - 1
  }
  return lo + 1
}

/** 按诊断类型给出可执行的修复建议（纯函数，供测试） */
export function suggestionFor(message: string): string {
  if (message.includes('不符合类型')) {
    return '对照编辑器右上角「代码表」修正该键的值，或让 AI 按值类型规则重写这一行'
  }
  if (message.includes('不在任何')) {
    return '把该行移入 [节] 内，或删除此行'
  }
  return '检查该行格式是否符合铁锈战争 .ini 规范'
}

/** lint 诊断 → 可操作清单（纯函数，供测试）；超过上限时折叠为汇总条目（line=0，UI 不显示行号/定位）。
 * fold=false 时不折叠（由调用方合并多个来源后统一折叠一次，避免汇总计数二次失真） */
export function toLintItems(
  content: string,
  diagnostics: Array<{ from: number; to: number; message: string; severity: 'error' | 'warning' }>,
  fold = true,
): AiLintItem[] {
  const starts = lineStarts(content)
  const items: AiLintItem[] = diagnostics.slice(0, MAX_LINT_ITEMS).map((d) => ({
    line: lineNumberAt(starts, d.from),
    message: d.message,
    severity: d.severity,
    suggestion: suggestionFor(d.message),
  }))
  if (fold && diagnostics.length > MAX_LINT_ITEMS) {
    const rest = diagnostics.length - MAX_LINT_ITEMS
    const errors = diagnostics.slice(MAX_LINT_ITEMS).filter((d) => d.severity === 'error').length
    items.push({
      line: 0,
      message: `…其余 ${rest} 条问题未列出${errors > 0 ? `（其中 ${errors} 个错误）` : ''}，建议先修复上面的问题后重新让 AI 检查`,
      severity: 'warning',
      suggestion: '',
    })
  }
  return items
}

/** 质检选项：语义检查器配置、项目单位名与目标版本（引用/版本兼容检查用） */
export interface QualityCheckOptions {
  semanticCheckers?: Record<string, boolean>
  unitNames?: ReadonlySet<string>
  /** 当前项目目标游戏版本名（空 = 跟随最新） */
  targetVersionName?: string
  /** M21：项目自定义规则（声明式；缺省自动从项目 rules/ 目录加载） */
  customRules?: CustomRule[]
  /** 当前文件相对路径（checkFile 区分 .template 模板文件；缺省按单位文件处理） */
  file?: string
}

/**
 * 质检核心（纯函数，供测试与 checkAiWrittenFile 共用）：
 * 基础 lint + M10 语义检查器合并为统一清单。
 */
export async function qualityCheckContent(content: string, options: QualityCheckOptions = {}): Promise<AiLintItem[]> {
  if (content.length > MAX_LINT_FILE_CHARS) return []
  await loadCodeData()
  const zhToEnDict = getZhToEnDict()
  const keyZhToEnDict = getKeyZhToEnDict()
  const valueZhToEnDict = getValueZhToEnDict()
  const logicIdentifierZhToEnDict = getLogicIdentifierZhToEnDict()
  const data = {
    findCode: (k: string) => findCodeByCode(k),
    findType: (t: string) => findValueType(t),
    // 键位置回译先查键名表（键译名不被节名覆盖，如「价格」→price）
    zhToEn: (k: string) => keyZhToEnDict.get(k) ?? zhToEnDict.get(k),
    valueZhToEn: (v: string, list?: string | string[]) => resolveValueZhToEn(v, list) ?? valueZhToEnDict.get(v),
  }
  const diagnostics = lintIniText(content, data)
  const semanticContent = semanticInputContent(content, undefined, logicIdentifierZhToEnDict)
  // 基础 lint 不预折叠：语义条目合并后统一折叠一次（否则旧汇总条目被二次计数，剩余数失真）
  const items = toLintItems(content, diagnostics, false)

  // M10：语义检查器（与编辑器波浪线同一套规则；info 降级为 warning 展示）
  const ruleIds = enabledRuleIds(options.semanticCheckers ?? defaultSemanticCheckerConfig())
  const targetVersionNumber = options.targetVersionName ? versionNameToNumber(options.targetVersionName) : undefined
  const issues = runSemanticChecks(semanticContent, {
    ruleIds,
    ctx: { ...data, codes: getAllCodes().map((c) => c.code), unitNames: options.unitNames, targetVersionNumber, file: options.file },
    customRules: options.customRules,
    customRuleConfig: options.semanticCheckers,
  })
  const semanticItems: AiLintItem[] = issues.map((it) => ({
    line: it.line,
    message: it.message,
    severity: it.severity === 'error' ? 'error' : 'warning',
    suggestion: it.suggestion,
    ruleId: it.ruleId,
    evidence: it.evidence,
  }))
  const merged = [...items, ...semanticItems]
  // 统一折叠一次：被隐藏数 = 基础诊断超出部分 + 语义条目超出剩余槽位的部分
  const hiddenBase = Math.max(0, diagnostics.length - MAX_LINT_ITEMS)
  const hiddenSemantic = Math.max(0, semanticItems.length - Math.max(0, MAX_LINT_ITEMS - items.length))
  const hidden = hiddenBase + hiddenSemantic
  if (hidden > 0) {
    const baseErrors = diagnostics.slice(MAX_LINT_ITEMS).filter((d) => d.severity === 'error').length
    const semErrors = semanticItems.slice(Math.max(0, MAX_LINT_ITEMS - items.length)).filter((i) => i.severity === 'error').length
    merged.length = Math.min(merged.length, MAX_LINT_ITEMS)
    merged.push({
      line: 0,
      message: `…其余 ${hidden} 条问题未列出${baseErrors + semErrors > 0 ? `（其中 ${baseErrors + semErrors} 个错误）` : ''}，建议先修复上面的问题后重新让 AI 检查`,
      severity: 'warning',
      suggestion: '',
    })
  }
  return merged
}

/**
 * AI 写文件后自动质检：读取刚写入的文件并跑一遍 rustLint + 语义检查器。
 * 返回 null 表示无法检查（非 ini/读取失败/文件过大）；空数组表示无问题。
 */
export async function checkAiWrittenFile(
  rootPath: string,
  relPath: string,
  options: QualityCheckOptions = {},
): Promise<AiLintItem[] | null> {
  if (!/\.(ini|template)$/i.test(relPath)) return null
  try {
    const { getBridge } = await import('../../services/bridge')
    // relPath 是 AI 的相对写法：必须拼成项目内绝对路径再走 fs 通道（见 joinProjectPath）
    const { content } = await getBridge().project.readFile(rootPath, joinProjectPath(rootPath, relPath))
    // M21：AI 写后质检同样应用项目自定义规则（读取失败不影响质检）
    let customRules = options.customRules
    if (!customRules) {
      const loaded = await loadProjectRuleSets(rootPath).catch(() => ({ sets: [], errors: [] }))
      customRules = loaded.sets.flatMap((s) => s.rules)
    }
    return qualityCheckContent(content, { ...options, customRules, file: relPath })
  } catch {
    // 文件被删/读取失败等：跳过质检，不影响对话与撤销
    return null
  }
}

/** M26-3 自纠闭环：质检清单 → 回传给 AI 的精简修正指令（纯函数，供测试）。
 * 只取前 30 条并按总长度预算截断（主进程 ai:feedback 有 8KB 硬上限，超限会抛参数错误
 * 导致修正静默丢失——预算留余量，极端长消息/建议也不超限）。 */
export function lintItemsToFeedback(relPath: string, items: AiLintItem[]): string {
  const MAX_BYTES = 7 * 1024
  const head = `（自动质检反馈）文件 ${JSON.stringify(relPath)} 的磁盘版本存在以下问题，请核对后修复：\n`
  const tail = '\n修复完成后用 writeFile（整文件）或 applyDiff（局部修改）重新写入修复后的内容。'
  const encoder = new TextEncoder()
  const lines: string[] = []
  let bytes = encoder.encode(head).byteLength + encoder.encode(tail).byteLength
  for (const it of items) {
    if (lines.length >= 30) break
    const location = it.line > 0 ? `第${it.line}行：` : ''
    const line = `- ${location}${it.message}${it.suggestion ? `（建议：${it.suggestion}）` : ''}`
    bytes += encoder.encode(line).byteLength + 1
    if (bytes > MAX_BYTES) break
    lines.push(line)
  }
  const skipped = items.length - lines.length
  const skippedNote = skipped > 0 ? `\n（其余 ${skipped} 条未列出，请先修复列出的问题）` : ''
  return `${head}${lines.join('\n')}${skippedNote}${tail}`
}
