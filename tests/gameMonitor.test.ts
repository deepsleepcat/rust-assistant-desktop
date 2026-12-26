import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { GameMonitor } from '../electron/gameMonitor'

async function makeTempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'rust-monitor-'))
}

describe('游戏运行监控', () => {
  it('记录进程退出码并结束会话', async () => {
    const root = await makeTempDir()
    const monitor = new GameMonitor()
    try {
      await monitor.start(root, undefined, root)
      await monitor.reportExit(7)
      const session = monitor.getSession()
      expect(session?.state).toBe('log-unavailable')
      expect(session?.exitCode).toBe(7)
      expect(session?.endedAt).toBeTypeOf('number')
    } finally {
      monitor.dispose()
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('找到活动日志后普通轮询只检查当前日志', async () => {
    const root = await makeTempDir()
    const log = path.join(root, 'rustedWarfare.log')
    const monitor = new GameMonitor()
    try {
      await fs.writeFile(log, 'INFO boot\n')
      await monitor.start(root, undefined, root)
      await monitor.readCurrent()
      const statSpy = vi.spyOn(fs, 'stat')
      try {
        await (monitor as unknown as { tick(): Promise<void> }).tick()
        expect(statSpy).toHaveBeenCalledTimes(1)
        expect(String(statSpy.mock.calls[0]?.[0]).toLowerCase()).toBe(log.toLowerCase())
      } finally {
        statSpy.mockRestore()
      }
    } finally {
      monitor.dispose()
      await fs.rm(root, { recursive: true, force: true })
    }
  })
})
