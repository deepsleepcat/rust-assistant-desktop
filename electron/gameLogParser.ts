import fs from 'node:fs/promises'
import path from 'node:path'
import { isAnyPlatformAbsolute, isPathInside } from './paths'

export interface ParsedGameLogError {
  id: string
  severity: 'error' | 'warning' | 'unknown'
  message: string
  rawText: string
  filePath: string | null
  displayPath: string | null
  line: number | null
  column: number | null
  sourceLogPath: string
  canJump: boolean
}

const ERROR_RE = /\b(error|exception|fatal|crash|failed|failure|invalid)\b|\b(?:could not|cannot|unable to|not found|missing)\b|错误|异常|崩溃|失败|无法|严重/i
const WARNING_RE = /\bwarn(?:ing)?\b|警告/i
const PATH_RE = /((?:[a-zA-Z]:[\\/]|\.\.?[\\/]|(?:units|maps|mods|assets)[\\/])[^:\r\n,\])}]+?\.(?:ini|txt|template|tmx|tsx|png|jpg|jpeg|wav|ogg))(?:[:(](\d+)(?::(\d+))?\)?)?/i
const LINE_RE = /(?:line|行)\s*[:=]?\s*(\d+)(?:\s*[,;:]\s*(?:column|col|列)?\s*(\d+))?/i

function cleanPath(value: string): string {
  return value.trim().replace(/^['"]|['"]$/g, '').replace(/[),;]+$/, '')
}

function extractLocation(text: string): { rawPath: string; line: number | null; column: number | null } | null {
  const match = PATH_RE.exec(text)
  if (!match) return null
  const lineMatch = LINE_RE.exec(text)
  const inlineLine = match[2] ? Number(match[2]) : null
  const inlineColumn = match[3] ? Number(match[3]) : null
  return {
    rawPath: cleanPath(match[1]),
    line: inlineLine ?? (lineMatch ? Number(lineMatch[1]) : null),
    column: inlineColumn ?? (lineMatch?.[2] ? Number(lineMatch[2]) : null),
  }
}

function relativeCandidates(rawPath: string): string[] {
  const normalized = rawPath.replace(/\\/g, '/')
  const candidates = [rawPath, normalized]
  const unitIndex = normalized.search(/(?:^|\/)units\//i)
  if (unitIndex >= 0) candidates.push(normalized.slice(unitIndex + (normalized[unitIndex] === '/' ? 1 : 0)))
  const mapIndex = normalized.search(/(?:^|\/)maps\//i)
  if (mapIndex >= 0) candidates.push(normalized.slice(mapIndex + (normalized[mapIndex] === '/' ? 1 : 0)))
  return [...new Set(candidates)]
}

async function resolveProjectFile(rawPath: string, projectRoot?: string): Promise<string | null> {
  if (!projectRoot) return null
  const candidates = relativeCandidates(rawPath)
  for (const candidate of candidates) {
    const absolute = isAnyPlatformAbsolute(candidate) ? path.resolve(candidate) : path.resolve(projectRoot, candidate)
    if (!isPathInside(projectRoot, absolute)) continue
    try {
      const stat = await fs.stat(absolute)
      if (stat.isFile()) return absolute
    } catch {
      // 继续尝试下一个候选
    }
  }
  return null
}

function makeId(sourceLogPath: string, message: string, filePath: string | null, line: number | null): string {
  return [sourceLogPath, filePath ?? '', String(line ?? ''), message].join('|').toLowerCase()
}

/** 解析真实日志；只把明确包含错误/警告词的行列入结果，避免普通日志刷屏。 */
export async function parseGameLog(
  text: string,
  sourceLogPath: string,
  projectRoot?: string,
): Promise<ParsedGameLogError[]> {
  const lines = text.split(/\r?\n/)
  const result: ParsedGameLogError[] = []
  const seen = new Set<string>()
  const resolvedPaths = new Map<string, string | null>()
  for (let index = 0; index < lines.length; index++) {
    const lineText = lines[index].trim()
    if (!lineText) continue
    const isError = ERROR_RE.test(lineText)
    const isWarning = !isError && WARNING_RE.test(lineText)
    if (!isError && !isWarning) continue
    const contextLines = lines.slice(index, Math.min(lines.length, index + 3))
    const context = contextLines.join(' ')
    const location = extractLocation(context)
    let filePath: string | null = null
    if (location) {
      const cacheKey = location.rawPath.replace(/\\/g, '/').toLowerCase()
      if (resolvedPaths.has(cacheKey)) filePath = resolvedPaths.get(cacheKey) ?? null
      else {
        filePath = await resolveProjectFile(location.rawPath, projectRoot)
        resolvedPaths.set(cacheKey, filePath)
      }
    }
    const message = lineText.slice(0, 2000)
    const severity = isError ? 'error' : isWarning ? 'warning' : 'unknown'
    const id = makeId(sourceLogPath, message, filePath, location?.line ?? null)
    if (seen.has(id)) continue
    seen.add(id)
    result.push({
      id,
      severity,
      message,
      rawText: location ? contextLines.join('\n').trim() : lineText,
      filePath,
      displayPath: location?.rawPath ?? null,
      line: location?.line ?? null,
      column: location?.column ?? null,
      sourceLogPath,
      canJump: Boolean(filePath && location?.line && location.line > 0),
    })
  }
  return result
}
