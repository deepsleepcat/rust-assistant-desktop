import { describe, expect, it } from 'vitest'
import { lintIniText } from '../src/features/editor/rustLint'
import { parseIni } from '../src/features/editor/semanticChecks/helpers'
import type { ValueTypeInfo } from '../src/services/codeData'

const data = {
  findCode: (key: string) => key === 'maxHp' ? { type: 'int' } : undefined,
  findType: (type: string): ValueTypeInfo | undefined => type === 'int' ? { name: '整数', type: 'int', rule: '-?\\d+' } : undefined,
}

describe('编辑器语法边界回归', () => {
  it('值中的空格后井号仍是值，不被当作行内注释', () => {
    const content = '[core]\nmaxHp: 100 # 引擎会把这段也当值\n'
    const diagnostics = lintIniText(content, data)
    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0].severity).toBe('error')
    expect(parseIni(content).keyValues[0].value).toBe('100 # 引擎会把这段也当值')
  })

  it('三引号按每行出现次数的奇偶切换，偶数次不会过早退出', () => {
    const content = '[core]\ntext: """开始\n里面 """配对""" 仍在字符串\nmaxHp: 不是数字\n结束 """\nmaxHp: 10\n'
    // 第 2 行出现两组三引号，仍在多行字符串；其中的 maxHp 不能参与值检查。
    expect(lintIniText(content, data)).toEqual([])
    const parsed = parseIni(content)
    expect(parsed.keyValues.map((kv) => kv.key)).toEqual(['maxHp'])
    expect(parsed.keyValues[0].line).toBe(6)
  })
})
