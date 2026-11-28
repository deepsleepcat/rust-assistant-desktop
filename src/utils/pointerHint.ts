/**
 * 「鼠标指针在白色代码区看不清」引导的显示判定。
 *
 * 背景：浅色主题下代码区是纯白 #ffffff，Windows 深色指针方案（白色箭头 / 白色
 * I 形）移到白底上不易分辨。应用不改系统指针，只在「新版本第一次进入代码区」
 * 时提示一次可切换深色模式；用户表态后记录版本，同一版本不再打扰。
 *
 * 纯函数，便于单测（UI 组件只负责 getStore 取值与渲染）。
 */
import type { ThemeMode } from '../types/domain'

export interface PointerHintContext {
  /** store 初始化完成：ready 前 version 还是占位值，不能拿来做版本比较 */
  ready: boolean
  /** 当前应用版本（主进程 app.getVersion()） */
  appVersion: string
  /** 上次提示过的应用版本（'' = 从未提示） */
  seenVersion: string
  theme: ThemeMode
  /** 系统是否偏好深色（theme='system' 时决定实际主题） */
  systemPrefersDark: boolean
  /** 当前是否打开了代码文件（即进入了代码区） */
  hasCodeTab: boolean
}

/** 当前实际是否深色（与 App.tsx 应用主题的口径一致） */
export function isEffectivelyDark(theme: ThemeMode, systemPrefersDark: boolean): boolean {
  return theme === 'dark' || (theme === 'system' && systemPrefersDark)
}

/** 是否显示一次性引导横幅 */
export function shouldShowPointerHint(ctx: PointerHintContext): boolean {
  if (!ctx.ready || !ctx.hasCodeTab) return false
  // 版本未知（初始化失败等）不提示；同一版本已提示过不再重复
  if (!ctx.appVersion || ctx.appVersion === ctx.seenVersion) return false
  // 深色背景上白色系统指针本来就清楚：不打扰
  return !isEffectivelyDark(ctx.theme, ctx.systemPrefersDark)
}
