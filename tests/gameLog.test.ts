import { describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { buildGameLogCandidates, inspectGameLogs, selectGameLog, snapshotMap } from '../electron/gameLogLocator'
import { parseGameLog } from '../electron/gameLogParser'

async function makeTempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'rust-log-'))
}

describe('游戏日志定位', () => {
  it('只生成游戏目录和明确用户目录候选，不扫描整个磁盘', () => {
    const candidates = buildGameLogCandidates('C:\\Games\\Rusted Warfare')
    expect(candidates.some((item) => item.toLowerCase().startsWith('c:\\games\\rusted warfare'))).toBe(true)
    expect(candidates.some((item) => item.toLowerCase().includes('\\rustedwarfare\\'))).toBe(true)
    expect(candidates.some((item) => item.toLowerCase().endsWith('\\lastrun.log'))).toBe(true)
  })

  it('能区分启动前旧日志和启动后变化的日志', async () => {
    const game = await makeTempDir()
    try {
      const log = path.join(game, 'rustedWarfare.log')
      await fs.writeFile(log, '旧日志')
      const before = snapshotMap(await inspectGameLogs(game))
      const unchanged = selectGameLog(await inspectGameLogs(game), before)
      expect(unchanged?.stale).toBe(true)
      await fs.writeFile(log, '旧日志\nERROR units/tank/tank.ini:12 broken value')
      const changed = selectGameLog(await inspectGameLogs(game), before)
      expect(changed?.item.path.toLowerCase()).toBe(log.toLowerCase())
      expect(changed?.stale).toBe(false)
    } finally {
      await fs.rm(game, { recursive: true, force: true })
    }
  })
})

describe('游戏日志错误解析', () => {
  it('提取错误、文件和行号，并允许跳转到项目内文件', async () => {
    const root = await makeTempDir()
    try {
      const unit = path.join(root, 'units', 'tank.ini')
      await fs.mkdir(path.dirname(unit), { recursive: true })
      await fs.writeFile(unit, '[core]\nname: tank\n')
      const errors = await parseGameLog('INFO boot\nERROR units/tank.ini:12 broken value', path.join(root, 'rustedWarfare.log'), root)
      expect(errors).toHaveLength(1)
      expect(errors[0].severity).toBe('error')
      expect(errors[0].line).toBe(12)
      expect(errors[0].filePath?.toLowerCase()).toBe(unit.toLowerCase())
      expect(errors[0].canJump).toBe(true)
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('保留没有文件位置的错误原文，但不执行跳转', async () => {
    const errors = await parseGameLog('FATAL: unit definition is invalid', 'C:\\game\\rustedWarfare.log', 'C:\\project')
    expect(errors).toHaveLength(1)
    expect(errors[0].message).toContain('unit definition is invalid')
    expect(errors[0].filePath).toBeNull()
    expect(errors[0].canJump).toBe(false)
  })

  it('识别真实 lastrun.log 的缺失资源错误', async () => {
    const errors = await parseGameLog(
      '2026-12-20 19:34:25.961: FileLoader: Could not find asset:assets/tilesets/../../decoration.tsx',
      'W:\\steam\\steamapps\\common\\Rusted Warfare\\lastrun.log',
    )
    expect(errors).toHaveLength(1)
    expect(errors[0].severity).toBe('error')
    expect(errors[0].displayPath).toBe('assets/tilesets/../../decoration.tsx')
    expect(errors[0].canJump).toBe(false)
  })

  it('拒绝跳转到项目目录外的文件', async () => {
    const root = await makeTempDir()
    const outside = await makeTempDir()
    try {
      const outsideFile = path.join(outside, 'bad.ini')
      await fs.writeFile(outsideFile, 'x')
      const errors = await parseGameLog(`ERROR ${outsideFile}:3 outside`, path.join(root, 'log.txt'), root)
      expect(errors[0].filePath).toBeNull()
      expect(errors[0].canJump).toBe(false)
    } finally {
      await fs.rm(root, { recursive: true, force: true })
      await fs.rm(outside, { recursive: true, force: true })
    }
  })

  it('同一条错误只保留一次', async () => {
    const errors = await parseGameLog('ERROR units/a.ini:2 bad\nERROR units/a.ini:2 bad', 'log.txt')
    expect(errors).toHaveLength(1)
  })

  it('同一次解析会缓存相同项目文件的路径检查', async () => {
    const root = await makeTempDir()
    try {
      const unit = path.join(root, 'units', 'a.ini')
      await fs.mkdir(path.dirname(unit), { recursive: true })
      await fs.writeFile(unit, '[core]\nname: a\n')
      const statSpy = vi.spyOn(fs, 'stat')
      await parseGameLog(
        'ERROR units/a.ini:2 first\nERROR units/a.ini:3 second',
        path.join(root, 'log.txt'),
        root,
      )
      const unitStatCalls = statSpy.mock.calls.filter(([file]) => String(file).toLowerCase() === unit.toLowerCase())
      expect(unitStatCalls).toHaveLength(1)
      statSpy.mockRestore()
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })
})
