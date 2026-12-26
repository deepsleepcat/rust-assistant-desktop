/**
 * 模组检查（M40 巨型文件拆分批次 A5）：
 * 单位完整性（name 缺失/[core] 缺失/单位名重复）+ 链式检查规则。
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { existsSync } from 'node:fs'
import { configSetting, isConfigTrue, parseConfigIni, splitTopLevelConfigValue, UNCLOSED_MULTILINE_MESSAGE, type ConfigIni } from '../src/services/configSyntax'
import type { CheckLocation, ModCheckIssue } from '../src/types/bridge'
import { keyMap, parseIniSections, type IniSection } from './modIni'
import { readTextLimited, resolveInside } from './modShared'
import { isExcluded } from './modScan'
import { assertNoLinkEscape, isAnyPlatformAbsolute, isPathInside } from './paths'

export type { ModCheckIssue } from '../src/types/bridge'

export interface ModCheckResult {
  issues: ModCheckIssue[]
  unitCount: number
  fileCount: number
}

/** 链式检查规则（public/data/chain_inspection.json） */
export interface ChainRule {
  id: string
  key?: string
  value?: string
  type: string
  list?: string
}

function dataDir(): string {
  const candidates = [
    path.join(__dirname, '..', '..', 'public', 'data'),
    path.join(__dirname, '..', 'public', 'data'),
  ]
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return candidates[0]
}

/** 加载链式检查规则（缺失时返回空数组，不阻断检查） */
export async function loadChainRules(): Promise<ChainRule[]> {
  try {
    const raw = JSON.parse(await fs.readFile(path.join(dataDir(), 'chain_inspection.json'), 'utf8')) as { data?: ChainRule[] }
    return raw.data ?? []
  } catch {
    return []
  }
}

/**
 * 对单个单位文件执行链式检查（纯函数，供测试）：
 * - @file   规则：单位文件应包含 list 中的节（缺失 → 警告）
 * - section 规则：若 value 节存在（支持 turret → turret_1 编号节），
 *   list 中的键应存在于该节（缺失 → 警告）
 * - key    规则：若 key 存在且值命中（或 @auto 表示存在即触发），
 *   list 中的键应存在；@tip(...) 在触发时输出提示
 */
export function runChainInspection(content: string, rules: ChainRule[], file: string): ModCheckIssue[] {
  return inspectSections(parseIniSections(content), rules, file)
}

function inspectSections(sections: IniSection[], rules: ChainRule[], file: string): ModCheckIssue[] {
  const issues: ModCheckIssue[] = []
  const sectionNames = new Set(sections.map((s) => s.name))

  for (const rule of rules) {
    const list = splitTopLevelConfigValue(rule.list ?? '').map((s) => s.trim()).filter(Boolean)
    const tips = list.filter((s) => s.startsWith('@tip(')).map((s) => s.replace(/^@tip\((.*)\)$/, '$1'))
    const keys = list.filter((s) => !s.startsWith('@'))

    if (rule.type === '@file') {
      for (const sec of keys) {
        if (sec && !sectionNames.has(sec)) {
          issues.push({ file, level: 'warning', message: `缺少 [${sec}] 节（链式检查：单位应有此节）`, locations: [{ file }] })
        }
      }
      continue
    }

    if (rule.type === 'section') {
      const target = rule.value ?? ''
      // 精确节名或编号节（turret → turret_1）
      const matched = sections.filter((s) => s.name === target || s.name.startsWith(`${target}_`))
      if (matched.length === 0) continue
      for (const sec of matched) {
        const km = keyMap(sec)
        for (const k of keys) {
          if (k && !km.has(k)) {
            issues.push({ file, level: 'warning', message: `[${sec.name}] 节缺少 ${k}（链式检查：该节应包含 ${k}）`, locations: [{ file, line: sec.line }] })
          }
        }
      }
      continue
    }

    if (rule.type === 'key') {
      const ruleKey = rule.key ?? ''
      for (const sec of sections) {
        const km = keyMap(sec)
        if (!km.has(ruleKey)) continue
        const actual = km.get(ruleKey) ?? ''
        // @auto：存在即触发；否则值必须匹配（如 canAttack=true）
        const triggered = rule.value === '@auto' || actual === rule.value
        if (!triggered) continue
        const line = sec.keys.reduce((found, key) => key.key === ruleKey ? key.line : found, sec.line)
        const locations = [{ file, line }]
        for (const t of tips) issues.push({ file, level: 'info', message: `[${sec.name}] ${ruleKey}: ${actual} — ${t}`, locations })
        for (const k of keys) {
          if (k && !km.has(k)) {
            issues.push({ file, level: 'warning', message: `[${sec.name}] ${ruleKey}: ${actual} 时建议补充 ${k}`, locations })
          }
        }
      }
    }
  }

  return issues
}

