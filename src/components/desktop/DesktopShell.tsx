import type { ReactNode, Ref } from 'react'
import { SurfaceNav } from '../../features/workspace/SurfaceNav'

interface DesktopShellProps {
  children: ReactNode
  mainRef: Ref<HTMLDivElement>
}

/** Shared chrome frame for every desktop work surface. */
export function DesktopShell({ children, mainRef }: DesktopShellProps) {
  return (
    <div className="desktop-shell">
      <SurfaceNav />
      <div className="desktop-shell-main" ref={mainRef}>
        <div className="desktop-frame">{children}</div>
      </div>
    </div>
  )
}
