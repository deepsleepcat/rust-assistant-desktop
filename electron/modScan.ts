/**
 * 项目资源/单位扫描（M40 巨型文件拆分批次 A4）：
 * - PACK_EXCLUDE_PATTERNS / isExcluded  打包与扫描共用的垃圾文件排除规则
 * - scanResources  项目资源扫描（编辑器补全联想）
 * - scanUnits      单位库扫描（[core]/[graphics] 概要）
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { keyMap, parseIniSections } from './modIni'
import { readTextLimited, readTextLimitedWithStat, resolveInside } from './modShared'

/** 打包时排除的垃圾文件/目录（按相对路径匹配） */
export const PACK_EXCLUDE_PATTERNS: string[] = [
  '.git',
  '.svn',
  '.hg',
  'node_modules',
  'dist',
  'dist-electron',
  'out',
  '.vite',
  // 云书包本地同步锚点目录（.ohmytx/cloud.json + 备份）：绝不打进 .rwmod（桌面契约 §6.4）
  '.ohmytx',
  'Thumbs.db',
  '.DS_Store',
  'desktop.ini',
  '*.tmp',
  '*.ai-*.tmp',
]

/** 打包排除规则的折叠副本：目标平台（win32 的 NTFS）大小写不敏感，
 * 匹配必须同样不区分大小写，否则 `.OHMYTX/`、`.GIT/`、`Node_Modules/` 等变体会绕过。 */
const PACK_EXCLUDE_PATTERNS_LC = PACK_EXCLUDE_PATTERNS.map((pat) => pat.toLowerCase())

/** 检查单个相对路径是否应被打包排除（大小写不敏感；命中任意一段即排除） */
export function isExcluded(relPath: string): boolean {
  const parts = relPath.split(/[\\/]/).filter(Boolean)
  return parts.some((part) => {
    const lower = part.toLowerCase()
    return PACK_EXCLUDE_PATTERNS_LC.some((pat) => pat === lower || (pat.startsWith('*') && lower.endsWith(pat.slice(1))))
  })
}

/**
 * PACK_EXCLUDE_PATTERNS 里的「确定性危险」子集：版本管理元数据与依赖树。
 * 模组包内出现 .git/node_modules 一类目录意味着包来源异常（服务端打包按同一清单
 * 本不应产出），恢复必须中止；而 dist/out/.vite/*.tmp 等构建产物/临时文件可以由
 * 其他客户端合法提交（服务端只跳过 .ohmytx），恢复时跳过并如实上报即可，
 * 不能整次中止——否则这类版本在桌面端永久无法拉取。
 */
export const PACK_DANGEROUS_PATTERNS: string[] = ['.git', '.svn', '.hg', 'node_modules']

const PACK_DANGEROUS_PATTERNS_LC = PACK_DANGEROUS_PATTERNS.map((pat) => pat.toLowerCase())

/** 命中确定性危险目录（.git/.svn/.hg/node_modules 的任意路径段，大小写不敏感） */
export function isDangerousExcluded(relPath: string): boolean {
  const parts = relPath.split(/[\\/]/).filter(Boolean)
  return parts.some((part) => PACK_DANGEROUS_PATTERNS_LC.includes(part.toLowerCase()))
}

/**
 * 扫描项目资源（供编辑器补全）：
 * - files：全部文件相对路径（posix 风格），按扩展名过滤用；
 * - unitNames：所有 .ini/.template 源文件 [core] 节 name: 值（单位名联想）。
 */
export interface ScanResourcesOptions {
  includeText?: boolean
}

export interface ScanResourcesResult {
  files: string[]
  unitNames: string[]
  contents?: Record<string, string>
}

const MAX_RELATION_TEXT_CHARS = 2 * 1024 * 1024
const MAX_RELATION_TEXT_BYTES = 32 * 1024 * 1024

export async function scanResources(projectRoot: string, options: ScanResourcesOptions = {}): Promise<ScanResourcesResult> {
  const root = resolveInside(projectRoot, '.')
  const files: string[] = []
  const unitNames = new Set<string>()
  const contents = options.includeText ? Object.create(null) as Record<string, string> : undefined
  let includedTextBytes = 0

  async function walk(dir: string, prefix: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (isExcluded(rel)) continue
      // L2 语义声明：junction/符号链接目录（isSymbolicLink=true、isDirectory=false）
      // 会被静默跳过——扫描类工具不跟随链接（与打包的显式跟随不同，避免链接指向
      // 根外时的信息泄漏面）；需要跟随链接内容的用户应把目录复制进项目。
      if (entry.isSymbolicLink()) continue
      const abs = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(abs, rel)
      } else if (entry.isFile()) {
        files.push(rel)
        if (/\.(ini|template)$/i.test(entry.name)) {
          const content = await readTextLimited(abs)
          if (contents && content.length > 0 && content.length <= MAX_RELATION_TEXT_CHARS) {
            const bytes = Buffer.byteLength(content, 'utf8')
            if (includedTextBytes + bytes <= MAX_RELATION_TEXT_BYTES) {
              contents[rel] = content
              includedTextBytes += bytes
            }
          }
          // 单位判定与解析统一走 parseIniSections（节名小写）：
          // [core]/[CORE]/[核心] 都识别（L12 + 中文显示层），行尾注释容忍
          const sections = parseIniSections(content)
          const core = sections.find((s) => s.name === 'core' || s.name === '核心')
          if (core) {
            const nameEntry = core.keys.find((k) => k.key.toLowerCase() === 'name')
            // 去掉行内注释（骨架模板 name 后带「# 单位名…」说明）
            const raw = nameEntry?.value.replace(/\s*#.*$/, '').trim()
            if (raw) unitNames.add(raw)
          }
        }
      }
    }
  }
  await walk(root, '')
  return contents ? { files, unitNames: [...unitNames], contents } : { files, unitNames: [...unitNames] }
}

/** 单位库条目：从源文件解析出的单位概要 */
export interface UnitEntry {
  path: string
  name: string
  description?: string
  image?: string
  modified: number
}

/** 扫描项目内全部单位（.ini/.template 源文件，解析 [core]/[graphics] 概要），供单位库浏览 */
export async function scanUnits(projectRoot: string): Promise<UnitEntry[]> {
  const root = resolveInside(projectRoot, '.')
  const units: UnitEntry[] = []

  async function walk(dir: string, prefix: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (isExcluded(entry.name)) continue
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      const abs = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(abs, rel)
      } else if (entry.isFile() && /\.(ini|template)$/i.test(entry.name)) {
        const { content, mtimeMs } = await readTextLimitedWithStat(abs)
        const sections = parseIniSections(content)
        const core = sections.find((s) => s.name === 'core' || s.name === '核心')
        if (!core) continue
        // 键名大小写不敏感（引擎同）：与 scanResources/checkMod 的 name 提取一致
        const name = core.keys.find((k) => k.key.toLowerCase() === 'name')?.value ?? ''
        if (!name.trim()) continue
        const km = keyMap(core)
        const graphics = sections.find((s) => s.name === 'graphics')
        units.push({
          path: rel,
          name: name.trim(),
          description: km.get('displayDescription') || km.get('description'),
          image: graphics ? keyMap(graphics).get('image') : undefined,
          modified: mtimeMs,
        })
      }
    }
  }
  await walk(root, '')
  return units.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
}