export async function checkMod(projectRoot: string): Promise<ModCheckResult> {
  const root = resolveInside(projectRoot, '.')
  const issues: ModCheckIssue[] = []
  const nameCount = new Map<string, CheckLocation[]>()
  let unitCount = 0
  let fileCount = 0
  const rules = await loadChainRules()

  const iniFiles: Array<{ rel: string; defaults?: string }> = []
  async function collect(dir: string, prefix: string, defaults?: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    const template = entries.find((entry) => entry.isFile() && entry.name.toLowerCase() === 'all-units.template')
    if (template) defaults = path.join(dir, template.name)
    for (const entry of entries) {
      if (isExcluded(entry.name)) continue
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        await collect(path.join(dir, entry.name), rel, defaults)
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.ini') && entry.name.toLowerCase() !== 'desktop.ini') {
        iniFiles.push({ rel, defaults })
        fileCount++
      }
    }
  }
  await collect(root, '')

  const sources = new Map<string, ConfigIni | undefined>()
  async function readSource(file: string): Promise<ConfigIni | undefined> {
    if (!isPathInside(root, file) || isExcluded(path.relative(root, file))) return undefined
    if (sources.has(file)) return sources.get(file)
    try {
      await assertNoLinkEscape(root, file)
      const stat = await fs.lstat(file)
      if (!stat.isFile()) return undefined
      const content = await readTextLimited(file)
      const parsed = content || stat.size === 0 ? parseConfigIni(content) : undefined
      sources.set(file, parsed)
      return parsed
    } catch {
      return undefined
    }
  }

  // undefined means an inherited source cannot be evaluated locally; null means no name was supplied.
  async function inheritedName(ini: ConfigIni, file: string, stack: readonly string[] = []): Promise<string | null | undefined> {
    if (ini.unclosedMultiline || stack.length > 10 || stack.includes(file)) return undefined
    const name = configSetting(ini.sections, 'core', 'name')
    if (name) return name.value
    if (configSetting(ini.sections, 'core', '@copyFromSection')?.value.trim()) return undefined
    const copy = configSetting(ini.sections, 'core', 'copyFrom')?.value
    if (!copy || copy === 'IGNORE') return null
    for (const ref of copy.split(',').map((part) => part.trim()).filter(Boolean).reverse()) {
      const atRoot = ref.startsWith('ROOT:')
      const relative = (atRoot ? ref.slice(5) : ref).replace(/\\/g, '/')
      if (isAnyPlatformAbsolute(relative) || relative.includes('..') || relative.includes(':') || relative.includes('${')) return undefined
      const target = path.resolve(atRoot ? root : path.dirname(file), relative)
      const source = await readSource(target)
      if (!source) return undefined
      const inherited = await inheritedName(source, target, [...stack, file])
      if (inherited !== null) return inherited
    }
    return null
  }

  for (const { rel, defaults } of iniFiles) {
    const file = path.join(root, rel)
    const ini = sources.get(file) ?? parseConfigIni(await readTextLimited(file))
    if (ini.unclosedMultiline) {
      issues.push({ file: rel, level: 'error', message: UNCLOSED_MULTILINE_MESSAGE, locations: [{ file: rel, line: ini.unclosedMultiline.line }] })
      continue
    }
    const core = ini.sections.find((section) => section.lower === 'core' || section.lower === '核心')
    if (!core || isConfigTrue(configSetting(ini.sections, 'core', 'dont_load')?.value)) continue

    unitCount++
    const name = configSetting(ini.sections, 'core', 'name')
    const copy = configSetting(ini.sections, 'core', 'copyFrom')
    let resolved = await inheritedName(ini, file)
    if (resolved === null && defaults) {
      const template = await readSource(defaults)
      resolved = template ? await inheritedName(template, defaults) : undefined
    }
    if (resolved === undefined) continue
    if (!resolved?.trim() || resolved === 'IGNORE') {
      issues.push({ file: rel, level: 'error', message: `缺少 [core] name:（单位名必填）`, locations: [{ file: rel, line: name?.line ?? core.startLine }] })
      continue
    }
    const list = nameCount.get(resolved) ?? []
    list.push({ file: rel, line: name?.line ?? copy?.line ?? core.startLine })
    nameCount.set(resolved, list)

    if (!copy?.value && !defaults && !configSetting(ini.sections, 'core', '@copyFromSection')) {
      issues.push(...inspectSections(ini.sections.map(({ lower, startLine, kvs }) => ({ name: lower, line: startLine, keys: kvs })), rules, rel))
    }
  }

  for (const [name, locations] of nameCount) {
    if (locations.length > 1) {
      issues.push({ file: locations.map((location) => location.file).join('、'), level: 'error', message: `单位名「${name}」重复（全局唯一）：${locations.length} 处`, locations })
    }
  }

  return { issues, unitCount, fileCount }
}
