/**
 * CodeMirror 6 编辑器封装：
 * - 行号、当前行高亮、选中、撤销/重做、搜索替换（Ctrl+F）、自动补全
 * - 黑白专业主题，背景透明（配合 has-backdrop 半透明面板）
 * - Ctrl+S 保存回调
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { AppIcon } from '../../components/AppIcon'
import { Compartment, EditorState, Transaction } from '@codemirror/state'
import { EditorView, drawSelection, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, repositionTooltips, tooltips } from '@codemirror/view'
import { defaultKeymap, indentWithTab } from '@codemirror/commands'
import { autocompletion, CompletionContext, startCompletion } from '@codemirror/autocomplete'
import { search } from '@codemirror/search'
import { useWorkspaceStore } from '../../stores/workspace'
import { editorShortcutKeymap, remainingSearchKeymap } from './shortcutKeymap'
import { rustConfigLanguageSupport, smartEnterBindings } from './rustLanguage'
import { rustDoubleClickHelp, rustHoverExtension } from './rustHover'
import { bilingualLabels } from './bilingualLabels'
import { rustCompletionSource, setCompletionChineseMode, setCompletionTracker } from './completion'
import { foldGutter, foldKeymap } from '@codemirror/language'
import { diagnosticCount, forEachDiagnostic, lintGutter, lintKeymap, setDiagnosticsEffect, type Diagnostic } from '@codemirror/lint'
import { colorDecorationExtension } from './colorDecorationsExtension'
import { rustSectionFolding } from './sectionFolding'
import { rustLintExtension } from './rustLint'
import { loadCodeData } from '../../services/codeData'
import { shouldReopenAfterComposition } from './imeCompletion'
import type { AiEditorDiagnostic, AiEditorReference, EditorColors } from '../../types/domain'
import { relativeProjectPath } from '../../utils/projectPath'
import { EDITOR_COLOR_OPTIONS } from '../../utils/settings'

interface EditorMirrorProps {
  value: string
  onChange: (value: string) => void
  onCursor: (line: number, col: number) => void
  onSave: () => void
  /** 每 tab 统一编辑历史：代码快捷键调用 store，而非实例级 CodeMirror history */
  onUndo?: () => void
  onRedo?: () => void
  fontFamily: string
  fontSize: number
  editorColors?: EditorColors
  /** 中文显示层开启时，补全提交中文键/节名（保存时自动回译） */
  chineseMode?: boolean
  /** 翻译追踪表：补全提交的中文登记进去，保存时才能回译成英文 */
  translationMap?: Map<string, string> | null
  /** 大纲/外部跳转请求：line 为 1 基行号；seq 递增保证同节重复点击也触发；external 标记外部（质检「定位」）来源 */
  jumpTo?: { line: number; seq: number; external?: boolean } | null
  /** 跳转已处理（含行越界/视图未就绪的失效场景），回传实际执行/失效的请求——外部跳转据此消费，防止陈旧请求重复触发 */
  onJumpDone?: (jump: { line: number; seq: number; external?: boolean }) => void
  /** 项目根路径（语义检查的引用完整性需要扫描单位名） */
  rootPath?: string
  /** 语义检查器开关（缺省全部开启） */
  semanticCheckers?: Record<string, boolean>
  /** 当前项目目标游戏版本名（版本兼容检查用；空 = 跟随最新） */
  targetVersionName?: string
  /** 当前文件名（checkFile 区分 .template 模板文件用） */
  fileName?: string
  /** 当前标签 ID，用于向 AI 面板同步选区。 */
  tabId?: string
}

