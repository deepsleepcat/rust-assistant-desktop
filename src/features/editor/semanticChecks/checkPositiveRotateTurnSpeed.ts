/**
 * 转向速度为正（checkPositiveRotateTurnSpeed）：
 * [movement] maxTurnSpeed 与 [attack] turretTurnSpeed 必须 ≥ 0。
 * 0 是官方合法语义（固定炮塔/不转向形态），只有负数才报错。
 */
import { checkLocalNumericRule } from '../rustDiagnosticsCore'
import { getIni, sectionEnName, toEnKey } from './helpers'
import type { SemanticChecker } from './types'

export const checkPositiveRotateTurnSpeed: SemanticChecker = {
  id: 'checkPositiveRotateTurnSpeed',
  title: '转向速度为正',
  description: '[movement] maxTurnSpeed 与 [attack] turretTurnSpeed 必须 ≥ 0',
  defaultOn: true,
  check(content, ctx) {
    return checkLocalNumericRule('checkPositiveRotateTurnSpeed', getIni(ctx, content).sections,
      (section) => sectionEnName(section, ctx?.zhToEn), (key) => toEnKey(key, ctx?.zhToEn))
  },
}
