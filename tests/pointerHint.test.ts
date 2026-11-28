import { describe, expect, it } from 'vitest'
import { isEffectivelyDark, shouldShowPointerHint, type PointerHintContext } from '../src/utils/pointerHint'

const base: PointerHintContext = {
  ready: true,
  appVersion: '0.6.0',
  seenVersion: '',
  theme: 'light',
  systemPrefersDark: false,
  hasCodeTab: true,
}

describe('鼠标指针可辨识度引导判定', () => {
  it('新版本第一次进入代码区（浅色）→ 显示', () => {
    expect(shouldShowPointerHint(base)).toBe(true)
  })

  it('store 未就绪 / 没打开代码文件 → 不显示', () => {
    expect(shouldShowPointerHint({ ...base, ready: false })).toBe(false)
    expect(shouldShowPointerHint({ ...base, hasCodeTab: false })).toBe(false)
  })

  it('版本未知 → 不显示（避免初始化占位值误判后吃掉提示）', () => {
    expect(shouldShowPointerHint({ ...base, appVersion: '' })).toBe(false)
  })

  it('同一版本已提示过 → 不再显示；应用升级后再次显示', () => {
    expect(shouldShowPointerHint({ ...base, seenVersion: '0.6.0' })).toBe(false)
    expect(shouldShowPointerHint({ ...base, seenVersion: '0.5.0' })).toBe(true)
  })

  it('深色主题 → 不显示（系统浅色指针在深色背景上可见）', () => {
    expect(shouldShowPointerHint({ ...base, theme: 'dark' })).toBe(false)
  })

  it('跟随系统：系统深色不显示，系统浅色显示', () => {
    expect(shouldShowPointerHint({ ...base, theme: 'system', systemPrefersDark: true })).toBe(false)
    expect(shouldShowPointerHint({ ...base, theme: 'system', systemPrefersDark: false })).toBe(true)
  })

  it('实际主题判定与 App.tsx 的主题规则一致', () => {
    expect(isEffectivelyDark('dark', false)).toBe(true)
    expect(isEffectivelyDark('light', true)).toBe(false)
    expect(isEffectivelyDark('system', true)).toBe(true)
    expect(isEffectivelyDark('system', false)).toBe(false)
  })
})