const editorTheme = EditorView.theme({
  '&': {
    backgroundColor: 'transparent',
    color: 'var(--text-primary)',
    height: '100%',
    fontSize: 'var(--font-size, 14px)',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-content': {
    fontFamily: 'var(--mono-active, var(--font-mono))',
    caretColor: 'var(--text-primary)',
    color: 'var(--cm-text, var(--text-primary))',
    padding: '8px 0',
  },
  '.cm-line': { padding: '0 14px' },
  '.cm-gutters': {
    backgroundColor: 'transparent',
    color: 'var(--text-muted)',
    borderRight: '1px solid var(--divider)',
    fontFamily: 'var(--font-mono)',
  },
  '.cm-activeLine': { backgroundColor: 'var(--cm-active-line)' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--cm-active-line)', color: 'var(--text-primary)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground': {
    backgroundColor: 'var(--cm-selection)',
  },
  '.cm-cursor': { borderLeftColor: 'var(--text-primary)' },
  '.cm-tooltip': {
    backgroundColor: 'var(--surface-0)',
    border: '1px solid var(--border)',
    borderRadius: '8px',
    boxShadow: 'var(--shadow-md)',
    color: 'var(--text-primary)',
    // M34：补全/悬浮提示浮层层级明确化——高于工具栏溢出菜单(z80)
    // 与紧凑抽屉(z90)、mod-tools 菜单(z60)，低于全局弹窗(z200)
    zIndex: 95,
  },
  '.cm-tooltip-autocomplete': {
    maxWidth: 'min(480px, calc(100vw - 24px))',
    display: 'flex',
    flexDirection: 'column',
  },
  '&.cm-ime-composing .cm-tooltip-autocomplete': { visibility: 'hidden' },
  '.cm-tooltip.cm-tooltip-autocomplete > ul': {
    overflow: 'hidden auto',
    minWidth: 'min(248px, calc(100vw - 26px))',
    maxWidth: '100%',
    maxHeight: 'min(300px, 48vh)',
    padding: 'var(--sp-1)',
    fontFamily: 'var(--font-mono)',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li': {
    display: 'grid',
    gridTemplateColumns: '1em minmax(0, 1fr)',
    alignItems: 'center',
    gap: 'var(--sp-2)',
    padding: 'var(--sp-1) var(--sp-2)',
    borderRadius: 'var(--radius-sm)',
    lineHeight: '1.35',
  },
  '.cm-tooltip-autocomplete .cm-completionIcon': { width: 'auto', padding: 0 },
  '.cm-tooltip-autocomplete .cm-completionLabel, .cm-tooltip-autocomplete .cm-completionDetail': { display: 'none' },
  '.cm-completion-content': {
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr)',
    alignItems: 'center',
    gap: 'var(--sp-3)',
    minWidth: 0,
  },
  '.cm-completion-content:has(> .cm-completion-description)': {
    gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1.3fr)',
  },
  '.cm-bilingual-option': { display: 'grid', minWidth: 0 },
  '.cm-bilingual-option > *, .cm-completion-description': {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  '.cm-bilingual-option:has(> small) > span': { fontFamily: 'var(--font-ui)', fontWeight: '550' },
  '.cm-bilingual-option small, .cm-completion-description': {
    fontSize: 'max(12px, .86em)',
    color: 'var(--text-secondary)',
  },
  '.cm-completion-description': { fontFamily: 'var(--font-ui)' },
  '.cm-tooltip-autocomplete > ul > li:not([aria-selected]):hover': { backgroundColor: 'var(--surface-hover)' },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 16%, var(--surface-0))',
    boxShadow: 'inset 2px 0 var(--accent)',
    color: 'var(--text-primary)',
  },
  '.cm-search': {
    backgroundColor: 'var(--surface-0)',
    border: '1px solid var(--border)',
    borderRadius: '8px',
    boxShadow: 'var(--shadow-md)',
    padding: '8px',
  },
  '.cm-search input': {
    backgroundColor: 'var(--surface-input)',
    border: '1px solid var(--border)',
    borderRadius: '4px',
    color: 'var(--text-primary)',
  },
  '.cm-search button': {
    backgroundColor: 'var(--surface-input)',
    border: '1px solid var(--border)',
    borderRadius: '4px',
    color: 'var(--text-primary)',
  },
  '.cm-matchingBracket': { backgroundColor: 'var(--surface-hover)' },
  // 值合法性检查（lint）标记：红色波浪线 + 槽内标记，保持黑白专业主题
  '.cm-lintRange-error': {
    backgroundImage: 'linear-gradient(to right, transparent 40%, var(--danger, #c5221f) 40%)',
    backgroundPosition: 'bottom',
    backgroundRepeat: 'repeat-x',
    backgroundSize: '4px 2px',
  },
  '.cm-lintRange-warning': {
    backgroundImage: 'linear-gradient(to right, transparent 40%, var(--warn, #d99014) 40%)',
    backgroundPosition: 'bottom',
    backgroundRepeat: 'repeat-x',
    backgroundSize: '4px 2px',
  },
  '.cm-lint-marker-error, .cm-lint-marker-warning': {
    color: 'var(--danger, #c5221f)',
  },
  '.cm-tooltip-lint': {
    fontSize: '12px',
  },
})

