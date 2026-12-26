/**
 * 设置：默认值与清洗逻辑。所有外部输入（本地存储、界面操作）都必须先经过清洗，
 * 防止损坏的数据进入应用。
 */
import type { AppSettings, BackgroundKind, EditorColorKey, EditorColors, FileSort, ThemeMode, WorkbenchLayoutSettings } from '../types/domain'
import type { AiProviderType } from '../types/ai'
import { DEFAULT_COMMUNITY_ENDPOINT } from '../services/communityApi'
import { defaultSemanticCheckerConfig, sanitizeCheckerConfig } from '../features/editor/semanticChecks/registry'
import { INNER_RATIO_MAX, INNER_RATIO_MIN, WORKBENCH_CONSTRAINTS } from './layout'
import { sanitizeShortcuts } from './shortcuts'

export const FONT_OPTIONS = [
  { label: '鸿蒙字体（HarmonyOS Sans）', value: 'harmony' },
  { label: '系统默认', value: 'system' },
  { label: '等宽字体（Cascadia Code）', value: 'mono' },
  { label: '楷体', value: 'kaiti' },
] as const

// 同时作为设置控件、清洗白名单与编辑器 CSS 变量映射的唯一来源。
export const EDITOR_COLOR_OPTIONS = [
  { key: 'text', label: '正文', cssVariable: '--cm-text', themeVariable: '--text-primary' },
  { key: 'label', label: '中文标签', cssVariable: '--cm-label', themeVariable: '--text-primary' },
  { key: 'comment', label: '注释', cssVariable: '--cm-comment', themeVariable: '--cm-comment' },
  { key: 'section', label: '节名', cssVariable: '--cm-section', themeVariable: '--cm-section' },
  { key: 'key', label: '普通键', cssVariable: '--cm-key', themeVariable: '--cm-key' },
  { key: 'animation', label: '动画键', cssVariable: '--cm-anim', themeVariable: '--cm-anim' },
  { key: 'graphic', label: '图像键', cssVariable: '--cm-graphic', themeVariable: '--cm-graphic' },
] as const satisfies ReadonlyArray<{ key: EditorColorKey; label: string; cssVariable: string; themeVariable: string }>

/** 文件树排序方式 */
export const FILE_SORTS: FileSort[] = ['name', 'type', 'size', 'mtime']

/** 鼠标特效颜色预设：默认黑（贴合黑白主题）+ 樱花粉 + 浅海蓝，另支持自定义 */
export const CURSOR_EFFECT_COLORS = [
  { label: '黑色', value: '#000000' },
  { label: '樱花粉', value: '#FFB7C5' },
  { label: '浅海蓝', value: '#A5D8F3' },
] as const

export const DEFAULT_LAYOUT: WorkbenchLayoutSettings = {
  rightARatio: 0.38,
  rightACollapsed: false,
  leftCollapsed: false,
  rightCollapsed: false,
  outlineHeight: 180,
  // 大纲默认收起（与 M29 前的行为一致：点「大纲」按钮才展开）
  outlineCollapsed: true,
}

