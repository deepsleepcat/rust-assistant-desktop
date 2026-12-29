import { foldService } from '@codemirror/language'
import type { EditorState } from '@codemirror/state'

type FoldService = (state: EditorState, lineStart: number) => { from: number; to: number } | null

/** 按 [section] 标题折叠到下一个 section 之前，让折叠箭头和占位符都留在标题行。 */
export const rustSectionFoldService: FoldService = (state: EditorState, lineStart: number) => {
  const line = state.doc.lineAt(lineStart)
  if (!/^\s*\[.+?\]\s*(?:#.*)?$/.test(line.text) || state.doc.length <= line.to + 1) return null

  let to = state.doc.length
  for (let number = line.number + 1; number <= state.doc.lines; number++) {
    const next = state.doc.line(number)
    if (/^\s*\[.+?\]\s*(?:#.*)?$/.test(next.text)) {
      to = state.doc.line(number - 1).to
      break
    }
  }
  return to > line.to ? { from: line.to, to } : null
}

export const rustSectionFolding = foldService.of(rustSectionFoldService)
