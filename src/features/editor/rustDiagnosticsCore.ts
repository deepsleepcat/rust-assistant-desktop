/** Shared, renderer-free Rusted Warfare INI value diagnostics. */
import { findKeyValueSeparator, splitTopLevelConfigValue } from '../../services/configSyntax'

type ValueTypeInfo = { name: string; type: string; rule?: string; list?: string; describe?: string }

function classifyLine(line: string): { kind: 'comment' | 'section' | 'keyvalue' | 'plain'; key?: string; value?: string } {
  const trimmed = line.trim()
  if (trimmed.startsWith('#')) return { kind: 'comment' }
  if (/^\[[^\]]+\]\s*(?:#.*)?$/.test(trimmed)) return { kind: 'section' }
  const sep = findKeyValueSeparator(line)
  if (sep >= 0) {
    const key = line.slice(0, sep).trim()
    const value = line.slice(sep + 1).trim()
    if (key.length > 0) return { kind: 'keyvalue', key, value }
  }
  return { kind: 'plain' }
}

/** 规则描述「整行/键」而非「值」的类型：值校验时跳过，避免误报 */
const LINE_LEVEL_TYPES = new Set(['key', 'section', 'value', 'notes', 'define', 'prefixKey', 'code'])

/** 游戏内特殊常量：对这些常量一律放行（image/audio/path 等字段常见） */
const SPECIAL_CONSTANTS = new Set(['NONE', 'AUTO', 'SHARED'])

/** spawnUnits 参数白名单（引擎 ci.java:89-151 的 UnitList 参数；统一小写存储，匹配大小写不敏感） */
const SPAWN_UNITS_PARAMS = new Set([
  'neutralteam', 'settoteamoflastattacker', 'aggressiveteam', 'spawnchance', 'maxspawnlimit', 'techlevel',
  'gridalign', 'skipifoverlapping', 'falling', 'transportedunitstotransfer', 'alwaysstartdiratzero',
  'alwaystartdiratzero', 'offsetx', 'offsety', 'offsetrandomxy', 'offsetrandomx', 'offsetrandomy',
  'offsetheight', 'offsetrandomdir', 'offsetdir', 'addresources', 'spawnsource', 'copywaypointsfrom',
  'damagingborder', 'zonemarker',
])

/** spawnUnits 参数的中文显示名回译；值部分保持原文，避免误改表达式或资源语法。 */
const SPAWN_UNITS_PARAM_ALIASES: Record<string, string> = {
  '中立阵营': 'neutralTeam',
  '设为最后攻击者的阵营': 'setToTeamOfLastAttacker',
  '攻击性阵营': 'aggressiveTeam',
  '效果产生几率': 'spawnChance',
  '生成概率': 'spawnChance',
  '产生几率': 'spawnChance',
  '最大生成上限': 'maxSpawnLimit',
  '技术等级': 'techLevel',
  '网格对齐': 'gridAlign',
  '重叠时跳过': 'skipIfOverlapping',
  '偏移X': 'offsetX',
  '水平偏移': 'offsetX',
  'Y偏移': 'offsetY',
  '垂直偏移': 'offsetY',
  '随机X偏移': 'offsetRandomX',
  '随机 X 偏移': 'offsetRandomX',
  '随机Y偏移': 'offsetRandomY',
  '随机 Y 偏移': 'offsetRandomY',
  '随机XY偏移': 'offsetRandomXY',
  '随机 XY 偏移': 'offsetRandomXY',
  '高度偏移': 'offsetHeight',
  '方向偏移': 'offsetDir',
  '随机方向偏移': 'offsetRandomDir',
  '资源': 'addResources',
  '产生来源': 'spawnSource',
  '复制路径点': 'copyWaypointsFrom',
  '伤害边界': 'damagingBorder',
  '区域标记': 'zoneMarker',
}

function normalizeSpawnUnitsParamName(name: string): string {
  const trimmed = name.trim()
  return SPAWN_UNITS_PARAM_ALIASES[trimmed] ?? trimmed
}

/** 按顶层逗号分段；括号内逗号不算分隔。 */
const splitTopLevel = splitTopLevelConfigValue

/**
 * spawnUnits 值结构校验（引擎 ci.java:55-80）：
 * 「单位名[*数量][(参数=值,...)]」逗号分段（括号内逗号不算分隔），
 * 参数名必须在白名单且值非空。
 * 单位名本身任意（项目内是否存在由 checkRiskyUnitReferenceSemantics 检查）。
 */
function validateSpawnUnits(value: string): string | null {
  const v = value.trim()
  if (!v) return null
  for (const raw of splitTopLevel(v)) {
    const seg = raw.trim()
    if (!seg) continue
    const open = seg.indexOf('(')
    if (open === -1) {
      // 无参数：允许 单位名 或 单位名*数量
      if (!/^[^,()]+(?:\*\d+)?$/.test(seg)) return 'spawnUnits 值应为「单位名」或「单位名*数量」'
      continue
    }
    if (!seg.endsWith(')')) return 'spawnUnits 参数段应以 ) 结尾'
    const head = seg.slice(0, open)
    if (!/^[^,()]+(?:\*\d+)?$/.test(head)) return 'spawnUnits 单位名段格式不正确'
    const params = seg.slice(open + 1, -1)
    if (!params.trim()) return 'spawnUnits 参数段不能为空'
    for (const partRaw of splitTopLevel(params)) {
      const part = partRaw.trim()
      if (!part) continue
      const eq = part.indexOf('=')
      if (eq <= 0) return `spawnUnits 参数「${part}」缺少 = 分隔`
      const rawName = part.slice(0, eq).trim()
      const name = normalizeSpawnUnitsParamName(rawName)
      const val = part.slice(eq + 1).trim()
      if (!SPAWN_UNITS_PARAMS.has(name.toLowerCase())) return `spawnUnits 参数「${rawName}」未知`
      if (!val) return `spawnUnits 参数「${rawName}」缺少值`
    }
  }
  return null
}

/**
 * 枚举类类型校验（rule 为空但 list 非空，如 autoTriggerOnEvent/drawType）：
 * 值 = 「成员[(参数)]」逗号分隔列表（引擎按括号感知逗号分段，如
 * autoTriggerOnEvent: created,teamChanged 多事件合法；newMessage(withTag="a,b")
 * 参数段内逗号不算分隔）——每段的基础名必须命中 list 的基础名（忽略大小写；
 * list 条目自身可带参数示例，如 queueItemAdded(withActionTag="#")，比较时剥掉；
 * list 为逗号分隔字符串或数组，两形态兼容）。
 * 返回 null 表示合法；否则返回错误消息。
 */
function isFiniteEnumList(list: string[] | string, rule?: string): boolean {
  const items = typeof list === 'string' ? splitTopLevel(list) : list
  if (items.length === 0 || items.some((item) => item.trim().startsWith('@'))) return false
  if (!rule?.trim()) return true
  // 只有纯字面量 alternation 才与 list 形成同一枚举约束；路径/通配规则
  // （.+\.png、if.* 等）仍由 rule 校验，不能被 list 截断。
  return rule.split('|').every((part) => /^[A-Za-z0-9_:-]+$/.test(part.trim()))
}

function validateEnumList(value: string, list: string[] | string, key: string, type: string): string | null {
  const items = typeof list === 'string' ? splitTopLevel(list) : list
  // 每条目取括号前的基础名（示例参数不影响枚举成员判定）
  const listLower = new Set(
    items.map((s) => {
      const t = s.trim()
      const open = t.indexOf('(')
      return (open > 0 && t.endsWith(')') ? t.slice(0, open) : t).trim().toLowerCase()
    }).filter(Boolean),
  )
  const v = value.trim()
  // 引擎枚举列表值支持逗号分隔多成员（ag.java:2513 括号感知分段），逐段校验
  for (const raw of splitTopLevel(v)) {
    const seg = raw.trim()
    if (!seg) continue
    // 剥括号参数段（引擎枚举值支持 成员(参数) 形式，如 newMessage(withTag="x")）
    const open = seg.indexOf('(')
    const base = (open > 0 && seg.endsWith(')') ? seg.slice(0, open) : seg).trim().toLowerCase()
    if (!listLower.has(base)) {
      const expect = items.join('、')
      return `「${key}」的值「${value}」不符合类型 ${type}（期望：${expect}）`
    }
  }
  return null
}

/** Rusted Warfare 将值中的 # 视为普通内容；只有整行以 # 开头才是注释。 */
export function stripInlineComment(value: string): string {
  return value.trim()
}

/** 检查单个 key:value 值是否合法（纯函数，供测试）。返回 null 表示合法或无需检查。 */
export function validateValue(
  key: string,
  value: string,
  data: {
    findCode: (k: string) => { type: string } | undefined
    findType: (t: string) => ValueTypeInfo | undefined
    zhToEn?: (k: string) => string | undefined
    /** 枚举值中文→英文回译；可传当前 list 供 any/X 等歧义值消歧 */
    valueZhToEn?: (v: string, list?: string | string[]) => string | undefined
  },
): string | null {
  const trimmed = stripInlineComment(value)
  if (!trimmed) return null

  // 引擎多行字符串起始行（""" 语法，ae.java:879-901）：整行放行
  if (trimmed.startsWith('"""')) return null

  // 变量引用/表达式：值内任意位置出现 ${...} 即放行
  // （如 alpha: 0.3+cos( ${timer_2s} * 360) * 0.2 这类表达式）
  if (trimmed.includes('${')) return null
  // 游戏特殊常量放行
  if (SPECIAL_CONSTANTS.has(trimmed)) return null

  // 中文模式：键可能是中文译名或分段翻译的宏字段（如「名称」「建造自_1_名称」），
  // 整串回译失败时按 _ 分段回译再查表
  let code = data.findCode(key)
  if (!code && data.zhToEn) {
    const en = data.zhToEn(key) ?? (key.includes('_')
      ? key.split('_').map((segment) => data.zhToEn?.(segment) ?? segment).join('_')
      : undefined)
    if (en) code = data.findCode(en)
  }
  if (!code) return null // 键不在代码表 → 用户自定义字段，不检查

  // 多值 type（'float,logicBoolean' 等）：各段类型是 OR 语义——任一类型的规则命中即放行。
  // （第 6 轮修复：此前逗号分段匹配只取第一个段，导致 float 规则误报动态逻辑字段）
  const types = code.type.split(',').map((t) => t.trim()).filter(Boolean)
  const vts = types.map((t) => data.findType(t)).filter((v): v is ValueTypeInfo => v !== undefined)
  if (vts.length === 0) return null
  // 规则描述整行/键（如 key: '^[^#:]+:'），不是值格式 → 跳过
  if (types.some((t) => LINE_LEVEL_TYPES.has(t))) return null

  // 表达式形态放行：布尔/逻辑字段与数值字段（引擎大量字段用 LogicBooleanLoader
  // 读取，支持 self./memory./global. 变量引用、括号表达式、纯算术（1/2、1/5-0.01）、
  // 函数调用；中文显示层 if→如果（词典逐词翻译），注意 JS \b 对中文不成立，
  // 必须用 (?:\s|$) 判定词界）
  const expressionLike =
    trimmed.includes('self.') ||
    trimmed.includes('memory.') ||
    trimmed.includes('global.') ||
    trimmed.includes('CUSTOM:') ||
    /^(?:if\b|如果(?:\s|$))/i.test(trimmed) ||
    /^(?:和|或者|非)(?:\s|$)/.test(trimmed) ||
    /[()]/.test(trimmed) ||
    (/[/*%]/.test(trimmed) && /^[\d\s+\-*/%().]+$/.test(trimmed))
  if (
    types.some((t) => t === 'boolean' || t === 'logicBoolean' || t === 'int' || t === 'float') &&
    expressionLike
  ) return null

  // 任一类型规则命中即合法
  let hasConstrainingRule = false
  for (const vt of vts) {
    if (vts.some((x) => x.type === 'spawnUnits') && !vt.rule && vt.list) {
      const err = validateSpawnUnits(trimmed)
      if (err) return `「${key}」的值「${trimmed}」不符合类型 ${code.type}（${err}）`
      return null
    }

    // 所有带 list 的值类型都先做字段受限的中文枚举回译，包括 addWaypoint_type
    // 这类同时声明 rule 和 list 的类型。只替换括号前的基础名，参数原文保留。
    if (vt.list && isFiniteEnumList(vt.list, vt.rule)) {
      const enumValue = splitTopLevel(trimmed).map((raw) => {
        const segment = raw.trim()
        const open = segment.indexOf('(')
        const base = (open >= 0 ? segment.slice(0, open) : segment).trim()
        const translated = data.valueZhToEn?.(base, vt.list)
        return translated ? `${translated}${open >= 0 ? segment.slice(open) : ''}` : segment
      }).join(',')
      const enumErr = validateEnumList(enumValue, vt.list, key, code.type)
      if (!enumErr) return null
      // list 是枚举约束时，错误应由 list 给出完整候选；不能继续让英文 rule
      // 把中文别名误判成无效值。
      if (!vt.rule) return enumErr
    }

    if (!vt?.rule) continue
    hasConstrainingRule = true
    const rule = vt.rule.trim()
    // 无实际约束的规则（匹配任意内容）跳过
    if (rule === '.' || rule === '.+' || rule === '.*') return null

    let re: RegExp
    let reCI: RegExp | null = null
    try {
      // 完整匹配语义：整体包一层非捕获组
      re = new RegExp(`^(?:${rule})$`)
      // 大小写不敏感回退（如 displayType: Upgrade 匹配规则里的 upgrade）
      reCI = new RegExp(`^(?:${rule})$`, 'i')
    } catch {
      continue // 规则本身无法编译 → 尝试下一个类型
    }

    // 候选值：原文 + 中文回译（是/真 → true，非/假 → false）
    const candidates = [trimmed]
    if (data.zhToEn) {
      const en = data.zhToEn(trimmed)
      if (en && en !== trimmed) candidates.push(en.trim())
    }
    if (candidates.some((c) => re.test(c) || (reCI?.test(c) ?? false))) return null

    // 逗号/竖线分隔的多值列表（如 explodeEffect: a, CUSTOM:b；price: 500|100）：
    // 引擎列表读取器按逗号或竖线分段（d.b.a: str.split(",|\\|")），
    // 任一元素合法即放行
    if (/[,|，]/.test(trimmed)) {
      const parts = splitTopLevelConfigValue(trimmed).flatMap((part) => part.split('|')).map((s) => s.trim()).filter(Boolean)
      if (parts.length > 1 && parts.some((p) => re.test(p) || (reCI?.test(p) ?? false))) return null
    }
  }

  // 值类型都没有实际约束规则（rule 空且 list 空，如 string/effect 等）→ 放行
  if (!hasConstrainingRule) return null

  const vt = vts[0]
  const expect = vt?.describe ? `（期望：${vt.describe}）` : ''
  return `「${key}」的值「${trimmed}」不符合类型 ${code.type}${expect}`
}

/** 计算整篇文档的诊断（纯函数，供测试） */
export function lintIniText(
  content: string,
  data: {
    findCode: (k: string) => { type: string } | undefined
    findType: (t: string) => ValueTypeInfo | undefined
    zhToEn?: (k: string) => string | undefined
    valueZhToEn?: (v: string, list?: string | string[]) => string | undefined
  },
): Array<{ from: number; to: number; message: string; severity: 'error' | 'warning' }> {
  const diagnostics: Array<{ from: number; to: number; message: string; severity: 'error' | 'warning' }> = []
  const lines = content.split('\n')
  let lineStart = 0
  // 单趟遍历维护「当前节」：每行向上重扫是 O(n²)，万行级文件会明显卡顿
  let section = ''
  // 引擎多行字符串（""" 语法，ae.java:879-901）状态：串内行是值的一部分，
  // 不参与节/键值解析（否则描述文本里的「key: value」会被误报）
  let inString = false
  const sectionRe = /^\s*\[(.+?)\]\s*(?:#.*)?$/
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const trimmedLine = line.trim()
    if (inString) {
      // 串内：任何行（含 # 注释行——引擎串内照样扫描闭合符）出现 """ 即闭合
      if (((trimmedLine.match(/"""/g) ?? []).length % 2) === 1) inString = false
      lineStart += line.length + 1
      continue
    }
    // 非注释行出现 """ 即进入多行字符串（引擎：注释行整行跳过，不触发）。
    // 同一行开闭（key: """text"""）不算进入多行串——第二个 """ 即闭合符
    const tripleQuoteCount = (trimmedLine.match(/"""/g) ?? []).length
    if (!trimmedLine.startsWith('#') && tripleQuoteCount > 0) {
      if (tripleQuoteCount % 2 === 1) inString = true
      lineStart += line.length + 1
      continue
    }
    const classified = classifyLine(line)
    const sectionMatch = sectionRe.exec(line)
    if (sectionMatch) section = sectionMatch[1]
    const currentSection = section

    if (classified.kind === 'keyvalue' && classified.key && classified.value !== undefined) {
      // 节外代码：不在任何节内的键值行 → 警告
      if (!currentSection) {
        diagnostics.push({
          from: lineStart,
          to: lineStart + line.length,
          message: '此键值行不在任何 [节] 内，游戏会忽略它',
          severity: 'warning',
        })
      }
      // 值合法性
      const err = validateValue(classified.key, classified.value, data)
      if (err) {
        // 定位值起始，与 classifyLine 的 ASCII/中文冒号和等号判定一致。
        const sep = findKeyValueSeparator(line)
        const from = lineStart + sep + 1
        diagnostics.push({ from, to: lineStart + line.length, message: err, severity: 'error' })
      }
    }
    lineStart += line.length + 1
  }
  return diagnostics
}