export const DEFAULT_SETTINGS: AppSettings = {
  keyboardShortcuts: {},
  // 白色 Google Material 是默认主视觉；深色 / 跟随系统为可选主题
  theme: 'light',
  background: {
    kind: 'none',
    color: '#e8f0fe',
    // 与背景设置里唯一的渐变预设「纸张」一致（旧默认是 Google 四色渐变，已废弃）
    gradient: 'linear-gradient(135deg, #ffffff 0%, #f1f1f1 100%)',
    imagePath: null,
    imageCrop: { x: 50, y: 50, zoom: 1 },
    opacity: 55,
    blur: 12,
  },
  fontFamily: 'harmony',
  fontSize: 14,
  editorColors: {},
  translateMode: true,
  leftWidth: 280,
  rightWidth: 430,
  layout: DEFAULT_LAYOUT,
  showHiddenFiles: false,
  /** M8：文件树排序方式（名称/类型/大小/修改时间；文件夹始终优先） */
  fileSort: 'name',
  cursorEffect: false,
  cursorEffectIntensity: 1,
  cursorEffectColor: '#000000',
  /** M8：铁锈战争安装目录（用户手动配置；自动检测作为兜底） */
  gamePath: '',
  gameAutoCollect: true,
  gameVoiceAdvisorEnabled: true,
  /** M10：语义检查器开关（默认全部开启） */
  semanticCheckers: defaultSemanticCheckerConfig(),
  /** M11：当前项目目标游戏版本（空 = 跟随最新） */
  targetGameVersion: '',
  /** M12：上次运行前检查结果（at=0 表示从未检查过） */
  gameLastCheck: { at: 0, ok: true, message: '' },
  /** M18：知识包数据源（默认未配置——官方数据仓库就绪后在此填写；可加镜像） */
  knowledgeSourceUrl: '',
  knowledgeSources: [],
  /** 鼠标指针引导：'' = 从未提示（新版本第一次进入代码区时提示一次） */
  pointerHintVersion: '',
  ai: {
    provider: 'deepseek',
    // Key 本体存主进程 safeStorage；旧配置里的 deepseekApiKey 字段在清洗时被丢弃
    deepseekKeyConfigured: false,
    deepseekModel: 'deepseek-v4-flash',
    communityEndpoint: DEFAULT_COMMUNITY_ENDPOINT,
    communityModel: '',
  },
}

const AI_PROVIDERS: AiProviderType[] = ['deepseek', 'community']

const BACKGROUND_KINDS: BackgroundKind[] = ['none', 'color', 'gradient', 'image']

const THEME_MODES: ThemeMode[] = ['light', 'dark', 'system']

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, value))
}