export function readEditorDiagnosticCounts(state: EditorState) {
  const counts = { error: 0, warning: 0, other: 0 }
  forEachDiagnostic(state, ({ severity }) => {
    counts[severity === 'error' || severity === 'warning' ? severity : 'other']++
  })
  return counts
}

type ProblemDetails = Pick<AiEditorDiagnostic, 'ruleId' | 'evidence' | 'suggestion'>
type EditorProblem = Pick<Diagnostic, 'from' | 'to' | 'message' | 'severity'> & { editorDiagnostic?: ProblemDetails }

export function editorProblemReference(state: EditorState, path: string, problem: EditorProblem): AiEditorReference {
  const first = state.doc.lineAt(problem.from)
  const last = state.doc.lineAt(Math.max(problem.from, problem.to - 1))
  const excerptEnd = Math.min(last.to, first.from + 8_000)
  return {
    path,
    startLine: first.number,
    endLine: state.doc.lineAt(excerptEnd).number,
    content: state.sliceDoc(first.from, excerptEnd) + (excerptEnd < last.to ? '\n[相关正文已截断]' : ''),
    diagnostic: { severity: problem.severity, message: problem.message, ...problem.editorDiagnostic },
  }
}

const problemSeverity = { error: '错误', warning: '警告', info: '提示', hint: '提示' }

export function readEditorProblemGroups(state: EditorState) {
  const groups = new Map<number, EditorProblem[]>()
  forEachDiagnostic(state, (diagnostic: Diagnostic & { editorDiagnostic?: ProblemDetails }, from, to) => {
    const line = state.doc.lineAt(from).number
    const { message, severity, editorDiagnostic } = diagnostic
    const problem = { from, to, message, severity, ...(editorDiagnostic && { editorDiagnostic }) }
    const group = groups.get(line)
    if (group) group.push(problem)
    else groups.set(line, [problem])
  })
  return [...groups].sort(([a], [b]) => a - b).map(([line, problems]) => ({
    line,
    problems: problems.sort((a, b) => a.from - b.from),
  }))
}

function focusFirstProblem(list: HTMLUListElement | null) {
  (list?.querySelector<HTMLElement>('summary, button') ?? list)?.focus()
}

function ProblemText({ problem }: { problem: EditorProblem }) {
  return <>
    <span className="editor-problem-level" data-severity={problem.severity}>{problemSeverity[problem.severity]}</span>
    <span>{problem.message}</span>
  </>
}

