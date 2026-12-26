/**
 * 编辑器错误检查（lint）：
 * - 值合法性：按代码表值类型的 rule 正则校验 key: value 的值部分，
 *   不合法时在值下方标波浪线（红色错误标记）；
 * - 节外代码：key 值行不在任何 [节] 内时给出警告；
 * - 兼容处理：保留值内井号、中文模式值回译（是/真 → true）、
 *   NONE/AUTO/SHARED 常量放行、变量引用 ${...} 放行。
 *
 * 数据来源：value_type.json 的 rule 字段（与自动补全共用 codeData）。
 */
import { linter } from '@codemirror/lint'
import type { EditorView } from '@codemirror/view'
import { findCodeByCode, findValueType, getAllCodes, getKeyZhToEnDict, getLogicIdentifierZhToEnDict, getValueZhToEnDict, getZhToEnDict, loadCodeData, resolveValueZhToEn, versionNameToNumber } from '../../services/codeData'
import { runSemanticChecks, semanticIssuesToDiagnostics, type CustomRule } from './semanticChecks'
import { defaultSemanticCheckerConfig, enabledRuleIds } from './semanticChecks/registry'
import { loadProjectRuleSets } from './semanticChecks/customRules'
import { loadEnabledPluginData } from '../plugins/runtimeData'

import { lintIniText } from './rustDiagnosticsCore'
export { lintIniText, stripInlineComment, validateValue } from './rustDiagnosticsCore'

/** 项目单位名缓存（语义引用检查用）：scanResources 是 IPC，编辑高频 lint 不能每次都打。
 * 缓存 30s——AI 写文件后最多 30s 内新单位名不生效，可接受（质检会立刻扫描） */
let unitNamesCache: { root: string; names: ReadonlySet<string>; at: number } | null = null

async function cachedUnitNames(rootPath?: string): Promise<ReadonlySet<string> | undefined> {
  if (!rootPath) return undefined
  if (unitNamesCache && unitNamesCache.root === rootPath && Date.now() - unitNamesCache.at < 30_000) {
    return unitNamesCache.names
  }
  const { getBridge } = await import('../../services/bridge')
  const data = await getBridge().mod.scanResources(rootPath).catch(() => null)
  if (data) {
    unitNamesCache = { root: rootPath, names: new Set(data.unitNames), at: Date.now() }
  }
  return unitNamesCache?.root === rootPath ? unitNamesCache.names : undefined
}

/** 项目自定义规则缓存（M19/M21）：rules/*.json 是 IPC 读取，编辑高频 lint 不能每次都打。
 * 缓存 30s；保存规则文件后调用 invalidateProjectRulesCache 立即失效 */
let projectRulesCache: { root: string; rules: CustomRule[]; at: number } | null = null

export function invalidateProjectRulesCache(rootPath?: string): void {
  if (!rootPath || projectRulesCache?.root === rootPath) projectRulesCache = null
}

async function cachedProjectRules(rootPath?: string): Promise<CustomRule[] | undefined> {
  if (!rootPath) return undefined
  if (projectRulesCache && projectRulesCache.root === rootPath && Date.now() - projectRulesCache.at < 30_000) {
    return projectRulesCache.rules
  }
  const loaded = await loadProjectRuleSets(rootPath).catch(() => ({ sets: [], errors: [] }))
  const projectRules = loaded.sets.flatMap((s) => s.rules)
  const pluginRaw = await (await import('../../services/bridge')).getBridge().store.get('plugins').catch(() => null)
  const pluginRules = loadEnabledPluginData(pluginRaw).rules
  const seen = new Set(projectRules.map((rule) => rule.id.toLowerCase()))
  const rules = [...projectRules]
  for (const rule of pluginRules) {
    if (seen.has(rule.id.toLowerCase())) continue
    seen.add(rule.id.toLowerCase())
    rules.push(rule as CustomRule)
  }
  projectRulesCache = { root: rootPath, rules, at: Date.now() }
  return rules
}

/**
 * 为语义检查构造英文输入：键名直接由 tracker 恢复，逻辑值只在出现 self. 时
 * 恢复已追踪的逻辑关键字和 self 标识符。普通中文值不进入替换范围。
 */
