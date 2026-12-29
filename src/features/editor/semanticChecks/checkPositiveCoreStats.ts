/**
 * core 数值为正（checkPositiveCoreStats）：
 * [core] 节的 maxHp/mass/radius：0 是合法值（引擎不限制，事件判定/模板单位
 * 广泛使用 0），降级 warning；负值单位会立即死亡/不可选中，报 error。
 * price：支持引擎资源价格语法（逗号/竖线分段，段 = 纯数字或 资源名[=:]数字，
 * 如 20,矿=500；单段资源形式 price: 矿=500 也合法），负数价格被游戏拒绝，报 error。
 * 非数字值（maxHp: 2500s）也报错——单位属性不接受单位后缀。
 */
import { checkLocalNumericRule } from '../rustDiagnosticsCore'
import { getIni, sectionEnName, toEnKey } from './helpers'
import type { SemanticChecker } from './types'

export const checkPositiveCoreStats: SemanticChecker = {
  id: 'checkPositiveCoreStats',
  title: 'core 数值为正',
  description: 'maxHp/mass/radius 必须为正数，price 必须 ≥ 0（免费单位允许 0）',
  defaultOn: true,
  check(content, ctx) {
    return checkLocalNumericRule('checkPositiveCoreStats', getIni(ctx, content).sections,
      (section) => sectionEnName(section, ctx?.zhToEn), (key) => toEnKey(key, ctx?.zhToEn))
  },
}