export function sanitizeSettings(input: unknown): AppSettings {
  const raw = (input && typeof input === 'object' ? input : {}) as Partial<AppSettings>
  const bgRaw = (raw.background && typeof raw.background === 'object' ? raw.background : {}) as Partial<AppSettings['background']>

  return {
    keyboardShortcuts: sanitizeShortcuts(raw.keyboardShortcuts),
    theme: THEME_MODES.includes(raw.theme as ThemeMode) ? (raw.theme as ThemeMode) : DEFAULT_SETTINGS.theme,
    background: {
      kind: BACKGROUND_KINDS.includes(bgRaw.kind as BackgroundKind) ? (bgRaw.kind as BackgroundKind) : DEFAULT_SETTINGS.background.kind,
      color: typeof bgRaw.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(bgRaw.color) ? bgRaw.color : DEFAULT_SETTINGS.background.color,
      gradient: typeof bgRaw.gradient === 'string' ? bgRaw.gradient : DEFAULT_SETTINGS.background.gradient,
      imagePath: typeof bgRaw.imagePath === 'string' ? bgRaw.imagePath : null,
      imageCrop: {
        x: typeof bgRaw.imageCrop?.x === 'number' && Number.isFinite(bgRaw.imageCrop.x) ? clamp(bgRaw.imageCrop.x, 0, 100) : 50,
        y: typeof bgRaw.imageCrop?.y === 'number' && Number.isFinite(bgRaw.imageCrop.y) ? clamp(bgRaw.imageCrop.y, 0, 100) : 50,
        zoom: typeof bgRaw.imageCrop?.zoom === 'number' && Number.isFinite(bgRaw.imageCrop.zoom) ? clamp(bgRaw.imageCrop.zoom, 1, 4) : 1,
      },
      opacity: clamp(typeof bgRaw.opacity === 'number' ? bgRaw.opacity : DEFAULT_SETTINGS.background.opacity, 0, 100),
      blur: clamp(typeof bgRaw.blur === 'number' ? bgRaw.blur : DEFAULT_SETTINGS.background.blur, 0, 40),
    },
    fontFamily: FONT_OPTIONS.some((f) => f.value === raw.fontFamily) ? (raw.fontFamily as string) : DEFAULT_SETTINGS.fontFamily,
    fontSize: clamp(typeof raw.fontSize === 'number' ? raw.fontSize : DEFAULT_SETTINGS.fontSize, 12, 20),
    editorColors: sanitizeEditorColors(raw.editorColors),
    translateMode: typeof raw.translateMode === 'boolean' ? raw.translateMode : DEFAULT_SETTINGS.translateMode,
    leftWidth: clamp(typeof raw.leftWidth === 'number' ? raw.leftWidth : DEFAULT_SETTINGS.leftWidth, WORKBENCH_CONSTRAINTS.minLeft, WORKBENCH_CONSTRAINTS.maxLeft),
    rightWidth: clamp(typeof raw.rightWidth === 'number' ? raw.rightWidth : DEFAULT_SETTINGS.rightWidth, WORKBENCH_CONSTRAINTS.minRight, WORKBENCH_CONSTRAINTS.maxRight),
    layout: sanitizeLayout(raw.layout),
    showHiddenFiles: typeof raw.showHiddenFiles === 'boolean' ? raw.showHiddenFiles : DEFAULT_SETTINGS.showHiddenFiles,
    fileSort: FILE_SORTS.includes(raw.fileSort as FileSort) ? (raw.fileSort as FileSort) : DEFAULT_SETTINGS.fileSort,
    cursorEffect: typeof raw.cursorEffect === 'boolean' ? raw.cursorEffect : DEFAULT_SETTINGS.cursorEffect,
    cursorEffectIntensity: clamp(
      typeof raw.cursorEffectIntensity === 'number' ? raw.cursorEffectIntensity : DEFAULT_SETTINGS.cursorEffectIntensity,
      1,
      3,
    ),
    cursorEffectColor:
      typeof raw.cursorEffectColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(raw.cursorEffectColor)
        ? raw.cursorEffectColor
        : DEFAULT_SETTINGS.cursorEffectColor,
    gamePath: typeof raw.gamePath === 'string' ? raw.gamePath.trim() : DEFAULT_SETTINGS.gamePath,
    gameAutoCollect: typeof raw.gameAutoCollect === 'boolean' ? raw.gameAutoCollect : DEFAULT_SETTINGS.gameAutoCollect,
    gameVoiceAdvisorEnabled: typeof raw.gameVoiceAdvisorEnabled === 'boolean' ? raw.gameVoiceAdvisorEnabled : DEFAULT_SETTINGS.gameVoiceAdvisorEnabled,
    semanticCheckers: sanitizeCheckerConfig(raw.semanticCheckers),
    targetGameVersion: typeof raw.targetGameVersion === 'string' ? raw.targetGameVersion.trim() : DEFAULT_SETTINGS.targetGameVersion,
    gameLastCheck: sanitizeLastCheck(raw.gameLastCheck),
    knowledgeSourceUrl:
      typeof raw.knowledgeSourceUrl === 'string' && /^https?:\/\//i.test(raw.knowledgeSourceUrl.trim())
        ? raw.knowledgeSourceUrl.trim().slice(0, 500)
        : DEFAULT_SETTINGS.knowledgeSourceUrl,
    knowledgeSources: sanitizeSources(raw.knowledgeSources),
    pointerHintVersion: sanitizeVersionTag(raw.pointerHintVersion),
    ai: sanitizeAi(raw.ai),
  }
}

/** 版本号标记清洗：只接受短字符串（超长/非字符串回退 ''，避免脏值让引导永远不再出现） */
function sanitizeVersionTag(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const value = raw.trim()
  return value.length > 0 && value.length <= 32 ? value : ''
}

function sanitizeEditorColors(raw: unknown): EditorColors {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const input = raw as Record<string, unknown>
  const colors: EditorColors = {}
  for (const { key } of EDITOR_COLOR_OPTIONS) {
    const value = Object.prototype.hasOwnProperty.call(input, key) ? input[key] : undefined
    if (typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value)) colors[key] = value
  }
  return colors
}

