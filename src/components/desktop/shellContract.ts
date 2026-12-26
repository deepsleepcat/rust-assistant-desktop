import type { WorkspaceSurface } from '../../stores/types'
import type { AppIconName } from '../AppIcon'

interface DesktopNavItem {
  id: WorkspaceSurface
  label: string
  en: string
  icon: AppIconName
}

export const DESKTOP_NAV_ITEMS: readonly DesktopNavItem[] = [
  { id: 'dashboard', label: '仪表盘', en: 'Dashboard', icon: 'layout' },
  { id: 'cloudBag', label: '云仓库', en: 'Cloud Repo', icon: 'cloud' },
  { id: 'editor', label: '工作区', en: 'Workspace', icon: 'code' },
  { id: 'settings', label: '设置', en: 'Settings', icon: 'settings' },
]

/** Positive = next page enters from below; negative = previous enters from above. */
export function surfaceDirection(from: WorkspaceSurface, to: WorkspaceSurface): number {
  return Math.sign(DESKTOP_NAV_ITEMS.findIndex((item) => item.id === to) - DESKTOP_NAV_ITEMS.findIndex((item) => item.id === from))
}

export function needsCommunityAuth(surface: WorkspaceSurface): boolean {
  return surface === 'dashboard' || surface === 'cloudBag'
}

export function surfaceLabel(surface: WorkspaceSurface): string {
  return {
    dashboard: '仪表盘',
    cloudBag: '云仓库',
    editor: '工作区',
    settings: '设置',
  }[surface]
}
