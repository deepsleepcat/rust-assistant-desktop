/**
 * 版本兼容提示（checkVersionCompatibility，M11，P1 任务 3）：
 * 代码表字段带 addVersion（加入版本号）/removeVersion（移除版本号，
 * ≥0 表示已移除）。
 * - 字段加入版本晚于目标版本 → 警告（旧版本游戏会静默忽略该字段）；
 * - 字段已移除且移除版本 ≤ 目标版本：
 *   - 真移除（未标 legacyCompat）→ 警告（字段已失效/被取代）
 *   - 软弃用（legacyCompat=true，官方推荐新写法但引擎仍解析旧写法）→ 提示（info）：
 *     老模组照跑、不必强制改，只建议新内容改用新写法。只报"已废弃"会误导用户
 *     以为文件有错（见 _decompiled 里 canBuild_/action_ 双分支解析）。
 * 目标版本由设置「当前项目目标游戏版本」提供（ctx.targetVersionNumber，
 * 缺省 = 最新版本，此时不会有过新字段）。
 */
import type { SemanticChecker, SemanticIssue } from './types'
import { issue, getIni, toEnKey } from './helpers'
import { latestVersionNumber, versionNumberToName } from '../../../services/codeData'

/** 软弃用字段的迁移建议：只给已确认的批次（canBuild / action 新旧写法一一对应），其余给通用说明 */
function legacyCompatHint(key: string): string {
  const lower = key.toLowerCase()
  if (lower.includes('canbuild_')) {
    return '仍可继续使用；新建内容建议改成独立段——把「canBuild_1_pos」写成 [canBuild_1] 段里的 pos（name/pos/isLocked 同理）'
  }
  if (lower.includes('action_')) {
    return '仍可继续使用；新建内容建议改成独立段——把「action_1_pos」写成 [action_1] 段里的 pos（text/price/convertTo 等同理）'
  }
  return '仍可继续使用（引擎保留解析）；新建内容建议按代码表现行写法'
}

export const checkVersionCompatibility: SemanticChecker = {
  id: 'checkVersionCompatibility',
  title: '版本兼容提示',
  description: '写入的字段与当前项目目标游戏版本的兼容性（过新/已移除）',
  defaultOn: true,
  check(content, ctx) {
    const issues: SemanticIssue[] = []
    if (!ctx?.findCode) return issues
    const target = ctx.targetVersionNumber ?? latestVersionNumber()
    if (target === undefined) return issues // 版本数据缺失：跳过（不误报）
    const { keyValues } = getIni(ctx, content)
    const zhToEn = ctx?.zhToEn
    const seen = new Set<string>()
    for (const kv of keyValues) {
      const enKey = toEnKey(kv.key, zhToEn)
      const lower = enKey.toLowerCase()
      if (seen.has(lower)) continue
      seen.add(lower)
      const code = ctx.findCode(enKey)
      if (!code) continue
      // 过新字段：加入版本 > 目标版本 → 旧游戏不识别
      if (typeof code.addVersion === 'number' && code.addVersion > target) {
        const addedName = versionNumberToName(code.addVersion)
        issues.push(
          issue(
            kv.line,
            `「${kv.key}」在版本 ${addedName ?? code.addVersion} 才加入，目标版本不认识该字段`,
            `把项目目标版本升级到 ${addedName ?? code.addVersion} 及以上，或移除该字段`,
            'checkVersionCompatibility',
            'warning',
            kv.value,
          ),
        )
      }
      // 已移除字段：removeVersion ≥ 0 且 ≤ 目标版本
      if (typeof code.removeVersion === 'number' && code.removeVersion >= 0 && code.removeVersion <= target) {
        const removedName = versionNumberToName(code.removeVersion)
        if (code.legacyCompat) {
          // 软弃用：官方推荐新写法，但引擎仍解析旧写法（老模组照跑）。
          // 不给 warning——写成旧写法不会出错，误导成"必须改"反而制造噪音。
          issues.push(
            issue(
              kv.line,
              `「${kv.key}」自 ${removedName ?? code.removeVersion} 起官方改用新写法（旧写法仍可用，引擎仍解析）`,
              legacyCompatHint(kv.key),
              'checkVersionCompatibility',
              'info',
              kv.value,
            ),
          )
        } else {
          issues.push(
            issue(
              kv.line,
              `「${kv.key}」在版本 ${removedName ?? code.removeVersion} 已被移除/弃用`,
              `查找替代字段，或确认目标版本仍支持该字段`,
              'checkVersionCompatibility',
              'warning',
              kv.value,
            ),
          )
        }
      }
    }
    return issues
  },
}