/** M29 工作区布局清洗：比例夹紧（与布局纯函数同界）、布尔字段必须是布尔，损坏数据回退默认 */
function sanitizeLayout(raw: unknown): WorkbenchLayoutSettings {
  const input = (raw && typeof raw === 'object' ? raw : {}) as Partial<WorkbenchLayoutSettings>
  return {
    rightARatio: clamp(typeof input.rightARatio === 'number' ? input.rightARatio : DEFAULT_LAYOUT.rightARatio, INNER_RATIO_MIN, INNER_RATIO_MAX),
    rightACollapsed: typeof input.rightACollapsed === 'boolean' ? input.rightACollapsed : DEFAULT_LAYOUT.rightACollapsed,
    leftCollapsed: typeof input.leftCollapsed === 'boolean' ? input.leftCollapsed : DEFAULT_LAYOUT.leftCollapsed,
    rightCollapsed: typeof input.rightCollapsed === 'boolean' ? input.rightCollapsed : DEFAULT_LAYOUT.rightCollapsed,
    outlineHeight: clamp(typeof input.outlineHeight === 'number' ? input.outlineHeight : DEFAULT_LAYOUT.outlineHeight, 80, 560),
    outlineCollapsed: typeof input.outlineCollapsed === 'boolean' ? input.outlineCollapsed : DEFAULT_LAYOUT.outlineCollapsed,
  }
}

/** 镜像源列表清洗：只保留 http/https、去重、限 10 个、单个限 500 字符 */
function sanitizeSources(input: unknown): string[] {
  if (!Array.isArray(input)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of input) {
    if (typeof item !== 'string') continue
    const url = item.trim()
    if (!/^https?:\/\//i.test(url)) continue
    if (url.length > 500) continue
    if (seen.has(url)) continue
    seen.add(url)
    out.push(url)
    if (out.length >= 10) break
  }
  return out
}

/** AI 设置清洗：兼容旧配置，保证字段完整。旧版明文 deepseekApiKey 字段在这里被
 * 静默丢弃（Key 由主进程启动时迁入 safeStorage，渲染层从此不再持有明文） */
function sanitizeAi(raw: unknown): AppSettings['ai'] {
  const input = (raw && typeof raw === 'object' ? raw : {}) as Partial<AppSettings['ai']>
  return {
    provider: AI_PROVIDERS.includes(input.provider as AiProviderType) ? (input.provider as AiProviderType) : DEFAULT_SETTINGS.ai.provider,
    deepseekKeyConfigured: input.deepseekKeyConfigured === true,
    deepseekModel: typeof input.deepseekModel === 'string' && input.deepseekModel ? migrateModel(input.deepseekModel) : DEFAULT_SETTINGS.ai.deepseekModel,
    communityEndpoint: DEFAULT_COMMUNITY_ENDPOINT,
    communityModel: typeof input.communityModel === 'string' ? input.communityModel.trim().slice(0, 120) : '',
  }
}

/** 旧模型名迁移到 V4（deepseek-chat/deepseek-reasoner 已停推） */
function migrateModel(model: string): string {
  if (model === 'deepseek-chat') return 'deepseek-v4-flash'
  if (model === 'deepseek-reasoner') return 'deepseek-v4-pro'
  return model
}

/** 上次运行前检查结果清洗（M12）：损坏/缺字段回退默认；at 上限未来 1 天（防脏时间戳渲染 Invalid Date） */
function sanitizeLastCheck(input: unknown): AppSettings['gameLastCheck'] {
  const raw = (input && typeof input === 'object' ? input : {}) as Partial<AppSettings['gameLastCheck']>
  const now = Date.now()
  const at = typeof raw.at === 'number' && Number.isFinite(raw.at) ? Math.min(Math.max(raw.at, 0), now + 24 * 3600 * 1000) : 0
  return {
    at,
    ok: typeof raw.ok === 'boolean' ? raw.ok : true,
    message: typeof raw.message === 'string' ? raw.message.slice(0, 2000) : '',
  }
}
