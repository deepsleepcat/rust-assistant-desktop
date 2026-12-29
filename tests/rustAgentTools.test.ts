/**
 * AI 工具集测试（第一线 ②：补核心链路测试——AI 工具执行器）。
 * 之前 rustAgentTools.ts 全模块零测试；这里覆盖 7 个工具的执行分支与路径安全校验。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { initAiHistory, getHistory } from '../electron/aiHistory'
import {
  createApplyDiffTool,
  createCodeTableTool,
  createGenerateCheckCasesTool,
  createGrepTool,
  createListProjectTool,
  createOutlineTool,
  createQueryReferenceTool,
  createReadFileTool,
  createRustAgentTools,
  createRustDiagnosticsTool,
  createSearchTool,
  createTemplateTraceTool,
  createUnitAssetCheckTool,
  createWriteFileTool,
  takeSnapshotInfo,
  type SnapshotInfo,
} from '../electron/rustAgentTools'

let root: string
let snapshots: Map<string, SnapshotInfo>
/** root 的独占父目录（见 beforeEach 注释：让「父目录不含逃逸文件」类断言可判定） */
let tempParent: string

beforeEach(async () => {
  // root 的父级必须是本用例独占的目录：此前直接用 os.tmpdir() 作为父级，
  // 而「路径穿越拒绝」用例断言的是 path.dirname(root) 中不含 evil.txt——
  // 落在共享临时目录上时，任何历史残留的同名文件都会让该断言误报（本机实测踩到）。
  tempParent = await fs.mkdtemp(path.join(os.tmpdir(), 'ra-tools-parent-'))
  root = path.join(tempParent, 'root')
  await fs.mkdir(root)
  initAiHistory(path.join(root, 'ai-history.json'))
  snapshots = new Map()
})

afterEach(async () => {
  await getHistory().flush()
  await fs.rm(tempParent, { recursive: true, force: true })
})

/** 工具执行结果里的文本内容（content[0].text） */
function textOf(result: { content?: unknown }): string {
  const arr = result.content as Array<{ text?: string }> | undefined
  return arr?.[0]?.text ?? ''
}

/** 断言工具执行抛出路径安全类错误（win32 命中「超出项目目录范围」；
 * Linux 上反斜杠绝对路径被当普通文件名，可能抛英文 ENOENT——一并覆盖） */
async function expectRejected(p: Promise<unknown>): Promise<void> {
  await expect(p).rejects.toThrow(/超出项目目录范围|指向项目目录外的链接|未登记|目录不存在|不存在|无效|no such file|ENOENT/i)
}

