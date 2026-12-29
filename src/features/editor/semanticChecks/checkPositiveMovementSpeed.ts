/**
 * 移动速度为正（checkPositiveMovementSpeed）：
 * [movement] 节 moveSpeed 必须 > 0（0 或负的单位无法移动）；
 * moveAccelerationSpeed / moveDecelerationSpeed 必须 ≥ 0（加速/减速为负没有意义）。
 * 注意：moveSpeed: 0 是官方合法语义（过渡/水下形态表示「该形态不可移动」），
 * 只有负数才报错。
 */
import { checkLocalNumericRule } from '../rustDiagnosticsCore'
import { getIni, sectionEnName, toEnKey } from './helpers'
import type { SemanticChecker } from './types'

export const checkPositiveMovementSpeed: SemanticChecker = {
  id: 'checkPositiveMovementSpeed',
  title: '移动速度为正',
  description: '[movement] 节 moveSpeed 必须 > 0，加/减速度必须 ≥ 0',
  defaultOn: true,
  check(content, ctx) {
    return checkLocalNumericRule('checkPositiveMovementSpeed', getIni(ctx, content).sections,
      (section) => sectionEnName(section, ctx?.zhToEn), (key) => toEnKey(key, ctx?.zhToEn))
  },
}
