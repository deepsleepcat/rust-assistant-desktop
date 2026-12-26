import fs from 'node:fs/promises'
import path from 'node:path'

export const MAX_GAME_LOG_BYTES = 8 * 1024 * 1024

export interface GameLogSnapshot {
  path: string
  exists: boolean
  readable: boolean
  mtimeMs: number
  size: number
}

export interface GameLogReadResult {
  text: string
  encoding: 'utf8' | 'gb18030' | 'windows-1252'
}

const LOG_FILE_NAMES = [
  'rustedWarfare.log',
  'Rusted Warfare.log',
  'rustedwarfare.log',
  'log.txt',
  'logs.txt',
  'latest.log',
  'lastrun.log',
  'crashes.txt',
  'debug.log',
]

function uniquePaths(paths: string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of paths) {
    if (!item) continue
    const full = path.resolve(item)
    const key = process.platform === 'win32' ? full.toLowerCase() : full
    if (seen.has(key)) continue
    seen.add(key)
    result.push(full)
  }
  return result
}

/** 只生成少量明确候选，不扫描用户目录或整个磁盘。 */
export function buildGameLogCandidates(gamePath: string): string[] {
  const roots = [gamePath, path.join(gamePath, 'logs'), path.join(gamePath, 'log')]
  const appData = process.env.APPDATA
  const localAppData = process.env.LOCALAPPDATA
  const userProfile = process.env.USERPROFILE
  for (const base of [appData, localAppData, userProfile]) {
    if (!base) continue
    roots.push(
      path.join(base, 'RustedWarfare'),
      path.join(base, 'Rusted Warfare'),
      path.join(base, 'rustedwarfare'),
    )
  }
  if (userProfile) {
    roots.push(path.join(userProfile, 'Documents', 'Rusted Warfare'))
    roots.push(path.join(userProfile, 'Documents', 'RustedWarfare'))
  }
  return uniquePaths(roots.flatMap((root) => LOG_FILE_NAMES.map((name) => path.join(root, name))))
}

export async function inspectGameLog(filePath: string): Promise<GameLogSnapshot> {
  try {
    const stat = await fs.stat(filePath)
    const isFile = stat.isFile()
    if (!isFile || stat.size > MAX_GAME_LOG_BYTES) {
      return { path: filePath, exists: isFile, readable: false, mtimeMs: stat.mtimeMs, size: stat.size }
    }
    try {
      await fs.access(filePath)
      return { path: filePath, exists: true, readable: true, mtimeMs: stat.mtimeMs, size: stat.size }
    } catch {
      return { path: filePath, exists: true, readable: false, mtimeMs: stat.mtimeMs, size: stat.size }
    }
  } catch {
    return { path: filePath, exists: false, readable: false, mtimeMs: 0, size: 0 }
  }
}

export async function inspectGameLogs(gamePath: string): Promise<GameLogSnapshot[]> {
  const candidates = buildGameLogCandidates(gamePath)
  return Promise.all(candidates.map(inspectGameLog))
}

export function snapshotMap(items: GameLogSnapshot[]): Map<string, GameLogSnapshot> {
  return new Map(items.map((item) => [item.path.toLowerCase(), item]))
}

export function selectGameLog(
  items: GameLogSnapshot[],
  before: Map<string, GameLogSnapshot>,
  currentPath?: string | null,
): { item: GameLogSnapshot; stale: boolean } | null {
  const readable = items.filter((item) => item.exists && item.readable)
  const changed = readable.filter((item) => {
    const previous = before.get(item.path.toLowerCase())
    return !previous || previous.mtimeMs !== item.mtimeMs || previous.size !== item.size
  })
  const sortRecent = (a: GameLogSnapshot, b: GameLogSnapshot) => b.mtimeMs - a.mtimeMs
  if (changed.length > 0) return { item: [...changed].sort(sortRecent)[0], stale: false }
  if (currentPath) {
    const current = readable.find((item) => item.path.toLowerCase() === currentPath.toLowerCase())
    if (current) return { item: current, stale: true }
  }
  const recent = [...readable].sort(sortRecent)[0]
  return recent ? { item: recent, stale: true } : null
}

function countReplacementCharacters(text: string): number {
  return [...text].filter((char) => char === '\uFFFD').length
}

export function decodeGameLog(buffer: Uint8Array): GameLogReadResult {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
    if (countReplacementCharacters(text) <= 2) return { text, encoding: 'utf8' }
  } catch {
    // 尝试 Windows 常见编码
  }
  for (const encoding of ['gb18030', 'windows-1252'] as const) {
    try {
      return { text: new TextDecoder(encoding).decode(buffer), encoding }
    } catch {
      // 当前 Node 没有该编码时继续下一个
    }
  }
  return { text: new TextDecoder().decode(buffer), encoding: 'utf8' }
}

export async function readGameLog(filePath: string): Promise<GameLogReadResult> {
  const stat = await fs.stat(filePath)
  if (!stat.isFile()) throw new Error('日志路径不是文件')
  if (stat.size > MAX_GAME_LOG_BYTES) throw new Error('日志文件过大，暂不读取')
  return decodeGameLog(await fs.readFile(filePath))
}