describe('rustAgentTools 工具集', () => {
  it('工具清单完整：13 个工具全部暴露', () => {
    const tools = createRustAgentTools(root, snapshots)
    expect(tools.map((t) => t.name)).toEqual([
      'listProject', 'readFile', 'searchInProject', 'codeTable', 'queryReference', 'sectionOutline', 'grepInProject', 'traceUnitTemplates', 'checkUnitAssets', 'rustDiagnostics', 'writeFile', 'applyDiff', 'generateCheckCases',
    ])
  })

  describe('checkUnitAssets', () => {
    it('按单位目录或 ROOT 查找图片及音效，报告引用行号和实际项目路径', async () => {
      await fs.mkdir(path.join(root, 'units', 'tank'), { recursive: true })
      await fs.mkdir(path.join(root, 'assets'))
      await fs.writeFile(path.join(root, 'units', 'tank', '车体.png'), 'fixture')
      await fs.writeFile(path.join(root, 'assets', 'shadow.png'), 'fixture')
      await fs.writeFile(path.join(root, 'assets', 'fire.ogg'), 'fixture')
      await fs.writeFile(path.join(root, 'units', 'tank', 'tank.ini'), [
        '[core]',
        'displayText: missing.png',
        '[graphics]',
        'image: 车体.png',
        'image_wreak: wreck.png',
        'image_shadow: SHADOW:ROOT:assets\\shadow.png',
        '[turret_1]',
        'shoot_sound: ROOT:assets/fire.ogg:0.6, missing.wav:0.3',
      ].join('\r\n'))
      const result = await createUnitAssetCheckTool(root).execute('check', { path: 'units/tank/tank.ini' })
      const out = textOf(result)
      expect(out).toContain('图片与音效检查（磁盘版本，仅直接声明）')
      expect(out).toContain('units/tank/tank.ini:4 [graphics] image → units/tank/车体.png（文件存在）')
      expect(out).toContain('units/tank/tank.ini:5 [graphics] image_wreak → units/tank/wreck.png（文件缺失）')
      expect(out).toContain('assets/shadow.png（文件存在）')
      expect(out).toContain('units/tank/tank.ini:8 [turret_1] shoot_sound → assets/fire.ogg（文件存在）')
      expect(out).toContain('units/tank/missing.wav（文件缺失）')
      expect(out).not.toContain('missing.png')
      expect(result.details).toEqual({
        source: 'disk', path: 'units/tank/tank.ini', counts: { found: 3, missing: 2, unchecked: 0 }, truncated: false,
        issues: [
          { line: 5, status: 'missing', message: '[graphics] image_wreak → units/tank/wreck.png（文件缺失）' },
          { line: 8, status: 'missing', message: '[turret_1] shoot_sound → units/tank/missing.wav（文件缺失）' },
        ],
        previews: [
          { line: 4, message: '[graphics] image → units/tank/车体.png（文件存在）', targetPath: 'units/tank/车体.png' },
          { line: 6, message: '[graphics] image_shadow → assets/shadow.png（文件存在）', targetPath: 'assets/shadow.png' },
          { line: 8, message: '[turret_1] shoot_sound → assets/fire.ogg（文件存在）', targetPath: 'assets/fire.ogg' },
        ],
      })
    })

    it('区分内置资源、动态路径、音效格式和越界，不把未核验项目报成缺失', async () => {
      await fs.writeFile(path.join(root, 'unit.ini'), [
        '[graphics]',
        'image: SHARED:light.png',
        'image_back: CORE:built-in.png',
        'image_wreak: ${asset}.png',
        'image_shadow: AUTO_ANIMATED',
        'image_turret: ../other.png',
        '[effect_fx]',
        'alsoPlaySound: gun_fire, custom.mp3',
      ].join('\n'))
      const result = await createUnitAssetCheckTool(root).execute('check', { path: 'unit.ini' })
      const out = textOf(result)
      expect(out).toContain('SHARED:light.png（游戏内置或共享资源，未核验）')
      expect(out).toContain('CORE:built-in.png（游戏内置或共享资源，未核验）')
      expect(out).toContain('${asset}.png（动态值，未核验）')
      expect(out).toContain('../other.png（指向项目目录外，未核验）')
      expect(out).toContain('gun_fire（可能是游戏内置音效名，未核验）')
      expect(out).toContain('custom.mp3（引擎仅支持 OGG 或 WAV 音效文件）')
      expect(out).not.toContain('AUTO_ANIMATED')
      expect(result.details).toMatchObject({ counts: { found: 0, missing: 0, unchecked: 6 } })
    })

    it('逐项核对贴花 imageStack，不把重复次数、参数或普通图片当成分隔语法', async () => {
      await fs.mkdir(path.join(root, 'units'))
      await fs.mkdir(path.join(root, 'assets'))
      await fs.writeFile(path.join(root, 'assets', 'decal.png'), 'fixture')
      await fs.writeFile(path.join(root, 'units', 'unit.ini'), [
        '[core]',
        'imageStack: ignored.png',
        '[decal_tread]',
        'imageStack: ROOT:assets/decal.png*3(teamColors=true), missing.png*2, SHARED:shared.png, ${texture}.png, broken.png*oops, other.png(unknown=true)',
        '[graphics]',
        'image: body.png;alt.png',
      ].join('\n'))
      const tool = createUnitAssetCheckTool(root)
      const result = await tool.execute('check', { path: 'units/unit.ini', section: 'decal_tread' })
      expect(textOf(result)).toContain('units/unit.ini:4 [decal_tread] imageStack → assets/decal.png（文件存在）')
      expect(result.details).toMatchObject({
        counts: { found: 1, missing: 1, unchecked: 4 },
        issues: [
          { line: 4, status: 'missing', message: '[decal_tread] imageStack → units/missing.png（文件缺失）' },
          { line: 4, status: 'unchecked', message: expect.stringContaining('SHARED:shared.png') },
          { line: 4, status: 'unchecked', message: expect.stringContaining('${texture}.png') },
          { line: 4, status: 'unchecked', message: expect.stringContaining('broken.png*oops') },
          { line: 4, status: 'unchecked', message: expect.stringContaining('other.png(unknown=true)') },
        ],
      })
      const full = await tool.execute('check', { path: 'units/unit.ini' })
      expect(textOf(full)).not.toContain('ignored.png')
      expect(textOf(full)).toContain('units/unit.ini:6 [graphics] image → units/body.png;alt.png（文件缺失）')
    })

    it('识别机甲肢体、炮塔充能及弹体阴影贴图，不扫描其它节的同名字段', async () => {
      await fs.writeFile(path.join(root, 'unit.ini'), [
        '[core]',
        'image_middle: ignored.png',
        '[arm_1]',
        'image_middle: joint.png',
        '[leg_2]',
        'image_leg: leg.png',
        '[turret_main]',
        'chargeEffectImage: charge.png',
        '[projectile_shell]',
        'shadowImage: shell.png',
      ].join('\n'))
      const result = await createUnitAssetCheckTool(root).execute('check', { path: 'unit.ini' })
      expect(result.details).toMatchObject({
        counts: { found: 0, missing: 4, unchecked: 0 },
        issues: [
          { line: 4, status: 'missing', message: expect.stringContaining('joint.png') },
          { line: 6, status: 'missing', message: expect.stringContaining('leg.png') },
          { line: 8, status: 'missing', message: expect.stringContaining('charge.png') },
          { line: 10, status: 'missing', message: expect.stringContaining('shell.png') },
        ],
      })
      expect(textOf(result)).not.toContain('ignored.png')
    })

    it('长列表截断后可按节重查；多行文本语法不完整时不下结论', async () => {
      const tool = createUnitAssetCheckTool(root)
      await fs.writeFile(path.join(root, 'unit.template'), [
        ...Array.from({ length: 61 }, (_, i) => `[effect_${i}]\nimage: effect${i}.png`),
        '[graphics]\nimage: model.png',
      ].join('\n'))
      const full = await tool.execute('check', { path: 'unit.template' })
      expect(full.details).toMatchObject({ truncated: true, counts: { missing: 60 } })
      const narrowed = await tool.execute('check', { path: 'unit.template', section: 'Graphics' })
      expect(narrowed.details).toMatchObject({ truncated: false, counts: { missing: 1 } })
      expect(textOf(narrowed)).toContain('unit.template:124 [graphics] image → model.png（文件缺失）')
      await fs.writeFile(path.join(root, 'broken.ini'), '[core]\ndisplayText: """\n[graphics]\nimage: model.png')
      const broken = await tool.execute('check', { path: 'broken.ini' })
      expect(textOf(broken)).toContain('broken.ini:2 多行字符串缺少结尾')
      expect(broken.details).toMatchObject({ counts: { found: 0, missing: 0, unchecked: 0 }, issues: [], parseError: { line: 2 } })
    })
  })

  describe('traceUnitTemplates', () => {
    it('追踪 ROOT 与相对引用，保留文件、行号和引擎处理顺序', async () => {
      await fs.mkdir(path.join(root, 'units', 'heavy'), { recursive: true })
      await fs.mkdir(path.join(root, 'templates'))
      await fs.writeFile(path.join(root, 'all-units.template'), '[core]\ncopyFrom: root-only.template\n')
      await fs.writeFile(path.join(root, 'units', 'all-units.template'), '[core]\ncopyFrom: auto.template\n')
      await fs.writeFile(path.join(root, 'units', 'auto.template'), '[core]\nmass: 6000\n')
      await fs.writeFile(path.join(root, 'templates', 'base.template'), '[core]\ncopyFrom: shared.template\n')
      await fs.writeFile(path.join(root, 'templates', 'shared.template'), '[core]\nmaxHp: 600\n')
      await fs.writeFile(path.join(root, 'units', 'heavy', 'tank.ini'), '[core]\ncopyFrom: ROOT:templates/base.template, CORE:iron.template\n[turret_1]\n@copyFromSection: turret_base\n')
      const result = await createTemplateTraceTool(root).execute('trace', { path: 'units/heavy/tank.ini' })
      expect(result.details).toEqual({
        source: 'disk', path: 'units/heavy/tank.ini', truncated: false,
        entries: [
          { path: 'units/heavy/tank.ini', line: 2, message: 'copyFrom → CORE:iron.template（游戏内置模板，未核验）' },
          { path: 'units/heavy/tank.ini', line: 2, message: 'copyFrom → templates/base.template', targetPath: 'templates/base.template' },
          { path: 'templates/base.template', line: 2, message: 'copyFrom → templates/shared.template', targetPath: 'templates/shared.template' },
          { message: '最近的目录模板 → units/all-units.template', targetPath: 'units/all-units.template' },
          { path: 'units/all-units.template', line: 2, message: 'copyFrom → units/auto.template', targetPath: 'units/auto.template' },
          { path: 'units/heavy/tank.ini', line: 4, message: '[turret_1] @copyFromSection → turret_base（节级声明，未展开）' },
        ],
      })
      expect(textOf(result).split('\n')).toEqual([
        '模板追踪（磁盘版本）：units/heavy/tank.ini',
        'units/heavy/tank.ini:2 copyFrom → CORE:iron.template（游戏内置模板，未核验）',
        'units/heavy/tank.ini:2 copyFrom → templates/base.template',
        'templates/base.template:2 copyFrom → templates/shared.template',
        '最近的目录模板 → units/all-units.template',
        'units/all-units.template:2 copyFrom → units/auto.template',
        'units/heavy/tank.ini:4 [turret_1] @copyFromSection → turret_base（节级声明，未展开）',
      ])
    })

    it('字段追踪：按原版补缺顺序标出选中声明与被覆盖值', async () => {
      await fs.writeFile(path.join(root, 'unit.ini'), '[core]\ncopyFrom: left.template, right.template\n')
      await fs.writeFile(path.join(root, 'left.template'), '[core]\nmaxHp: 300\n')
      await fs.writeFile(path.join(root, 'right.template'), '[core]\ncopyFrom: shared.template\n')
      await fs.writeFile(path.join(root, 'shared.template'), '[core]\nmaxHp: 600\n')
      await fs.writeFile(path.join(root, 'all-units.template'), '[core]\nmaxHp: 900\n')
      const result = await createTemplateTraceTool(root).execute('trace', { path: 'unit.ini', field: '[core] maxHp' })
      expect(result.details).toMatchObject({
        field: { label: '[core] maxHp', status: 'found' },
        entries: expect.arrayContaining([{ path: 'shared.template', line: 2, message: '选中的原始声明：[core] maxHp = 600' }]),
      })
      expect(textOf(result).split('\n')[2]).toBe('shared.template:2 选中的原始声明：[core] maxHp = 600')
      expect(textOf(result)).toContain('left.template:2 优先级更低：[core] maxHp = 300')
      expect(textOf(result)).toContain('all-units.template:2 优先级更低：[core] maxHp = 900')
    })

    it('字段追踪：接收方跳过节继承，IGNORE 保留原始占位而不回退', async () => {
      await fs.writeFile(path.join(root, 'unit.ini'), '[core]\ncopyFrom: base.template\n[attack]\n@copyFrom_skipThisSection: true\n')
      await fs.writeFile(path.join(root, 'base.template'), '[core]\nmaxHp: IGNORE\n[attack]\nmaxAttackRange: 180\n')
      await fs.writeFile(path.join(root, 'all-units.template'), '[core]\nmaxHp: 900\n')
      const tool = createTemplateTraceTool(root)
      const skipped = await tool.execute('trace', { path: 'unit.ini', field: '[attack] maxAttackRange' })
      expect(skipped.details).toMatchObject({ field: { status: 'missing' } })
      expect(textOf(skipped)).toContain('base.template:4 节继承被跳过：[attack] maxAttackRange = 180')
      const ignored = await tool.execute('trace', { path: 'unit.ini', field: '[core] maxHp' })
      expect(ignored.details).toMatchObject({ field: { status: 'ignored' } })
      expect(textOf(ignored)).toContain('base.template:2 选中的原始声明：[core] maxHp = IGNORE')
      expect(textOf(ignored)).toContain('all-units.template:2 优先级更低：[core] maxHp = 900')
    })

    it('字段追踪：从较早模板并入的跳过标记也限制后续模板，dont_load 只看根单位', async () => {
      await fs.writeFile(path.join(root, 'unit.ini'), '[core]\ncopyFrom: later.template, first.template\n')
      await fs.writeFile(path.join(root, 'first.template'), '[core]\ndont_load: true\n[attack]\n@copyFrom_skipThisSection: true\n')
      await fs.writeFile(path.join(root, 'later.template'), '[attack]\nmaxAttackRange: 180\n')
      await fs.writeFile(path.join(root, 'all-units.template'), '[attack]\nmaxAttackRange: 200\n')
      const tool = createTemplateTraceTool(root)
      const args = { path: 'unit.ini', field: '[attack] maxAttackRange' }
      const inherited = await tool.execute('trace', args)
      expect(inherited.details).toMatchObject({ field: { status: 'missing' } })
      expect(textOf(inherited)).toContain('later.template:2 节继承被跳过')
      expect(textOf(inherited)).toContain('all-units.template:2 节继承被跳过')
      await fs.appendFile(path.join(root, 'unit.ini'), 'dont_load: true\n')
      const disabled = await tool.execute('trace', args)
      expect(disabled.details).toMatchObject({ field: { status: 'notLoaded' } })
      expect(textOf(disabled)).not.toContain('all-units.template')
    })

    it('字段追踪：未核验内置模板、节引用或多行值时，不确认低优先级值', async () => {
      await fs.writeFile(path.join(root, 'unit.ini'), '[core]\ncopyFrom: base.template, CORE:game.template\n')
      await fs.writeFile(path.join(root, 'base.template'), '[core]\nname: inherited\n')
      const tool = createTemplateTraceTool(root)
      const userField = { path: 'unit.ini', field: '[core] name' }
      const external = await tool.execute('trace', userField)
      expect(external.details).toMatchObject({ field: { status: 'incomplete' } })
      expect(textOf(external)).toContain('base.template:2 候选声明：[core] name = inherited')
      expect(textOf(external)).not.toContain('选中的原始声明')
      await fs.writeFile(path.join(root, 'unit.ini'), '[core]\n@copyFromSection: template_core\n[template_core]\nname: inherited\n')
      expect((await tool.execute('trace', userField)).details).toMatchObject({ field: { status: 'incomplete' } })
      await fs.writeFile(path.join(root, 'unit.ini'), '[core]\ncopyFrom: base.template\nname: """line 1\nline 2"""\n')
      const multiline = await tool.execute('trace', userField)
      expect(multiline.details).toMatchObject({ field: { status: 'incomplete' } })
      expect(textOf(multiline)).toContain('unit.ini:3 [core] name 为多行值，未展开')
    })

    it('区分缺失、循环、不可追踪的路径，不中断其他分支', async () => {
      await fs.writeFile(path.join(root, 'unit.ini'), '[core]\ncopyFrom: ../escape.template, CORE:../escape.template, missing.template, base.template\n')
      await fs.writeFile(path.join(root, 'base.template'), '[core]\ncopyFrom: unit.ini\n')
      const out = textOf(await createTemplateTraceTool(root).execute('trace', { path: 'unit.ini' }))
      expect(out).toContain('base.template:2 copyFrom → unit.ini（循环引用）')
      expect(out).toContain('missing.template（文件不存在）')
      expect(out).toContain('../escape.template（不是可追踪的项目内模板路径）')
      expect(out).toContain('CORE:../escape.template（不是可追踪的项目内模板路径）')
      await expectRejected(createTemplateTraceTool(root).execute('trace', { path: '../escape.template' }))
    })

    it('直接审查模板不添加目录模板，结果过多时明确提示截断', async () => {
      await fs.writeFile(path.join(root, 'all-units.template'), '')
      await fs.writeFile(path.join(root, 'direct.template'), `[core]\ncopyFrom: ${Array.from({ length: 41 }, (_, index) => `CORE:t${index}.template`).join(',')}\n`)
      const result = await createTemplateTraceTool(root).execute('trace', { path: 'direct.template' })
      expect(result.details).toMatchObject({ truncated: true })
      expect(textOf(result)).not.toContain('all-units.template')
      expect(textOf(result)).toContain('结果已截断')
      expect(textOf(result).match(/游戏内置模板/g)).toHaveLength(40)
    })
  })

  describe('listProject', () => {
    it('列出目录内容（目录/文件标记，深度 1）', async () => {
      await fs.mkdir(path.join(root, 'units'))
      await fs.writeFile(path.join(root, 'mod-info.txt'), 'hello', 'utf8')
      const out = await createListProjectTool(root).execute('id', {})
      const text = textOf(out)
      expect(text).toContain('[目录] units/')
      expect(text).toContain('[文件] mod-info.txt')
    })

    it('空目录提示；子路径可指定', async () => {
      await fs.mkdir(path.join(root, 'empty'))
      const empty = textOf(await createListProjectTool(root).execute('id', { path: 'empty' }))
      expect(empty).toContain('（空目录）')
    })

    it('路径穿越拒绝', async () => {
      await expectRejected(createListProjectTool(root).execute('id', { path: '../outside' }))
    })
  })

  describe('readFile', () => {
    it('读取文件内容（相对路径）', async () => {
      await fs.mkdir(path.join(root, 'units'))
      await fs.writeFile(path.join(root, 'units', 'a.txt'), '内容一\n内容二', 'utf8')
      const result = await createReadFileTool(root).execute('id', { path: 'units/./a.txt' })
      expect(textOf(result)).toBe('内容一\n内容二')
      expect(result.details).toMatchObject({ diskRead: { source: 'disk', path: 'units/a.txt', truncated: false } })
    })

    it('BOM 剥离', async () => {
      await fs.writeFile(path.join(root, 'bom.txt'), '\uFEFF带BOM内容', 'utf8')
      const out = textOf(await createReadFileTool(root).execute('id', { path: 'bom.txt' }))
      expect(out).toBe('带BOM内容')
      expect(out).not.toContain('\uFEFF')
    })

    it('超长内容截断并标注', async () => {
      await fs.writeFile(path.join(root, 'long.txt'), 'x'.repeat(25000), 'utf8')
      const result = await createReadFileTool(root).execute('id', { path: 'long.txt' })
      expect(textOf(result)).toContain('内容过长已截断')
      expect(textOf(result).length).toBeLessThan(21000)
      expect(result.details).toMatchObject({ diskRead: { source: 'disk', path: 'long.txt', truncated: true } })
      expect(result.details).not.toHaveProperty('diskRead.range')
    })

    it('无行参数时仍按 20,000 字符截断，而不是缩成 200 行', async () => {
      const lines = Array.from({ length: 800 }, (_, index) => `${index + 1}:${'x'.repeat(30)}`)
      const content = lines.join('\r\n')
      await fs.writeFile(path.join(root, 'many-lines.txt'), content, 'utf8')
      const out = textOf(await createReadFileTool(root).execute('id', { path: 'many-lines.txt' }))
      expect(out.slice(0, 20_000)).toBe(content.slice(0, 20_000))
      expect(out.slice(20_000)).toContain('内容过长已截断')
    })

    it('文件头预览不会在 20,000 字符边界留下半个 CRLF', async () => {
      const prefix = 'x'.repeat(19_999)
      await fs.writeFile(path.join(root, 'crlf.txt'), `${prefix}\r\nnext`, 'utf8')
      const result = await createReadFileTool(root).execute('id', { path: 'crlf.txt' })
      expect(textOf(result).slice(19_998)).toMatch(/^x\n[^\r]*内容过长已截断/)
      expect(result.details).toMatchObject({ diskRead: { truncated: true } })
      expect(result.details).not.toHaveProperty('diskRead.range')
    })

    it('按原文件行号读取长文件 20,000 字符之后的内容', async () => {
      const lines = Array.from({ length: 320 }, (_, index) =>
        index < 240 ? `# ${'x'.repeat(100)}` : `[section${index + 1}] value${index + 1}`)
      await fs.writeFile(path.join(root, 'long-unit.ini'), lines.join('\r\n'), 'utf8')
      const result = await createReadFileTool(root).execute('id', {
        path: 'long-unit.ini',
        startLine: 241,
        endLine: 243,
      })
      expect(textOf(result)).toBe('[section241] value241\r\n[section242] value242\r\n[section243] value243')
      expect(result.details).toMatchObject({ diskRead: { truncated: false, range: { startLine: 241, endLine: 243, totalLines: 320 } } })
    })

    it('混合 CR、LF 和 CRLF 时保留换行字节并按同一行号续读', async () => {
      const fullLine = 'x'.repeat(19_998)
      await fs.writeFile(path.join(root, 'old-unit.ini'), `a\r${fullLine}\r\n[attack]\nmaxAttackRange: 120\r`, 'utf8')
      const tool = createReadFileTool(root)
      const first = await tool.execute('id', { path: 'old-unit.ini', startLine: 1 })
      expect(textOf(first)).toBe(`a\r${fullLine}\n...（内容过长已截断，返回第 1-2 行，共 5 行；可从第 3 行续读）`)
      expect(first.details).toMatchObject({ diskRead: { truncated: true, range: { startLine: 1, endLine: 2, totalLines: 5 } } })
      const second = await tool.execute('id', { path: 'old-unit.ini', startLine: 3 })
      expect(textOf(second)).toBe('[attack]\nmaxAttackRange: 120\r')
      expect(second.details).toMatchObject({ diskRead: { truncated: false, range: { startLine: 3, endLine: 5, totalLines: 5 } } })
    })

    it.each(['\r', '\r\n'])('字符上限落在换行处（%j）时不返回半个换行符', async (eol) => {
      const firstLine = 'x'.repeat(19_999)
      await fs.writeFile(path.join(root, 'edge.ini'), `${firstLine}${eol}next`, 'utf8')
      const result = await createReadFileTool(root).execute('id', { path: 'edge.ini', startLine: 1 })
      expect(textOf(result)).toBe(`${firstLine}\n...（内容过长已截断，返回第 1-1 行，共 2 行；可从第 2 行续读）`)
      expect(result.details).toEqual({ size: firstLine.length + eol.length + 4, diskRead: { source: 'disk', path: 'edge.ini', truncated: true, range: { startLine: 1, endLine: 1, totalLines: 2 } } })
    })

    it('行范围默认最多 200 行，并拒绝反向或越界起始行', async () => {
      await fs.writeFile(path.join(root, 'ranges.txt'), Array.from({ length: 250 }, (_, i) => `line${i + 1}`).join('\n'), 'utf8')
      const limited = await createReadFileTool(root).execute('id', { path: 'ranges.txt', startLine: 1, endLine: 250 })
      expect(textOf(limited)).toContain('line200')
      expect(textOf(limited)).not.toContain('line201')
      expect(limited.details).toMatchObject({ diskRead: { truncated: true, range: { startLine: 1, endLine: 200, totalLines: 250 } } })
      const firstPage = await createReadFileTool(root).execute('id', { path: 'ranges.txt', startLine: 1 })
      expect(textOf(firstPage)).toContain('从第 201 行续读')
      const lastPage = await createReadFileTool(root).execute('id', { path: 'ranges.txt', startLine: 201 })
      expect(lastPage.details).toMatchObject({ diskRead: { truncated: false, range: { startLine: 201, endLine: 250 } } })
      await expect(createReadFileTool(root).execute('id', { path: 'ranges.txt', startLine: 20, endLine: 19 })).rejects.toThrow('endLine 不能小于 startLine')
      await expect(createReadFileTool(root).execute('id', { path: 'ranges.txt', startLine: 251 })).rejects.toThrow('起始行超出文件范围')
    })

    it('字符上限比行数上限先到时，从第一个未读完整的原文件行续读', async () => {
      const longLine = 'x'.repeat(21_000)
      await fs.writeFile(path.join(root, 'mixed.ini'), `[core]\r\n${longLine}\r\n[attack]`, 'utf8')
      const tool = createReadFileTool(root)
      const first = await tool.execute('id', { path: 'mixed.ini', startLine: 1, endLine: 300 })
      expect(textOf(first)).toContain('从第 2 行续读')
      expect(first.details).toMatchObject({ diskRead: { truncated: true, range: { startLine: 1, endLine: 1, totalLines: 3 } } })
      const second = await tool.execute('id', { path: 'mixed.ini', startLine: 2 })
      expect(textOf(second)).toContain('仅返回了行首，其后可从第 3 行继续读')
      expect(second.details).toMatchObject({ diskRead: { truncated: true, range: { startLine: 2, endLine: 2, partialLine: true } } })
      const third = await tool.execute('id', { path: 'mixed.ini', startLine: 3 })
      expect(textOf(third)).toBe('[attack]')
    })

    it('超大文件（>64MB）拒绝读取并提示', async () => {
      const file = path.join(root, 'big.txt')
      await fs.writeFile(file, '', 'utf8')
      await fs.truncate(file, 65 * 1024 * 1024) // 稀疏文件：瞬间创建 65MB 逻辑大小
      const out = textOf(await createReadFileTool(root).execute('id', { path: 'big.txt' }))
      expect(out).toContain('文件过大')
    })

    it('路径穿越与绝对路径拒绝', async () => {
      await expectRejected(createReadFileTool(root).execute('id', { path: '../secret.txt' }))
      await expectRejected(createReadFileTool(root).execute('id', { path: 'C:\\Windows\\win.ini' }))
    })
  })

  describe('searchInProject', () => {
    it('递归查找单位和模板，返回区分同名文件的相对路径', async () => {
      await fs.mkdir(path.join(root, 'units', 'heavy'), { recursive: true })
      await fs.mkdir(path.join(root, 'templates'))
      await fs.writeFile(path.join(root, 'units', 'heavy', 'Tank.ini'), '[core]\nname: heavyTank', 'utf8')
      await fs.writeFile(path.join(root, 'templates', 'Tank.ini'), '', 'utf8')
      await fs.writeFile(path.join(root, 'mod-info.txt'), 'tank', 'utf8')
      const tool = createSearchTool(root)
      const result = await tool.execute('id', { query: ' tank ' })
      expect(textOf(result)).toBe('找到 2 个文件：\ntemplates/Tank.ini\nunits/heavy/Tank.ini')
      expect(result.details).toEqual({ source: 'disk', query: 'tank', matches: ['templates/Tank.ini', 'units/heavy/Tank.ini'], truncated: false })
      const narrowed = textOf(await tool.execute('id', { query: 'units\\heavy\\tank' }))
      expect(narrowed).toBe('找到 1 个文件：\nunits/heavy/Tank.ini')
      const read = await createReadFileTool(root).execute('id', { path: 'units/heavy/Tank.ini' })
      expect(textOf(read)).toContain('name: heavyTank')
    })

    it('关键词命中太多时只返回有限路径，提示缩小范围', async () => {
      await Promise.all(Array.from({ length: 41 }, (_, index) => fs.writeFile(path.join(root, `tank-${index}.ini`), '')))
      const result = await createSearchTool(root).execute('id', { query: 'tank' })
      const details = result.details as import('../src/types/ai').AiProjectFileSearch
      expect(details).toMatchObject({ source: 'disk', query: 'tank', truncated: true })
      expect(details.matches).toHaveLength(40)
      expect(textOf(result).split('\n').slice(1, -1)).toEqual(details.matches)
      expect(textOf(result)).toContain('缩小范围')
      const blank = await createSearchTool(root).execute('id', { query: ' ' })
      expect(textOf(blank)).toBe('请输入搜索关键词')
      expect(blank.details).toEqual({ ok: false })
    })

    it('无匹配时给出确认完成的空结果，取消时不假装扫描完成', async () => {
      const tool = createSearchTool(root)
      const result = await tool.execute('id', { query: 'zzz' })
      expect(textOf(result)).toContain('未找到')
      expect(result.details).toEqual({ source: 'disk', query: 'zzz', matches: [], truncated: false })
      const controller = new AbortController()
      controller.abort()
      await expect(tool.execute('id', { query: 'zzz' }, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    })
  })

  describe('sectionOutline', () => {
    it('提取节名与行号', async () => {
      await fs.writeFile(
        path.join(root, 'unit.ini'),
        '[core]\nname = "a"\n\n[attack]\nrange = 100\n[turret_1]\nprojectile:1\n',
        'utf8',
      )
      const result = await createOutlineTool(root).execute('id', { path: 'unit.ini' })
      expect(textOf(result)).toBe('[core] 第 1 行\n[attack] 第 4 行\n[turret_1] 第 6 行')
      expect(result.details).toEqual({ source: 'disk', path: 'unit.ini', startLine: 1,
        sections: [{ name: 'core', line: 1 }, { name: 'attack', line: 4 }, { name: 'turret_1', line: 6 }],
      })
    })

    it('大纲不把三引号文本内的伪节当配置，且换行与磁盘诊断一致', async () => {
      const content = '\uFEFF[core]\r# 注释里的 """ 不是开头\rdisplayDescription: """\r[attack]\r\n# 字符串内的 """\n[movement]\rmoveSpeed: 错误'
      await fs.writeFile(path.join(root, 'legacy.ini'), content, 'utf8')
      const outline = await createOutlineTool(root).execute('id', { path: 'legacy.ini' })
      expect(textOf(outline)).toBe('[core] 第 1 行\n[movement] 第 6 行')
      const diagnostics = await createRustDiagnosticsTool(root).execute('id', { path: 'legacy.ini' })
      expect(diagnostics.details).toMatchObject({ diagnostics: [{ line: 7, severity: 'error' }] })
    })

    it('未闭合的三引号会说明后续节未解析', async () => {
      await fs.writeFile(path.join(root, 'unclosed.template'), '[core]\ndisplayDescription: """开始\n[attack]\n', 'utf8')
      const outline = await createOutlineTool(root).execute('id', { path: 'unclosed.template' })
      expect(textOf(outline)).toBe('[core] 第 1 行\n第 2 行：多行字符串缺少结尾的 """')
      expect(outline.details).toMatchObject({ sections: [{ name: 'core', line: 1 }],
        parseError: { line: 2, message: '多行字符串缺少结尾的 """' },
      })
    })

    it('用下一节的真实行号续页，不重复或漏掉节', async () => {
      const sections = Array.from({ length: 82 }, (_, i) => `[action_${i + 1}]\r\ntext: value\r\n`).join('')
      await fs.writeFile(path.join(root, 'many.ini'), sections, 'utf8')
      const tool = createOutlineTool(root)
      const first = await tool.execute('id', { path: 'many.ini' })
      const page = first.details as import('../src/types/ai').AiSectionOutline
      expect(page).toMatchObject({ startLine: 1, nextStartLine: 161 })
      expect(page.sections).toHaveLength(80)
      expect(page.sections.at(-1)).toEqual({ name: 'action_80', line: 159 })
      const next = await tool.execute('id', { path: 'many.ini', startLine: page.nextStartLine })
      expect(next.details).toEqual({ source: 'disk', path: 'many.ini', startLine: 161,
        sections: [{ name: 'action_81', line: 161 }, { name: 'action_82', line: 163 }],
      })
    })

    it('指定起始行落在多行字符串内时，仍跳过伪节', async () => {
      await fs.writeFile(path.join(root, 'start.ini'), '[core]\rtext: """\r[fake]\r"""\r[attack]', 'utf8')
      const result = await createOutlineTool(root).execute('id', { path: 'start.ini', startLine: 3 })
      expect(result.details).toEqual({ source: 'disk', path: 'start.ini', startLine: 3, sections: [{ name: 'attack', line: 5 }] })
    })

    it('无节时提示', async () => {
      await fs.writeFile(path.join(root, 'plain.txt'), '没有节\n', 'utf8')
      const out = textOf(await createOutlineTool(root).execute('id', { path: 'plain.txt' }))
      expect(out).toContain('（无节）')
    })
  })

  describe('writeFile', () => {
    it('新建文件（自动建父目录）+ 记录快照（新建 = null 快照）', async () => {
      const out = textOf(await createWriteFileTool(root, snapshots).execute('call-1', { path: 'units/new/a.txt', content: '新内容' }))
      expect(out).toContain('已新增 units/new/a.txt')
      expect(await fs.readFile(path.join(root, 'units', 'new', 'a.txt'), 'utf8')).toBe('新内容')
      const snap = takeSnapshotInfo(snapshots, 'call-1')
      expect(snap?.skipped).toBe(false)
      expect(snap?.id).toBeTruthy()
      // 快照内容为 null（文件不存在时快照）：恢复 = 删除文件
      const entry = await getHistory().getEntry(root, 'units/new/a.txt', snap!.id!)
      expect(entry?.content).toBeNull()
    })

    it('修改已有文件 + 每文件版本累积', async () => {
      await fs.writeFile(path.join(root, 'a.txt'), 'v1', 'utf8')
      await createWriteFileTool(root, snapshots).execute('c1', { path: 'a.txt', content: 'v2' })
      await createWriteFileTool(root, snapshots).execute('c2', { path: 'a.txt', content: 'v3' })
      expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe('v3')
      const history = await getHistory().listHistory(root, 'a.txt')
      expect(history.length).toBe(2)
      const first = await getHistory().getEntry(root, 'a.txt', history[1].id)
      expect(first?.content).toBe('v1')
    })

    it('超大文件快照跳过（skipped=true，不阻断写入）', async () => {
      await fs.writeFile(path.join(root, 'big.txt'), '', 'utf8')
      await fs.truncate(path.join(root, 'big.txt'), 2 * 1024 * 1024 + 1)
      await createWriteFileTool(root, snapshots).execute('c1', { path: 'big.txt', content: '小内容' })
      const snap = takeSnapshotInfo(snapshots, 'c1')
      expect(snap?.skipped).toBe(true)
      expect(snap?.id).toBeUndefined()
      expect(await fs.readFile(path.join(root, 'big.txt'), 'utf8')).toBe('小内容')
    })

    it('路径穿越拒绝（写入前校验，不落盘）', async () => {
      await expectRejected(createWriteFileTool(root, snapshots).execute('c1', { path: '../evil.txt', content: 'x' }))
      expect(await fs.readdir(path.dirname(root))).not.toContain('evil.txt')
    })

    it('超 64MB 内容拒绝并提示', async () => {
      const out = textOf(await createWriteFileTool(root, snapshots).execute('c1', { path: 'huge.txt', content: 'x'.repeat(64 * 1024 * 1024 + 1) }))
      expect(out).toContain('超过 64MB 上限')
    })

    it('takeSnapshotInfo 读取即删除（防表泄漏）', async () => {
      await createWriteFileTool(root, snapshots).execute('c1', { path: 'a.txt', content: 'x' })
      expect(takeSnapshotInfo(snapshots, 'c1')).not.toBeNull()
      expect(takeSnapshotInfo(snapshots, 'c1')).toBeNull()
    })
  })

  describe('applyDiff（M27-1 局部补丁编辑）', () => {
    it('应用补丁：只改 diff 覆盖的行 + 记录快照（撤销入口）', async () => {
      await fs.writeFile(
        path.join(root, 'unit.ini'),
        '[core]\nname = "a"\nmaxHp = 100\n\n[attack]\nrange = 50\n',
        'utf8',
      )
      const diff = '@@ -3,3 +3,3 @@\n maxHp = 100\n-\n+damage = 20\n [attack]\n'
      const out = textOf(await createApplyDiffTool(root, snapshots).execute('call-1', { path: 'unit.ini', diff }))
      expect(out).toContain('已应用补丁到 unit.ini')
      const content = await fs.readFile(path.join(root, 'unit.ini'), 'utf8')
      expect(content).toContain('damage = 20')
      expect(content).toContain('[core]')
      expect(content).not.toContain('damage = 20\n\n[attack]')
      const snap = takeSnapshotInfo(snapshots, 'call-1')
      expect(snap?.skipped).toBe(false)
      expect(snap?.id).toBeTruthy()
    })

    it('上下文不匹配 → 返回错误且文件不变', async () => {
      await fs.writeFile(path.join(root, 'a.ini'), '[core]\nname = "a"\n', 'utf8')
      const diff = '@@ -1,2 +1,2 @@\n xxxx\n name = "a"\n'
      const out = textOf(await createApplyDiffTool(root, snapshots).execute('c1', { path: 'a.ini', diff }))
      expect(out).toContain('diff 应用失败')
      expect(out).toContain('上下文不匹配')
      expect(await fs.readFile(path.join(root, 'a.ini'), 'utf8')).toBe('[core]\nname = "a"\n')
    })

    it('diff 格式非法 → 解析失败提示（不落盘）', async () => {
      await fs.writeFile(path.join(root, 'a.ini'), 'x', 'utf8')
      const out = textOf(await createApplyDiffTool(root, snapshots).execute('c1', { path: 'a.ini', diff: '--- a/x\n+++ b/x\n' }))
      expect(out).toContain('diff 解析失败')
      expect(await fs.readFile(path.join(root, 'a.ini'), 'utf8')).toBe('x')
    })

    it('目标文件不存在 → 提示用 writeFile 新建', async () => {
      const out = textOf(await createApplyDiffTool(root, snapshots).execute('c1', { path: 'missing.ini', diff: '@@ -1,1 +1,1 @@\n-a\n+b\n' }))
      expect(out).toContain('目标文件不存在')
    })

    it('路径穿越拒绝（写前校验）', async () => {
      await fs.writeFile(path.join(root, 'a.ini'), 'x', 'utf8')
      await expectRejected(createApplyDiffTool(root, snapshots).execute('c1', { path: '../evil.ini', diff: '@@ -1,1 +1,1 @@\n-a\n+b\n' }))
    })

    it('diff 片段超上限（>200）拒绝', async () => {
      await fs.writeFile(path.join(root, 'a.ini'), 'x', 'utf8')
      const hunks = Array.from({ length: 201 }, () => `@@ -1,1 +1,1 @@\n-x\n+x`).join('\n')
      const out = textOf(await createApplyDiffTool(root, snapshots).execute('c1', { path: 'a.ini', diff: hunks }))
      expect(out).toContain('片段过多')
    })

    it('BOM 文件：剥离后应用，写回保留 BOM（首行 hunk 可补丁）', async () => {
      await fs.writeFile(path.join(root, 'bom.ini'), '\uFEFF[core]\nname = "a"\nmaxHp = 100\n', 'utf8')
      // 第 1 行 hunk（readFile 工具给 AI 看的内容剥 BOM，AI 按所见内容生成 diff）
      const diff = '@@ -1,1 +1,1 @@\n-[core]\n+[root]\n'
      const out = textOf(await createApplyDiffTool(root, snapshots).execute('c1', { path: 'bom.ini', diff }))
      expect(out).toContain('已应用补丁到 bom.ini')
      const buf = await fs.readFile(path.join(root, 'bom.ini'))
      // BOM 保留（前 3 字节 EF BB BF），首行已替换
      expect(buf[0]).toBe(0xef)
      expect(buf[1]).toBe(0xbb)
      expect(buf[2]).toBe(0xbf)
      expect(buf.subarray(3).toString('utf8')).toBe('[root]\nname = "a"\nmaxHp = 100\n')
    })
  })

  describe('grepInProject（M27-1 项目内容搜索）', () => {
    it('递归搜索命中 文件:行号:内容（大小写不敏感）', async () => {
      await fs.mkdir(path.join(root, 'units'))
      await fs.writeFile(path.join(root, 'units', 'rifle.ini'), '[core]\nname = "步枪手"\nmaxHp = 100\n', 'utf8')
      await fs.writeFile(path.join(root, 'units', 'tank.ini'), '[core]\nname = "坦克"\nmaxHp = 500\n', 'utf8')
      const out = textOf(await createGrepTool(root).execute('id', { query: 'maxhp' }))
      expect(out).toContain('units/rifle.ini:3: maxHp = 100')
      expect(out).toContain('units/tank.ini:3: maxHp = 500')
      expect(out).toContain('找到 2 处匹配')
    })

    it('旧式 CR 配置的普通搜索结果能直接交给分段读取', async () => {
      await fs.writeFile(path.join(root, 'legacy.ini'), '[core]\rname: oldTank\rmaxHp: 500\r[movement]', 'utf8')
      const hit = await createGrepTool(root).execute('id', { query: 'maxhp', path: 'legacy.ini' })
      expect(hit.details).toMatchObject({ hits: [{ path: 'legacy.ini', line: 3, text: 'maxHp: 500' }], incomplete: false })
      const excerpt = await createReadFileTool(root).execute('id', { path: 'legacy.ini', startLine: 3, endLine: 3 })
      expect(textOf(excerpt)).toBe('maxHp: 500')
    })

    it('中文关键词命中；未命中提示', async () => {
      await fs.writeFile(path.join(root, 'a.txt'), '坦克出动\n', 'utf8')
      const hit = textOf(await createGrepTool(root).execute('id', { query: '坦克' }))
      expect(hit).toContain('a.txt:1: 坦克出动')
      const miss = textOf(await createGrepTool(root).execute('id', { query: 'zzz不存在zzz' }))
      expect(miss).toContain('未找到')
    })

    it('跳过 node_modules/.git 等工具链目录', async () => {
      await fs.mkdir(path.join(root, 'node_modules'), { recursive: true })
      await fs.mkdir(path.join(root, '.git'), { recursive: true })
      await fs.writeFile(path.join(root, 'node_modules', 'x.js'), 'secret-payload\n', 'utf8')
      await fs.writeFile(path.join(root, '.git', 'config'), 'secret-payload\n', 'utf8')
      await fs.writeFile(path.join(root, 'units.txt'), 'secret-payload\n', 'utf8')
      const out = textOf(await createGrepTool(root).execute('id', { query: 'secret-payload' }))
      expect(out).toContain('units.txt')
      expect(out).not.toContain('node_modules')
      expect(out).not.toContain('.git')
    })

    it('二进制文件跳过（含 NUL 字节）', async () => {
      await fs.writeFile(path.join(root, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0x61]))
      await fs.writeFile(path.join(root, 'real.txt'), '匹配词\n', 'utf8')
      const out = textOf(await createGrepTool(root).execute('id', { query: '匹配词' }))
      expect(out).toContain('real.txt')
      expect(out).toContain('找到 1 处匹配')
    })

    it('超大文件（>1MB）跳过；maxResults 上限生效', async () => {
      const big = path.join(root, 'big.txt')
      await fs.writeFile(big, '', 'utf8')
      await fs.truncate(big, 2 * 1024 * 1024 + 1)
      // 大小检查先于读取：2MB 稀疏文件直接跳过，不会进入搜索
      for (let i = 0; i < 3; i++) await fs.writeFile(path.join(root, `m${i}.txt`), `needle-${i}\n`, 'utf8')
      const out = textOf(await createGrepTool(root).execute('id', { query: 'needle', maxResults: 2 }))
      expect(out.match(/m\d\.txt/g)?.length ?? 0).toBe(2)
      expect(out).toContain('还有匹配未显示')
    })

    it('超大文本遗漏会标记扫描不完整，但大型二进制资源不会误报', async () => {
      const big = path.join(root, 'oversized.ini')
      await fs.writeFile(path.join(root, 'asset.bin'), Buffer.alloc(1024 * 1024 + 1))
      const binaryOnly = await createGrepTool(root).execute('id', { query: 'needle' })
      expect(binaryOnly.details).toMatchObject({ hits: [], incomplete: false })
      await fs.writeFile(big, `${'# filler\n'.repeat(127_000)}needle: 1\n`, 'utf8')
      const result = await createGrepTool(root).execute('id', { query: 'needle' })
      expect(result.details).toMatchObject({ hits: [], moreMatches: false, incomplete: true })
      expect(textOf(result)).toContain('已扫描部分未找到')
      await expect(createGrepTool(root).execute('id', { query: 'needle', path: 'oversized.ini' })).rejects.toThrow('超过 1 MiB')
    })

    it('按单位内部名定位只返回精确的 [core] name 直接声明，同名位置不合并', async () => {
      await fs.mkdir(path.join(root, 'units'))
      await fs.mkdir(path.join(root, '.ohmytx'))
      const fixture: Record<string, string> = {
        'units/a.ini': '\ufeff[core]\r\n# name: heavyTank\r\nname: old\r\n[core]\r\nname = heavyTank\r\n[graphics]\r\nname: notCore\r\n',
        'units/b.INI': '[core]\ndont_load: False\nname: heavyTank\n',
        'units/disabled.ini': '[core]\nname: heavyTank\ndont_load: 1\n',
        'units/multiline.ini': '[core]\ndescription: """\nname: heavyTank\n"""\nname: other\n',
        'units/other.ini': '[core]\nname: lightTank\naltNames: heavyTank\ndisplayText: heavyTank\nspawnUnits: heavyTank\n[graphics]\nname: heavyTank\n',
        'units/falseMatches.ini': '[Core]\nname: heavyTank\n[core]\nName: heavyTank\nname: HeavyTank\n',
        'units/copy.ini': '[core]\ncopyFrom: base.template\n',
        'units/base.template': '[core]\nname: heavyTank\n',
        'units/desktop.ini': '[core]\nname: heavyTank\n',
        '.ohmytx/backup.ini': '[core]\nname: heavyTank\n',
        'heavyTank.txt': '[core]\nname: heavyTank\n',
      }
      for (const [filename, content] of Object.entries(fixture)) await fs.writeFile(path.join(root, filename), content)
      const tool = createGrepTool(root)
      const result = await tool.execute('id', { query: 'heavyTank', mode: 'unitName' })
      expect(result.details).toMatchObject({
        mode: 'unitName', source: 'disk', query: 'heavyTank', moreMatches: false, incomplete: false,
        hits: [
          { path: 'units/a.ini', line: 5, text: 'name = heavyTank' },
          { path: 'units/b.INI', line: 3, text: 'name: heavyTank' },
        ],
      })
      expect(textOf(result)).toContain('不检查模板继承、别名或游戏运行时注册结果')
      const scoped = await tool.execute('id', { query: 'heavyTank', mode: 'unitName', path: 'units/a.ini', maxResults: 1 })
      expect(scoped.details).toMatchObject({ scope: 'units/a.ini', moreMatches: false, hits: [{ line: 5 }] })
      const limited = await tool.execute('id', { query: 'heavyTank', mode: 'unitName', maxResults: 1 })
      expect(limited.details).toMatchObject({ moreMatches: true, incomplete: false, hits: [{ line: 5 }] })
    })

    it('按完整内部名反查磁盘单位引用，保留配置节和真实行号', async () => {
      await fs.mkdir(path.join(root, 'units'))
      await fs.mkdir(path.join(root, '.ohmytx'))
      const fixture: Record<string, string> = {
        'units/factory.ini': [
          '\ufeff[core]', 'name: heavyTank', '# canBuild_1_name: heavyTank', 'displayText: heavyTank',
          'canBuild_1_name = lightTank, heavyTank', 'builtFrom_name: heavyTank',
          'action_0_whenBuilding_temporarilyConvertTo: heavyTank', 'unitsSpawnedOnDeath: heavyTank',
          'canBuild_00_name: heavyTank', 'canBuild_51_name: heavyTank', 'builtFrom_30_name: heavyTank',
          '[canBuild_upgrade]', 'name: heavyTank, lightTank',
          '[action_deploy]', 'convertTo: heavyTank', 'spawnUnits: drone*2(offsetX=3,offsetY=1), heavyTank*2(offsetX=3)',
          'produceUnits: drone(param=heavyTank), heavyTankMk2, HeavyTank, ${heavyTank}',
          '[hiddenAction_backup]', 'produceUnits: heavyTank', 'spawnUnits：heavyTank',
          '[projectile_drop]', 'spawnUnit: heavyTank*2', '[graphics]', 'spawnUnit: heavyTank',
          'description: """', '[action_example]', 'convertTo: heavyTank', '"""',
        ].join('\r\n'),
        'units/shared.template': '[action_inherit]\nspawnUnits: heavyTank\n',
        'units/preview.txt': '[action_example]\nspawnUnits: heavyTank\n',
        '.ohmytx/backup.ini': '[action_example]\nspawnUnits: heavyTank\n',
      }
      for (const [filename, content] of Object.entries(fixture)) await fs.writeFile(path.join(root, filename), content)
      const tool = createGrepTool(root)
      const params = { query: 'heavyTank', mode: 'unitReference' }
      const result = await tool.execute('id', params)
      expect(result.details).toMatchObject({
        source: 'disk', mode: 'unitReference', query: 'heavyTank', moreMatches: false, incomplete: false,
        hits: [
          { path: 'units/factory.ini', line: 5, section: 'core', text: 'canBuild_1_name = lightTank, heavyTank' },
          { path: 'units/factory.ini', line: 6, section: 'core' },
          { path: 'units/factory.ini', line: 7, section: 'core' },
          { path: 'units/factory.ini', line: 8, section: 'core' },
          { path: 'units/factory.ini', line: 13, section: 'canBuild_upgrade' },
          { path: 'units/factory.ini', line: 15, section: 'action_deploy' },
          { path: 'units/factory.ini', line: 16, section: 'action_deploy' },
          { path: 'units/factory.ini', line: 19, section: 'hiddenAction_backup' },
          { path: 'units/factory.ini', line: 22, section: 'projectile_drop' },
          { path: 'units/shared.template', line: 2, section: 'action_inherit' },
        ],
      })
      expect(textOf(result)).toContain('不解析继承、变量、别名或运行时效果')
      const scoped = await tool.execute('id', { ...params, path: 'units/shared.template', maxResults: 1 })
      expect(scoped.details).toMatchObject({ scope: 'units/shared.template', moreMatches: false, hits: [{ line: 2 }] })
      const limited = await tool.execute('id', { ...params, path: 'units', maxResults: 1 })
      expect(limited.details).toMatchObject({ scope: 'units', moreMatches: true, incomplete: false, hits: [{ line: 5 }] })
      await expect(tool.execute('id', { ...params, path: 'units/preview.txt' })).rejects.toThrow('.ini/.template')
    })

    it('单位引用查找将未核验的多行声明与未命中区分开', async () => {
      await fs.writeFile(path.join(root, 'unit.ini'), '[action_deploy]\nspawnUnits: """\nheavyTank\n"""\n')
      const result = await createGrepTool(root).execute('id', { query: 'heavyTank', mode: 'unitReference' })
      expect(result.details).toMatchObject({ hits: [], moreMatches: false, incomplete: true })
      expect(textOf(result)).toContain('已扫描部分未找到')
    })

    it('单位内部名查找区分未找到直接声明与未核实的多行或非法声明', async () => {
      const unit = path.join(root, 'unit.ini')
      const tool = createGrepTool(root)
      await fs.writeFile(unit, '[core]\nname: old\nname: IGNORE\ncopyFrom: base.template\n')
      const miss = await tool.execute('id', { query: 'old', mode: 'unitName' })
      expect(textOf(miss)).toContain('未找到单位内部名「old」的直接声明')
      expect(miss.details).toMatchObject({ hits: [], incomplete: false })
      for (const content of [
        '[core]\nname: old\nname: """multiline\nvalue"""\n',
        '[core]\nname: old\ndont_load: maybe\n',
        '[core]\nname: old\ndescrip: """never closed\n',
      ]) {
        await fs.writeFile(unit, content)
        const unchecked = await tool.execute('id', { query: 'old', mode: 'unitName' })
        expect(unchecked.details).toMatchObject({ hits: [], incomplete: true })
      }
    })

    it('可只搜索一个配置文件，返回可定位的磁盘行号；刚好达到结果上限不报截断', async () => {
      await fs.mkdir(path.join(root, 'units'))
      await fs.writeFile(path.join(root, 'units', '重坦.ini'), '[core]\r\nname: heavyTank\r\nmaxHp: 800\r\n', 'utf8')
      await fs.writeFile(path.join(root, 'units', 'other.ini'), '[core]\nmaxHp: 300\n', 'utf8')
      const result = await createGrepTool(root).execute('id', { query: 'maxhp', path: 'units/重坦.ini', maxResults: 1 })
      expect(textOf(result)).toContain('units/重坦.ini:3: maxHp: 800')
      expect(textOf(result)).not.toContain('other.ini')
      expect(result.details).toMatchObject({
        source: 'disk', scope: 'units/重坦.ini', query: 'maxhp',
        hits: [{ path: 'units/重坦.ini', line: 3, text: 'maxHp: 800' }], moreMatches: false, incomplete: false,
      })
    })

    it('单文件行数达到扫描上限时，不把未扫描部分当作没有匹配', async () => {
      await fs.writeFile(path.join(root, 'long.ini'), 'other: 1\n'.repeat(5000) + 'maxHp: 500', 'utf8')
      const result = await createGrepTool(root).execute('id', { query: 'maxhp' })
      expect(textOf(result)).toContain('已扫描部分未找到')
      expect(textOf(result)).toContain('扫描不完整')
      expect(result.details).toMatchObject({ hits: [], incomplete: true })
    })

    it('path 前缀限定子目录；路径逃逸拒绝', async () => {
      await fs.mkdir(path.join(root, 'units'))
      await fs.mkdir(path.join(root, 'maps'))
      await fs.writeFile(path.join(root, 'units', 'a.txt'), '搜我\n', 'utf8')
      await fs.writeFile(path.join(root, 'maps', 'b.txt'), '搜我\n', 'utf8')
      const scoped = textOf(await createGrepTool(root).execute('id', { query: '搜我', path: 'units' }))
      expect(scoped).toContain('units/a.txt')
      expect(scoped).not.toContain('maps/b.txt')
      await expectRejected(createGrepTool(root).execute('id', { query: 'x', path: '../outside' }))
    })

    it('过长的命中行保留匹配词附近的文本', async () => {
      await fs.writeFile(path.join(root, 'long.ini'), `text: ${'a'.repeat(160)} HEAVY_TANK ${'b'.repeat(180)}\n`, 'utf8')
      const result = await createGrepTool(root).execute('id', { query: 'heavy_tank' })
      expect(textOf(result)).toContain('long.ini:1: …')
      expect(textOf(result)).toContain(' HEAVY_TANK ')
      expect(textOf(result)).not.toContain('a'.repeat(120))
    })

    it('关键词自动去首尾空白（trim）', async () => {
      await fs.writeFile(path.join(root, 'a.txt'), 'needle-here\n', 'utf8')
      const out = textOf(await createGrepTool(root).execute('id', { query: '  needle-here  ' }))
      expect(out).toContain('a.txt:1: needle-here')
    })
  })

  describe('codeTable', () => {
    it('按英文键查询命中（读真实 public/data/code.json）', async () => {
      const out = textOf(await createCodeTableTool().execute('id', { query: 'maxHp' }))
      expect(out).toContain('maxHp')
      expect(out).toContain('代码表示例（不是项目源码）')
      expect(out).toContain('maxHp:5000')
      expect(out).toContain('生命值:5000')
    })

    it('按中文译名查询命中', async () => {
      const out = textOf(await createCodeTableTool().execute('id', { query: '生命' }))
      expect(out.length).toBeGreaterThan(0)
      // 至少返回了条目（含字段说明文本）
      expect(out).not.toContain('代码表中未找到')
    })

    it('无结果提示', async () => {
      const out = textOf(await createCodeTableTool().execute('id', { query: 'zzz不存在的字段zzz' }))
      expect(out).toContain('代码表中未找到')
    })
  })

  describe('queryReference（M26-3 多源知识检索）', () => {
    it('代码表源：英文键命中（读真实 public/data/code.json）', async () => {
      const out = textOf(await createQueryReferenceTool().execute('id', { query: 'maxHp' }))
      expect(out).toContain('[代码表] maxHp')
      expect(out).toContain('类型:')
      expect(out).toContain('代码表示例（不是项目源码）')
      expect(out).toContain('maxHp:5000')
    })

    it.each(['attack', '[攻击]'])('按节 %s 查询时，字段说明命中与键名命中分开', async (section) => {
      const tool = createQueryReferenceTool()
      const out = textOf(await tool.execute('id', { query: '开火间隔', section }))
      expect(out).toContain('[代码表] shootDelay（攻击间隔）')
      expect(out).toContain('节: attack | 仅说明命中')
      expect(out).not.toContain('[代码表] delay（')
      expect(out).not.toContain('代码表示例')
    })

    it.each(['turret_main', '[炮塔_主炮]'])('命名节 %s 匹配原节类型，精确译名优先', async (section) => {
      const result = await createQueryReferenceTool().execute('id', { query: ' 开火间隔 ', section })
      expect(result.details).toMatchObject({ domain: 'code', section: 'turret' })
      const out = textOf(result)
      expect(out).toMatch(/^\[代码表\] delay（开火间隔）/)
      expect(out).not.toContain('shootDelay')
      expect(out).not.toContain('仅说明命中')
    })

    it('按节匹配字段旧名和多节定义，不扩大到无关节', async () => {
      const tool = createQueryReferenceTool()
      const oldName = textOf(await tool.execute('id', { query: 'turretlimitingAngle', section: 'turret_1' }))
      expect(oldName).toMatch(/^\[代码表\] limitingAngle（/)
      const multi = textOf(await tool.execute('id', { query: 'image', section: 'DECAL_main' }))
      expect(multi).toMatch(/^\[代码表\] image（/)
      expect(multi).toContain('节: graphics,turret,effect,projectile,comment,decal')
      const scopedMiss = textOf(await tool.execute('id', { query: 'maxHp', domain: 'code', section: 'attack' }))
      expect(scopedMiss).toContain('未找到')
      expect(scopedMiss).toContain('[attack]')
    })

    it('逻辑词库源：dialect 词条命中（isFlying，说明含中文）', async () => {
      const out = textOf(await createQueryReferenceTool().execute('id', { query: 'isFlying' }))
      expect(out).toContain('[逻辑词库] isFlying')
      expect(out).toContain('飞行')
      // 中文查询走说明匹配（domain 隔离避免代码表命中挤占上限）
      const zh = textOf(await createQueryReferenceTool().execute('id', { query: '飞行状态', domain: 'logic' }))
      expect(zh).toContain('[逻辑词库] isFlying')
    })

    it('单位库源：中文名命中官方单位', async () => {
      const out = textOf(await createQueryReferenceTool().execute('id', { query: '轰炸机' }))
      expect(out).toContain('[单位] bomber')
      expect(out).toContain('轰炸机')
    })

    it('节源：core 命中核心节（domain 隔离）', async () => {
      const out = textOf(await createQueryReferenceTool().execute('id', { query: 'core', domain: 'section' }))
      expect(out).toContain('[节] core（核心）')
    })

    it('domain 限定：unit 域不返回代码表/词库条目', async () => {
      const out = textOf(await createQueryReferenceTool().execute('id', { query: 'maxHp', domain: 'unit' }))
      expect(out).toContain('未找到')
    })

    it('all 模式多源共存：每源独立上限，代码表不独占（查询 core 同时命中代码表与节）', async () => {
      const out = textOf(await createQueryReferenceTool().execute('id', { query: 'core' }))
      expect(out).toContain('[代码表]')
      expect(out).toContain('[节] core（核心）')
      // all 模式总上限 16 条
      expect(out.match(/^\[/gm)?.length ?? 0).toBeLessThanOrEqual(16)
    })

    it('单域模式超 12 条截断（domain=code）', async () => {
      const out = textOf(await createQueryReferenceTool().execute('id', { query: 'a', domain: 'code' }))
      expect(out).not.toContain('未找到')
      expect(out.match(/^\[代码表\]/gm)?.length ?? 0).toBeLessThanOrEqual(12)
    })

    it('空查询与无结果提示', async () => {
      const empty = textOf(await createQueryReferenceTool().execute('id', { query: '  ' }))
      expect(empty).toContain('请输入查询关键词')
      const none = textOf(await createQueryReferenceTool().execute('id', { query: 'zzz不存在的词zzz' }))
      expect(none).toContain('未找到')
    })
  })

  describe('rustDiagnostics', () => {
    it('复用基础 lint 并标记磁盘来源', async () => {
      await fs.writeFile(path.join(root, 'unit.ini'), '[core]\nmaxHp: 不是数字\n', 'utf8')
      const result = await createRustDiagnosticsTool(root).execute('id', { path: 'unit.ini' })
      const details = result.details as { source: string; path: string; diagnostics: Array<{ severity: string; line: number; column: number }> }
      expect(details.source).toBe('disk')
      expect(details.path).toBe('unit.ini')
      expect(details.diagnostics.some((item) => item.severity === 'error' && item.line === 2 && item.column > 1)).toBe(true)
      expect(textOf(result)).toContain('检查磁盘版本')
    })

    it('行范围用完整配置检查、保留 BOM/CRLF 的磁盘位置，再按范围筛选', async () => {
      await fs.writeFile(path.join(root, 'scoped.ini'), '\uFEFF[core]\r\nname: tank\r\nmaxHp: 无效\r\nprice: 错误', 'utf8')
      const tool = createRustDiagnosticsTool(root)
      const result = await tool.execute('id', { path: 'scoped.ini', startLine: 3, endLine: 3 })
      expect(result.details).toMatchObject({
        source: 'disk', path: 'scoped.ini', range: { startLine: 3, endLine: 3 }, count: 1, truncated: false,
        diagnostics: [{ source: 'disk', severity: 'error', line: 3, column: 7, message: expect.stringContaining('maxHp') }],
      })
      expect(textOf(result)).toContain('磁盘版本第 3–3 行')
      expect(textOf(result)).not.toContain('第 4 行')
      const clean = await tool.execute('id', { path: 'scoped.ini', endLine: 2 })
      expect(clean.details).toMatchObject({ range: { startLine: 1, endLine: 2 }, count: 0, diagnostics: [] })
      expect(textOf(clean)).toBe('磁盘版本第 1–2 行未发现问题。')
      const tail = await tool.execute('id', { path: 'scoped.ini', startLine: 4 })
      expect(tail.details).toMatchObject({ range: { startLine: 4, endLine: 4 }, count: 1 })
    })

    it('按需复用文件内语义检查，能定位格式合法的负血量和负移动速度', async () => {
      const file = path.join(root, 'review.ini')
      const source = '\uFEFF[core]\r\nname: tank\r\n  maxHp: -10\r\n[movement]\r\nmoveSpeed: -1\r\nmaxTurnSpeed: 0'
      await fs.writeFile(file, source, 'utf8')
      const tool = createRustDiagnosticsTool(root)
      const basic = await tool.execute('id', { path: 'review.ini' })
      expect(basic.details).toMatchObject({ count: 0 })
      const review = await tool.execute('id', { path: 'review.ini', includeSemantics: true })
      expect(review.details).toMatchObject({
        semantics: 'direct', count: 2,
        diagnostics: [
          { line: 3, column: 1, severity: 'error', ruleId: 'checkPositiveCoreStats', evidence: '-10', message: expect.stringContaining('负数') },
          { line: 5, column: 1, severity: 'error', ruleId: 'checkPositiveMovementSpeed', evidence: '-1', message: expect.stringContaining('负数') },
        ],
      })
      expect(textOf(review)).toContain('不展开模板或变量')
      const scoped = await tool.execute('id', { path: 'review.ini', includeSemantics: true, startLine: 5, endLine: 5 })
      expect(scoped.details).toMatchObject({ range: { startLine: 5, endLine: 5 }, count: 1, diagnostics: [{ line: 5 }] })
      expect(await fs.readFile(file, 'utf8')).toBe(source)
    })

    it('主进程从本地节名和键名词典识别中文数值声明及禁止加载', async () => {
      const file = path.join(root, 'translated.ini')
      const tool = createRustDiagnosticsTool(root)
      await fs.writeFile(file, '[核心]\n生命值: -1\n[攻击]\nturretTurnSpeed: -2', 'utf8')
      const review = await tool.execute('id', { path: 'translated.ini', includeSemantics: true })
      expect(review.details).toMatchObject({
        semantics: 'direct', count: 2,
        diagnostics: [{ line: 2, ruleId: 'checkPositiveCoreStats' }, { line: 4, ruleId: 'checkPositiveRotateTurnSpeed' }],
      })
      await fs.writeFile(file, '[核心]\n禁止加载: true\n生命值: -1', 'utf8')
      const ignored = await tool.execute('id', { path: 'translated.ini', includeSemantics: true })
      expect(ignored.details).toMatchObject({ semantics: 'not-loaded', diagnostics: [] })
    })

    it('局部语义诊断不把变量、IGNORE 或继承字段当作缺失，不重复报告基础类型错误', async () => {
      await fs.writeFile(path.join(root, 'common.template'), '[core]\ncopyFrom: another.template\nmaxHp: ${hp}\nmass: IGNORE\nradius: 错误\n[movement]\nmoveSpeed: 0\n[turret_main]\nprojectile: inherited_shell', 'utf8')
      const tool = createRustDiagnosticsTool(root)
      const basic = await tool.execute('id', { path: 'common.template' })
      expect(basic.details).toMatchObject({ diagnostics: expect.arrayContaining([{ source: 'disk', severity: 'error', line: 5, column: 8, message: expect.stringContaining('不符合类型'), suggestion: expect.any(String) }]) })
      const result = await tool.execute('id', { path: 'common.template', includeSemantics: true })
      expect(result.details).toEqual({ ...(basic.details as object), semantics: 'direct' })
    })

    it('不加载的单位只保留基础诊断，旧式 CR 换行的行号仍与解析器一致', async () => {
      await fs.writeFile(path.join(root, 'ignored.ini'), '[core]\rdont_load: true\rmaxHp: -10\r[movement]\rmoveSpeed: 错误', 'utf8')
      const result = await createRustDiagnosticsTool(root).execute('id', { path: 'ignored.ini', includeSemantics: true, startLine: 3, endLine: 5 })
      expect(result.details).toMatchObject({ semantics: 'not-loaded', range: { startLine: 3, endLine: 5 }, count: 1, diagnostics: [{ line: 5, message: expect.stringContaining('不符合类型') }] })
      expect(textOf(result)).toContain('已跳过文件内数值语义检查')
    })

    it('拒绝无效或超出磁盘范围的诊断行号，不把它当成无问题', async () => {
      await fs.writeFile(path.join(root, 'unit.ini'), '[core]\nname: tank', 'utf8')
      const tool = createRustDiagnosticsTool(root)
      await expect(tool.execute('id', { path: 'unit.ini', startLine: 0 })).rejects.toThrow('正整数')
      await expect(tool.execute('id', { path: 'unit.ini', endLine: 1.5 })).rejects.toThrow('正整数')
      await expect(tool.execute('id', { path: 'unit.ini', startLine: 2, endLine: 1 })).rejects.toThrow('不能小于')
      await expect(tool.execute('id', { path: 'unit.ini', startLine: 3 })).rejects.toThrow('磁盘文件共 2 行')
      await expect(tool.execute('id', { path: 'unit.ini', startLine: 1, endLine: 3 })).rejects.toThrow('磁盘文件共 2 行')
    })

    it('无问题配置返回空诊断', async () => {
      await fs.writeFile(path.join(root, 'unit.ini'), '[core]\nname: testUnit\nmaxHp: 100\n', 'utf8')
      const result = await createRustDiagnosticsTool(root).execute('id', { path: 'unit.ini' })
      expect((result.details as { diagnostics: unknown[] }).diagnostics).toEqual([])
      expect(textOf(result)).toBe('未发现问题。')
    })

    it('只允许 .ini/.template，且拒绝路径越界', async () => {
      await expect(createRustDiagnosticsTool(root).execute('id', { path: 'unit.txt' })).rejects.toThrow('仅支持')
      await expectRejected(createRustDiagnosticsTool(root).execute('id', { path: '../outside.ini' }))
    })

    it('拒绝指向项目外的 junction/symlink', async () => {
      const outside = path.join(tempParent, 'outside')
      await fs.mkdir(outside)
      await fs.writeFile(path.join(outside, 'unit.ini'), '[core]\nmaxHp: 100\n', 'utf8')
      const link = path.join(root, 'linked')
      try {
        await fs.symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
      } catch {
        return
      }
      await expectRejected(createRustDiagnosticsTool(root).execute('id', { path: 'linked/unit.ini' }))
    })

    it('拒绝过大文件并限制诊断结果数量', async () => {
      const big = path.join(root, 'big.ini')
      await fs.writeFile(big, '', 'utf8')
      await fs.truncate(big, 5 * 1024 * 1024 + 1)
      const rejected = await createRustDiagnosticsTool(root).execute('id', { path: 'big.ini' })
      expect(textOf(rejected)).toContain('文件过大')

      const many = Array.from({ length: 240 }, (_, i) => `key${i}: value`).join('\n')
      await fs.writeFile(path.join(root, 'many.ini'), many, 'utf8')
      const result = await createRustDiagnosticsTool(root).execute('id', { path: 'many.ini' })
      const details = result.details as { count: number; returned: number; truncated: boolean; unsavedEditorTextChecked: boolean }
      expect(details.count).toBeGreaterThan(200)
      expect(details.returned).toBeLessThanOrEqual(200)
      expect(details.truncated).toBe(true)
      expect(details.unsavedEditorTextChecked).toBe(false)
      const late = await createRustDiagnosticsTool(root).execute('id', { path: 'many.ini', startLine: 230, endLine: 235 })
      expect(late.details).toMatchObject({ count: 6, returned: 6, truncated: false })
      expect((late.details as { diagnostics: Array<{ line: number }> }).diagnostics.map((item) => item.line)).toEqual([230, 231, 232, 233, 234, 235])
    })
  })

  describe('generateCheckCases', () => {
    it('合法声明式规则通过并返回摘要', async () => {
      const result = await createGenerateCheckCasesTool().execute('id', {
        targetPath: 'units/a.ini',
        rules: [
          { id: 'hp-range', title: '血量范围', key: 'maxHp', section: 'core', severity: 'warning', check: { type: 'numeric-range', min: 1, max: 10000 } },
          { id: 'name-required', title: '必须有名字', section: 'core', key: 'name', check: { type: 'required-key' } },
        ],
        note: '示例',
      })
      const details = result.details as { ok: boolean; rules: unknown[] }
      expect(details.ok).toBe(true)
      expect(details.rules.length).toBe(2)
      expect(textOf(result)).toContain('已生成 2 条检查用例')
    })

    it('非法检查类型被拒绝并给出错误', async () => {
      const result = await createGenerateCheckCasesTool().execute('id', {
        rules: [{ id: 'bad', title: '坏规则', key: 'x', check: { type: 'evil-script' } }],
      })
      const details = result.details as { ok: boolean; errors: string[] }
      expect(details.ok).toBe(false)
      expect(details.errors.length).toBeGreaterThan(0)
      expect(textOf(result)).toContain('格式有误')
    })

    it('重复 id 被拒绝', async () => {
      const result = await createGenerateCheckCasesTool().execute('id', {
        rules: [
          { id: 'dup', title: '一', key: 'a', check: { type: 'numeric-range', min: 1 } },
          { id: 'dup', title: '二', key: 'b', check: { type: 'numeric-range', min: 1 } },
        ],
      })
      expect((result.details as { ok: boolean }).ok).toBe(false)
    })
  })
})