export function EditorMirror({ value, onChange, onCursor, onSave, onUndo, onRedo, fontFamily, fontSize, editorColors, chineseMode = false, translationMap, jumpTo, onJumpDone, rootPath, semanticCheckers, targetVersionName, fileName, tabId }: EditorMirrorProps) {
  const [diagnostics, setDiagnostics] = useState<ReturnType<typeof readEditorDiagnosticCounts> | null>(null)
  const [problemState, setProblemState] = useState<EditorState | null>(null)
  const problemListRef = useRef<HTMLUListElement>(null)
  const problemPanelId = useId()
  const reportDiagnostics = /\.(ini|template)$/i.test(fileName ?? '')
  const problemsOpen = reportDiagnostics && problemState !== null
  const problemGroups = useMemo(() => problemState ? readEditorProblemGroups(problemState) : [], [problemState])
  const containerRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const onChangeRef = useRef(onChange)
  const onCursorRef = useRef(onCursor)
  const onSaveRef = useRef(onSave)
  const onUndoRef = useRef(onUndo)
  const onRedoRef = useRef(onRedo)
  const editorContextRef = useRef({ tabId, fileName, rootPath })
  const syncingRef = useRef(false)
  // 语义 lint 专用槽位：配置（开关/项目根）变化时热替换，避免挂载时闭包陈旧
  // （否则设置页关掉检查器，已打开的编辑器波浪线仍按旧配置检查）
  const lintCompartment = useRef(new Compartment())
  const shortcutCompartment = useRef(new Compartment())
  const keyboardShortcuts = useWorkspaceStore((s) => s.settings.keyboardShortcuts)

  useEffect(() => {
    if (problemsOpen) focusFirstProblem(problemListRef.current)
  }, [problemsOpen])

  function openProblems(view: EditorView) {
    setProblemState(view.state)
    focusFirstProblem(problemListRef.current)
    return true
  }

  function closeProblems() {
    setProblemState(null)
    viewRef.current?.focus()
  }

  useEffect(() => {
    if (!problemsOpen) return
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setProblemState(null)
      viewRef.current?.focus()
    }
    window.addEventListener('keydown', closeOnEscape, true)
    return () => window.removeEventListener('keydown', closeOnEscape, true)
  }, [problemsOpen])

  function jumpToProblem({ from, to }: EditorProblem) {
    const view = viewRef.current
    if (!view || view.state.doc !== problemState?.doc) return
    view.dispatch({ selection: { anchor: from, head: to }, scrollIntoView: true })
  }

  const problemPath = rootPath && fileName && tabId ? relativeProjectPath(rootPath, fileName) : null

  function askAboutProblem(problem: EditorProblem) {
    const view = viewRef.current
    if (!tabId || !problemPath || !view || view.state.doc !== problemState?.doc) return
    useWorkspaceStore.getState().askAiAboutEditorDiagnostic(tabId, editorProblemReference(view.state, problemPath, problem))
    setProblemState(null)
  }

  function renderProblemRow(problem: EditorProblem, line?: number) {
    return <div className="editor-problem-actions">
      <button type="button" className="editor-problem-row editor-problem-jump" onClick={() => jumpToProblem(problem)}>
        {line !== undefined && <span className="editor-problem-line">第 {line} 行</span>}
        <ProblemText problem={problem} />
      </button>
      {problemPath && <button type="button" className="editor-problem-ask" aria-label={`问 AI：${problem.message}`} title="把这条编辑器诊断加入对话，不会自动发送" onClick={() => askAboutProblem(problem)}>问 AI</button>}
    </div>
  }

  function handleProblemKeys(event: globalThis.KeyboardEvent) {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeProblems()
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const list = problemListRef.current
    if (!list?.contains(event.target as Node)) return
    const rows = [...list.querySelectorAll<HTMLElement>('summary, button')]
      .filter((row) => row.tagName === 'SUMMARY' || !row.parentElement?.closest('details:not([open])'))
    if (!rows.length) return
    event.preventDefault()
    const current = rows.indexOf(event.target as HTMLElement)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1
      : event.key === 'ArrowDown' ? Math.min(current + 1, rows.length - 1) : Math.max(current - 1, 0)
    rows[next].focus()
  }

  useEffect(() => {
    onChangeRef.current = onChange
    onCursorRef.current = onCursor
    onSaveRef.current = onSave
    onUndoRef.current = onUndo
    onRedoRef.current = onRedo
    editorContextRef.current = { tabId, fileName, rootPath }
  }, [onChange, onCursor, onSave, onUndo, onRedo, tabId, fileName, rootPath])

  // 中文显示层切换 → 补全提交文本同步（中文键/节名）；卸载时复位为英文模式
  useEffect(() => {
    setCompletionChineseMode(chineseMode)
    return () => setCompletionChineseMode(false)
  }, [chineseMode])

  // 翻译追踪表注入补全：中文模式下补全提交的新键登记后，保存时才能回译
  useEffect(() => {
    setCompletionTracker(chineseMode ? (translationMap ?? null) : null)
    return () => setCompletionTracker(null)
  }, [chineseMode, translationMap])

  useEffect(() => {
    void loadCodeData()
  }, [])

  useEffect(() => {
    if (!containerRef.current) return
    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        foldGutter(),
        lintGutter(),
        EditorState.phrases.of({ Diagnostics: '当前文件的问题', 'No diagnostics': '未发现问题', close: '关闭' }),
        rustSectionFolding,
        colorDecorationExtension,
        highlightActiveLine(),
        highlightActiveLineGutter(),
        drawSelection(),
        // 统一历史由 workspace store 管理；CM 仅负责显示受控内容，避免切 tab/表单模式丢栈。
        rustConfigLanguageSupport(),
        lintCompartment.current.of(rustLintExtension({ rootPath, semanticCheckers, targetVersionName, file: fileName, translationMap: chineseMode ? translationMap : null })),
        rustHoverExtension,
        rustDoubleClickHelp,
        bilingualLabels,
        autocompletion({ override: [rustCompletionSource], activateOnTyping: true, aboveCursor: true,
          addToOptions: [{ position: 50, render: (completion) => {
            const dom = document.createElement('span')
            dom.className = 'cm-completion-content'
            dom.title = completion.detail ? `${completion.label}\n${completion.detail}` : completion.label
            const label = document.createElement('span')
            label.className = 'cm-bilingual-option'
            const [code, ...translation] = completion.label.split(' · ')
            const primary = document.createElement('span')
            primary.textContent = translation.length ? translation.join(' · ') : code
            label.append(primary)
            if (translation.length) {
              const secondary = document.createElement('small')
              secondary.textContent = code
              label.append(secondary)
            }
            dom.append(label)
            if (completion.detail) {
              const detail = document.createElement('span')
              detail.className = 'cm-completion-description'
              detail.textContent = completion.detail
              dom.append(detail)
            }
            return dom
          } }],
        }),
        tooltips({
          tooltipSpace: (view) => {
            const vv = window.visualViewport
            const space = vv && vv.height > 0
              ? { top: vv.offsetTop, left: vv.offsetLeft, right: vv.offsetLeft + vv.width, bottom: vv.offsetTop + vv.height }
              : { top: 0, left: 0, right: window.innerWidth, bottom: window.innerHeight }
            if (view.dom.querySelector('.cm-tooltip-autocomplete')) {
              const { top, bottom } = view.scrollDOM.getBoundingClientRect()
              space.top = Math.max(space.top, top)
              space.bottom = Math.min(space.bottom, bottom)
            }
            return space
          },
        }),
        search({ top: true }),
        shortcutCompartment.current.of(keymap.of(editorShortcutKeymap(keyboardShortcuts, {
          save: () => onSaveRef.current(),
          undo: () => onUndoRef.current?.(),
          redo: () => onRedoRef.current?.(),
        }))),
        keymap.of([
          ...smartEnterBindings, // 必须排在 defaultKeymap 之前：defaultKeymap 的 Enter（换行）无条件返回 true，
          // 排在后面永远轮不到；补全弹窗打开时 Enter 仍先走 Prec.highest 的 acceptCompletion（自动注册，与数组位置无关）
          ...defaultKeymap,
          ...remainingSearchKeymap,
          ...foldKeymap,
          ...lintKeymap.map((binding) => reportDiagnostics && binding.key === 'Mod-Shift-m'
            ? { ...binding, run: openProblems }
            : binding),
          indentWithTab,
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !syncingRef.current) {
            onChangeRef.current(update.state.doc.toString())
          }
          if (update.selectionSet || update.docChanged) {
            const pos = update.state.selection.main.head
            const line = update.state.doc.lineAt(pos)
            onCursorRef.current(line.number, pos - line.from + 1)
            const editorContext = editorContextRef.current
            const referencePath = editorContext.rootPath && editorContext.fileName
              ? relativeProjectPath(editorContext.rootPath, editorContext.fileName)
              : null
            if (editorContext.tabId && referencePath) {
              const selection = update.state.selection.main
              if (selection.empty) {
                const current = useWorkspaceStore.getState().editorSelection
                if (current?.tabId === editorContext.tabId) useWorkspaceStore.getState().setEditorSelection(null)
              } else {
                const startLine = update.state.doc.lineAt(selection.from).number
                const endLine = update.state.doc.lineAt(Math.max(selection.from, selection.to - 1)).number
                useWorkspaceStore.getState().setEditorSelection({
                  tabId: editorContext.tabId,
                  reference: {
                    path: referencePath,
                    startLine,
                    endLine,
                    content: update.state.sliceDoc(selection.from, selection.to),
                  },
                })
              }
            }
          }
          if (reportDiagnostics) {
            const checked = update.transactions.some((tr) => tr.effects.some((effect) => effect.is(setDiagnosticsEffect)))
            if (checked || (update.docChanged && diagnosticCount(update.startState) !== diagnosticCount(update.state))) {
              const counts = readEditorDiagnosticCounts(update.state)
              setDiagnostics((previous) => previous?.error === counts.error && previous.warning === counts.warning && previous.other === counts.other ? previous : counts)
            }
            if (checked || update.docChanged) setProblemState((previous) => previous && update.state)
          }
        }),
        editorTheme,
      ],
    })
    const view = new EditorView({ state, parent: containerRef.current })
    viewRef.current = view
    onCursorRef.current(1, 1)
    // 可视视口变化（输入法弹起/收起、窗口尺寸变化、中文合成提交）→ 重定位补全浮层。
    // CodeMirror 默认只在 window resize 时重测，不感知 visualViewport
    let reopenTimer: ReturnType<typeof setTimeout> | undefined
    let compositionStartDoc: string | null = null
    // 用户 Esc 显式关闭补全后的一小段时间内，IME 提交不再强制重开浮层（否则中文用户
    // 每次关掉候选都会被 compositionend 重新弹出来，无法主动关闭）
    let suppressReopenUntil = 0
    const onCompositionStart = () => {
      view.dom.classList.add('cm-ime-composing')
      compositionStartDoc = view.state.doc.toString()
    }
    const onCompositionEnd = () => {
      view.dom.classList.remove('cm-ime-composing')
      repositionTooltips(view)
      const startedDoc = compositionStartDoc
      compositionStartDoc = null
      if (!shouldReopenAfterComposition({
        startedDoc,
        endedDoc: view.state.doc.toString(),
        hasFocus: view.hasFocus,
        now: Date.now(),
        suppressReopenUntil,
      })) return
      // 组合提交后只在当前上下文确实有候选时刷新。普通中文文本、取消组合和
      // 非键值上下文都不会因为显式触发而弹出全局候选。
      const submittedDoc = view.state.doc.toString()
      reopenTimer = setTimeout(() => {
        if (!view.hasFocus || view.state.doc.toString() !== submittedDoc) return
        const pos = view.state.selection.main.head
        void rustCompletionSource(new CompletionContext(view.state, pos, false)).then((result) => {
          if (result && view.hasFocus && view.state.doc.toString() === submittedDoc) startCompletion(view)
        })
      }, 20)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') suppressReopenUntil = Date.now() + 2000
    }
    const reposition = () => repositionTooltips(view)
    const vv = window.visualViewport
    vv?.addEventListener('resize', reposition)
    vv?.addEventListener('scroll', reposition)
    window.addEventListener('resize', reposition)
    view.dom.addEventListener('compositionstart', onCompositionStart)
    view.dom.addEventListener('compositionend', onCompositionEnd)
    view.dom.addEventListener('keydown', onKeyDown)
    return () => {
      view.destroy()
      if (tabId) {
        const store = useWorkspaceStore.getState()
        const { line, col } = store.editorPos
        if (store.editorPos.tabId === tabId) store.setEditorPos({ line, col })
        if (store.editorSelection?.tabId === tabId) store.setEditorSelection(null)
      }
      if (reopenTimer) clearTimeout(reopenTimer)
      vv?.removeEventListener('resize', reposition)
      vv?.removeEventListener('scroll', reposition)
      window.removeEventListener('resize', reposition)
      view.dom.removeEventListener('compositionstart', onCompositionStart)
      view.dom.removeEventListener('compositionend', onCompositionEnd)
      view.dom.removeEventListener('keydown', onKeyDown)
      viewRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在挂载时创建一次编辑器实例
  }, [])

  // 快捷键立即热更新，不重建编辑器，保留光标、选区和按 tab 管理的撤销历史。
  useEffect(() => {
    viewRef.current?.dispatch({ effects: shortcutCompartment.current.reconfigure(keymap.of(editorShortcutKeymap(keyboardShortcuts, {
      save: () => onSaveRef.current(),
      undo: () => onUndoRef.current?.(),
      redo: () => onRedoRef.current?.(),
    }))) })
  }, [keyboardShortcuts])

  useEffect(() => {
    viewRef.current?.requestMeasure()
  }, [fontFamily, fontSize])

  // 语义 lint 配置变化（检查器开关/项目根/目标版本/文件名）→ 热替换槽位（不重建编辑器）
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: lintCompartment.current.reconfigure(rustLintExtension({ rootPath, semanticCheckers, targetVersionName, file: fileName, translationMap: chineseMode ? translationMap : null })),
    })
  }, [rootPath, semanticCheckers, targetVersionName, fileName, translationMap, chineseMode])

  // 外部 value 变化（切换标签、恢复文档）→ 同步进编辑器
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    if (view.state.doc.toString() !== value) {
      // 不进撤销历史（addToHistory annotation）——程序化整档替换（切中文视图/格式化/
      // 恢复文档）否则 Ctrl+Z 会把整档回退到旧视图，而 store 里翻译开关已切换，视图与状态不一致
      syncingRef.current = true
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: value },
        annotations: Transaction.addToHistory.of(false),
      })
      syncingRef.current = false
    }
  }, [value])

  // 大纲/外部跳转：把光标定位到目标行首并滚动到视口中央。
  // 处理完成（含失败）都回调 onJumpDone——外部跳转据此消费请求；行越界/视图未就绪
  // 时也必须消费，否则请求残留会在之后每次重挂载时重试（行号一旦合法就意外跳转）
  useEffect(() => {
    if (!jumpTo) return
    const view = viewRef.current
    if (!view) {
      onJumpDone?.(jumpTo)
      return
    }
    const doc = view.state.doc
    if (jumpTo.line < 1 || jumpTo.line > doc.lines) {
      onJumpDone?.(jumpTo)
      return
    }
    const pos = doc.line(jumpTo.line).from
    view.dispatch({
      selection: { anchor: pos, head: pos },
      effects: EditorView.scrollIntoView(pos, { y: 'center' }),
    })
    view.focus()
    onJumpDone?.(jumpTo)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- onJumpDone 是稳定的 store action/内联回调；跳转只应响应 jumpTo 变化
  }, [jumpTo])

  const monoFont = fontFamily === 'harmony' ? 'var(--font-ui)' : fontFamily === 'kaiti' ? 'KaiTi, "楷体", serif' : 'var(--font-mono)'
  return (
    <div className="editor-code">
      <div
        className="editor-code-host"
        ref={containerRef}
        style={
          {
            '--font-size': `${fontSize}px`,
            '--mono-active': monoFont,
            ...Object.fromEntries(EDITOR_COLOR_OPTIONS.flatMap(({ key, cssVariable }) =>
              editorColors?.[key] ? [[cssVariable, editorColors[key]]] : [],
            )),
          } as React.CSSProperties
        }
      />
      {problemsOpen && (
        <section id={problemPanelId} className="editor-problem-panel" aria-label="当前文件的问题" onKeyDown={(event) => handleProblemKeys(event.nativeEvent)}>
          <div className="editor-problem-heading">
            <span>当前文件的问题</span>
            <button type="button" className="editor-problem-close" aria-label="关闭问题列表" title="关闭问题列表 (Esc)" onClick={closeProblems}>
              <AppIcon name="close" size={12} />
            </button>
          </div>
          <ul className="editor-problem-list" ref={problemListRef} tabIndex={-1} aria-label="按行排列的问题">
            {problemGroups.length === 0 && <li className="editor-problem-empty">{diagnostics ? '未发现问题' : '正在检查…'}</li>}
            {problemGroups.map(({ line, problems }) => {
              const first = problems[0]
              const level = problemSeverity[first.severity]
              const sameLevel = problems.every((problem) => problemSeverity[problem.severity] === level)
              return <li key={line}>
                {problems.length === 1 ? (
                  renderProblemRow(first, line)
                ) : (
                  <details>
                    <summary className="editor-problem-row editor-problem-group">
                      <span className="editor-problem-line">第 {line} 行</span>
                      <span className="editor-problem-level" data-severity={sameLevel ? first.severity : undefined}>
                        {problems.length} 条{sameLevel ? level : '问题'}
                      </span>
                    </summary>
                    <ul className="editor-problem-items" aria-label={`第 ${line} 行的问题`}>
                      {problems.map((problem, index) => <li key={`${problem.severity}:${problem.message}:${index}`}>
                        {renderProblemRow(problem)}
                      </li>)}
                    </ul>
                  </details>
                )}
              </li>
            })}
          </ul>
        </section>
      )}
      {reportDiagnostics && (
        <div className="editor-diagnostic-bar">
          {diagnostics ? (
            <button
              type="button"
              className="editor-diagnostic-summary"
              title={problemsOpen ? '关闭当前文件的问题列表' : '打开当前文件的问题列表 (Ctrl+Shift+M)'}
              aria-expanded={problemsOpen}
              aria-controls={problemsOpen ? problemPanelId : undefined}
              onClick={() => {
                if (problemsOpen) closeProblems()
                else if (viewRef.current) openProblems(viewRef.current)
              }}
            >
              <AppIcon name="document" size={14} />
              <span className={diagnostics.error ? 'diagnostic-error' : undefined}>错误 {diagnostics.error}</span>
              <span className={diagnostics.warning ? 'diagnostic-warning' : undefined}>警告 {diagnostics.warning}</span>
              {diagnostics.other > 0 && <span>提示 {diagnostics.other}</span>}
            </button>
          ) : <span className="editor-diagnostic-pending">正在检查…</span>}
        </div>
      )}
    </div>
  )
}
