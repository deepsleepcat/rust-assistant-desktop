import { describe, expect, it } from 'vitest'
import { EditorState } from '@codemirror/state'
import { colorToRgba, findColors, parseColor } from '../src/features/editor/colorDecorations'
import { rustSectionFoldService } from '../src/features/editor/sectionFolding'
import { scanSections, sectionAtLine, sectionFoldRanges } from '../src/features/editor/outline'
import { isPreviewableImage } from '../src/utils/paths'

describe('颜色解析', () => {
  it('解析 6 位颜色', () => {
    const c = parseColor('#1a73e8')!
    expect(c.r).toBe(26)
    expect(c.g).toBe(115)
    expect(c.b).toBe(232)
    expect(c.a).toBe(1)
    expect(colorToRgba(c)).toBe('rgba(26, 115, 232, 1)')
  })
  it('解析 3 位和 8 位颜色', () => {
    expect(parseColor('#abc')?.hex).toBe('#AABBCC')
    expect(parseColor('#80112233')?.a).toBeCloseTo(128 / 255)
    expect(parseColor('red')).toBeNull()
  })
  it('扫描一行中的颜色 token', () => {
    const colors = findColors('color: #fff; shadow: #80112233')
    expect(colors).toHaveLength(2)
    expect(colors[0].from).toBe(7)
  })
})

describe('Section 大纲与折叠', () => {
  const text = '[core]\nname: x\nprice: 1\n\n[attack]\nrange: 100\n'
  it('扫描节标题和行号', () => {
    expect(scanSections(text)).toEqual([
      { name: 'core', line: 1, from: 0 },
      { name: 'attack', line: 5, from: 25 },
    ])
  })
  it('按光标行定位当前节，重复的节名仍按位置区分', () => {
    const sections = scanSections('# mod\n[core]\nname: x\n\n[attack]\n[core]\nname: y')
    expect(sectionAtLine([], 1)).toBeUndefined()
    expect(sectionAtLine(sections, 1)).toBeUndefined()
    expect(sectionAtLine(sections, 2)).toBe(sections[0])
    expect(sectionAtLine(sections, 4)).toBe(sections[0])
    expect(sectionAtLine(sections, 5)).toBe(sections[1])
    expect(sectionAtLine(sections, 7)).toBe(sections[2])
  })
  it('每个节生成折叠范围', () => {
    const ranges = sectionFoldRanges(text)
    expect(ranges).toHaveLength(2)
    expect(ranges[0].from).toBeGreaterThan(0)
    expect(ranges[0].to).toBeLessThan(ranges[1].from)
  })
  it.each(['', '\n'])('折叠正文时保留下一节标题前的换行（额外空行 %j）', (blankLine) => {
    const source = `[core]\nname: x\n${blankLine}[attack]\nrange: 100`
    const state = EditorState.create({ doc: source })
    const range = rustSectionFoldService(state, 0)
    expect(range && `${source.slice(0, range.from)}…${source.slice(range.to)}`).toBe('[core]…\n[attack]\nrange: 100')
  })
  it('最后一节折叠到文件末尾，不遗漏末尾没有换行的字符', () => {
    const state = EditorState.create({ doc: '[attack]\nrange: 100' })
    expect(rustSectionFoldService(state, 0)).toEqual({ from: state.doc.line(1).to, to: state.doc.length })
    expect(rustSectionFoldService(state, state.doc.line(2).from)).toBeNull()
  })
  it.each(['[core]', '[core]\n', '[core]\n[attack]'])('没有节正文时不生成空折叠范围（%j）', (doc) => {
    const state = EditorState.create({ doc })
    expect(rustSectionFoldService(state, 0)).toBeNull()
  })
})

describe('图片扩展名', () => {
  it('识别支持的图片格式', () => {
    expect(isPreviewableImage('a.png')).toBe(true)
    expect(isPreviewableImage('人物.JPEG')).toBe(true)
    expect(isPreviewableImage('mod.txt')).toBe(false)
    expect(isPreviewableImage('image.svg')).toBe(false)
  })
})
