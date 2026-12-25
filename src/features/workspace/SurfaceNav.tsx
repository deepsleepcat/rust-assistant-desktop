import { AppIcon } from '../../components/AppIcon'
import { LogoR } from '../../components/LogoR'
import { runGameAction } from '../../components/desktop/runGame'
import { DESKTOP_NAV_ITEMS } from '../../components/desktop/shellContract'
import { useWorkspaceStore } from '../../stores/workspace'

export function SurfaceNav() {
  const activeSurface = useWorkspaceStore((state) => state.activeSurface)
  const setActiveSurface = useWorkspaceStore((state) => state.setActiveSurface)

  return (
    <aside className="desktop-rail">
      <div className="desktop-rail-brand" aria-hidden="true"><LogoR size="header" /></div>
      <nav className="desktop-rail-nav" aria-label="主导航">
        {DESKTOP_NAV_ITEMS.map((item) => (
          <button
            key={item.id}
            type="button"
            className="desktop-rail-button"
            aria-current={activeSurface === item.id ? 'page' : undefined}
            title={item.en}
            onClick={() => setActiveSurface(item.id)}
          >
            <AppIcon name={item.icon} size={18} />
            <span>{item.label}</span>
          </button>
        ))}
      </nav>
      <div className="desktop-rail-actions">
        <button type="button" className="desktop-rail-button" title="Launch game" onClick={() => void runGameAction()}>
          <AppIcon name="play" size={18} />
          <span>启动游戏</span>
        </button>
      </div>
    </aside>
  )
}