export function semanticInputContent(
  content: string,
  tracker?: Map<string, string> | null,
  logicIdentifiers?: Map<string, string>,
): string {
  if ((!tracker || tracker.size === 0) && (!logicIdentifiers || logicIdentifiers.size === 0)) return content
  return content.split('\n').map((line) => {
    const kv = /^(\s*)([^:=：]*?)(\s*)([:=：])(.*?)$/.exec(line)
    if (!kv) return line
    const [, indent, keyRaw, ws, separator, value] = kv
    const trimmedKey = keyRaw.trim()
    const trackedKey = tracker?.get(trimmedKey)
    const key = trackedKey ? keyRaw.replace(trimmedKey, trackedKey) : keyRaw
    if (!value.includes('self.')) return indent + key + ws + separator + value
    const logical = value
      .replace(/self\.([一-鿿][一-鿿0-9_]*)/g, (full, name: string) => {
        const restored = tracker?.get(full) ?? tracker?.get(name) ?? logicIdentifiers?.get(name)
        return restored ? (restored.startsWith('self.') ? restored : `self.${restored}`) : full
      })
      .replace(/^\s*([^\s]+)/, (token) => tracker?.get(token.trim()) ?? token)
    return indent + key + ws + separator + logical
  }).join('\n')
}

export interface RustLintOptions {
  /** 项目根（提供时语义引用检查可拿到单位名列表） */
  rootPath?: string
  /** 语义检查器开关（缺省全部开启） */
  semanticCheckers?: Record<string, boolean>
  /** 当前项目目标游戏版本名（版本兼容检查用；空 = 跟随最新） */
  targetVersionName?: string
  /** 当前文件名（checkFile 区分 .template 模板文件用；缺省按单位文件处理） */
  file?: string
  /** 中文显示层追踪表：语义检查前恢复英文键和逻辑标识符。 */
  translationMap?: Map<string, string> | null
}

/** 编辑器语义 lint 的内容上限：超过时只跑基础 lint（单趟 O(n)），
 * 跳过 15 个语义检查器——大文件（1MB+）在渲染线程每次输入都跑全套会明显卡顿 */
const MAX_SEMANTIC_LINT_CHARS = 2 * 1024 * 1024

/** CodeMirror lint 扩展（异步加载代码表数据后逐行检查 + M10 语义检查器合并） */
export function rustLintExtension(opts: RustLintOptions = {}) {
  return linter(
    async (view: EditorView) => {
      await loadCodeData()
      const zhToEnDict = getZhToEnDict()
      const keyZhToEnDict = getKeyZhToEnDict()
      const content = view.state.doc.toString()
      const valueZhToEnDict = getValueZhToEnDict()
      const logicIdentifierZhToEnDict = getLogicIdentifierZhToEnDict()
      const semanticContent = semanticInputContent(content, opts.translationMap, logicIdentifierZhToEnDict)
      const data = {
        findCode: (k: string) => findCodeByCode(k),
        findType: (t: string) => findValueType(t),
        // 键位置回译先查键名表（键译名不被节名覆盖，如「价格」→price），回落通用词典
        zhToEn: (k: string) => keyZhToEnDict.get(k) ?? zhToEnDict.get(k),
        // M38：枚举值中文→英文回译（己方→own），按当前 list 消歧 any/X
        valueZhToEn: (v: string, list?: string | string[]) => resolveValueZhToEn(v, list) ?? valueZhToEnDict.get(v),
      }
      const diagnostics = lintIniText(content, data)

      // M10：语义检查器（配置驱动，可单独开关；引用检查在拿到单位名时生效；
      // 超大文件跳过语义检查，基础 lint 仍保留）
      if (content.length <= MAX_SEMANTIC_LINT_CHARS) {
        const ruleIds = enabledRuleIds(opts.semanticCheckers ?? defaultSemanticCheckerConfig())
        const unitNames = await cachedUnitNames(opts.rootPath)
        // M19/M21：项目自定义规则（rules/*.json，声明式；缓存 30s）
        const customRules = await cachedProjectRules(opts.rootPath)
        // M11：目标版本名 → 版本号（空 = 最新版本，由检查器兜底）
        const targetVersionNumber = opts.targetVersionName ? versionNameToNumber(opts.targetVersionName) : undefined
        const issues = runSemanticChecks(semanticContent, {
          ruleIds,
          ctx: { ...data, codes: getAllCodes().map((c) => c.code), unitNames, targetVersionNumber, file: opts.file },
          customRules,
          customRuleConfig: opts.semanticCheckers,
        })
        return [...diagnostics, ...semanticIssuesToDiagnostics(content, issues)]
      }
      return diagnostics
    },
    { delay: 400 },
  )
}
