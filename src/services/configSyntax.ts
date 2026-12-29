/** Rusted Warfare 配置语法中输入法标点的统一处理。 */

/** 键值分隔符：游戏接受 ASCII 冒号/等号；编辑器额外兼容中文全角冒号。 */
export const KEY_VALUE_RE = /^(\s*)([^:=：]*?)(\s*)([:=：])(.*?)$/
export function isKeyValueSeparator(char: string): boolean {
  return char === ':' || char === '=' || char === '：'
}

/** 返回行内第一个键值分隔符位置；不存在时返回 -1。 */
export function findKeyValueSeparator(line: string): number {
  for (let i = 0; i < line.length; i++) {
    if (isKeyValueSeparator(line[i])) return i
  }
  return -1
}

/** 游戏只把整行首个非空白字符为 # 的行当注释；值内 # 始终属于值。 */
export function findConfigCommentStart(line: string): number {
  const trimmed = line.trimStart()
  return trimmed.startsWith('#') ? line.length - trimmed.length : -1
}

export interface ConfigEntry {
  key: string
  value: string
  line: number
  from: number
  to: number
  valueFrom: number
  section: string | undefined
  multiline: boolean
}

export interface ConfigSection {
  name: string
  lower: string
  startLine: number
  endLine: number
  kvs: ConfigEntry[]
}

export interface ConfigIni {
  lines: string[]
  sections: ConfigSection[]
  keyValues: ConfigEntry[]
  unclosedMultiline?: { line: number; from: number; to: number }
}

export const UNCLOSED_MULTILINE_MESSAGE = '多行字符串缺少结尾的 """'

export function parseConfigIni(
  content: string,
  onMultilineDeclaration?: (entry: Pick<ConfigEntry, 'section' | 'key' | 'line'>) => void,
): ConfigIni {
  const lines = content.split(/\r\n|\r|\n/)
  const sections: ConfigSection[] = []
  const keyValues: ConfigEntry[] = []
  let current: ConfigSection | undefined
  let offset = 0
  let pending: { line: number; from: number; to: number } | undefined
  for (const [i, raw] of lines.entries()) {
    const from = offset
    const to = from + raw.length
    offset = to + (content.startsWith('\r\n', to) ? 2 : 1)
    const bom = Number(raw.startsWith('\ufeff'))
    const text = raw.slice(bom)
    if (!pending && findConfigCommentStart(text) >= 0) continue
    const triple = text.indexOf('"""')
    const multiline = pending !== undefined || triple >= 0
    const entryLine = i + 1
    const entryFrom = from
    if (multiline) {
      const parts = text.split('"""')
      const odd = parts.length % 2 === 0
      const wasOpen = pending !== undefined
      if (!wasOpen && onMultilineDeclaration) {
        const separator = findKeyValueSeparator(text.slice(0, triple))
        const key = separator < 0 ? '' : text.slice(0, separator).trim()
        if (key) onMultilineDeclaration({ section: current?.name, key, line: entryLine })
      }
      pending ??= { line: i + 1, from: from + bom + triple, to: from + bom + triple + 3 }
      if (odd !== wasOpen) continue
      pending = undefined
      // 多行字符串是自由文本，不作为可校验/可索引的键值项暴露给调用方。
      // 同行闭合和跨行闭合都在这里跳过，避免字符串内容被语义检查当成配置。
      continue
    }
    const section = /^\s*\[([^\]]*)\]\s*$/.exec(text)
    if (section) {
      if (current) current.endLine = entryLine
      const name = section[1].trim()
      current = { name, lower: name.toLowerCase(), startLine: entryLine, endLine: lines.length + 1, kvs: [] }
      sections.push(current)
      continue
    }
    const separator = findKeyValueSeparator(text)
    if (separator < 0) continue
    const key = text.slice(0, separator).trim()
    if (!key) continue
    const value = text.slice(separator + 1)
    const entry: ConfigEntry = {
      key, value: multiline ? value : value.trim(), line: entryLine, from: entryFrom, to,
      valueFrom: entryFrom + bom + separator + 1, section: current?.name, multiline,
    }
    current?.kvs.push(entry)
    keyValues.push(entry)
  }
  const unclosedMultiline = pending && { line: pending.line, from: pending.from, to: pending.to }
  return { lines, sections, keyValues, unclosedMultiline }
}

export function configSetting(sections: readonly ConfigSection[], name: string, key: string): ConfigEntry | undefined {
  for (let i = sections.length - 1; i >= 0; i--) {
    const section = sections[i]
    if (section.lower !== name && !(name === 'core' && section.lower === '核心')) continue
    for (let j = section.kvs.length - 1; j >= 0; j--) {
      if (section.kvs[j].key.toLowerCase() === key.toLowerCase()) return section.kvs[j]
    }
  }
}

export function isConfigTrue(value: string | undefined): boolean {
  return /^(?:true|1)$/i.test(value ?? '')
}

/** 按顶层逗号分段；括号内逗号（包括中文逗号）属于参数内容。 */
export function splitTopLevelConfigValue(value: string): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < value.length; i++) {
    const char = value[i]
    if (char === '(') depth++
    else if (char === ')') depth = Math.max(0, depth - 1)
    else if ((char === ',' || char === '，') && depth === 0) {
      parts.push(value.slice(start, i))
      start = i + 1
    }
  }
  parts.push(value.slice(start))
  return parts
}

/** 保存到游戏文件时只规范化全角键值冒号，保留自由文本中的全角逗号。 */
export function normalizeKeyValueSeparators(text: string): string {
  let inMultiline = false
  return text.split(/(\r?\n)/).map((part) => {
    if (part === '\n' || part === '\r\n') return part
    const tripleCount = (part.match(/"""/g) ?? []).length
    if (inMultiline) {
      if (tripleCount % 2 === 1) inMultiline = false
      return part
    }
    const trimmed = part.trimStart()
    const skip = trimmed.startsWith('#') || trimmed.startsWith('[')
    const match = skip ? null : KEY_VALUE_RE.exec(part)
    const normalized = match && match[4] === '：' ? `${match[1]}${match[2]}${match[3]}:${match[5]}` : part
    if (tripleCount % 2 === 1) inMultiline = true
    return normalized
  }).join('')
}
