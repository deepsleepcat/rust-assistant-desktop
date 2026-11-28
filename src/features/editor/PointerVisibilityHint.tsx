/**
 * 代码区一次性引导（鼠标指针可辨识度）：
 * 浅色主题 + 白色代码区时，Windows 深色指针方案（白色箭头 / I 形）不易分辨。
 * 新版本第一次进入代码区时提示一次：可切换到深色模式，或声明「看得清」。
 * 两种表态都会把当前应用版本写入设置，之后同一版本不再出现。
 */
import { useEffect, useState } from 'react'
import { AppIcon } from '../../components/AppIcon'
import { useWorkspaceStore } from '../../stores/workspace'
import { shouldShowPointerHint } from '../../utils/pointerHint'

export function PointerVisibilityHint() {
  const ready = useWorkspaceStore((s) => s.ready)
  const version = useWorkspaceStore((s) => s.version)
  const theme = useWorkspaceStore((s) => s.settings.theme)
  const seenVersion = useWorkspaceStore((s) => s.settings.pointerHintVersion)
  // 跟随系统主题时，实际深浅会随系统变化：需要监听而不是只读一次
  const [systemPrefersDark, setSystemPrefersDark] = useState(
    () => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-color-scheme: dark)').matches,
  )

  useEffect(() => {
    const media = window.matchMedia?.('(prefers-color-scheme: dark)')
    if (!media) return
    const apply = () => setSystemPrefersDark(media.matches)
    apply()
    media.addEventListener('change', apply)
    return () => media.removeEventListener('change', apply)
  }, [])

  if (!shouldShowPointerHint({ ready, appVersion: version, seenVersion, theme, systemPrefersDark, hasCodeTab: true })) {
    return null
  }

  const dismiss = () => {
    useWorkspaceStore.getState().updateSettings({ pointerHintVersion: version })
  }

  const switchToDark = () => {
    const store = useWorkspaceStore.getState()
    store.updateSettings({ theme: 'dark', pointerHintVersion: version })
    store.notify('已切换到深色模式，鼠标指针会立刻清楚；可在 设置 → 外观 改回浅色')
  }

  return (
    <div className="editor-pointer-hint" role="status">
      <AppIcon name="info" size={14} className="editor-pointer-hint-icon" />
      <span className="editor-pointer-hint-text">
        鼠标指针在白色代码区看不清？切换到深色模式后会立刻清楚；也可以在 Windows 设置里换成黑色指针方案。
      </span>
      <button className="btn" onClick={switchToDark}>
        看不清，切换到深色模式
      </button>
      <button className="btn" onClick={dismiss}>
        看得清，不再提示
      </button>
    </div>
  )
}
