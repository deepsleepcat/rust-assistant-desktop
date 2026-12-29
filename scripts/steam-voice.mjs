// Local, file-only Steam voice assets. Run with Node.js on Windows.
// inventory <steam-dir> : refresh the UTF-8 ledger (requires JDK javap on PATH)
// audit <steam-dir>     : compare the ledger against the local Steam sources
// generate              : synthesize only missing active files with Windows PowerShell
// verify [--json]       : validate exact filenames and measure active WAVs only
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseUnitIni } from './gameExtract/parseIni.mjs'
import { parseProperties } from './gameExtract/parseProperties.mjs'

const scripts = path.dirname(fileURLToPath(import.meta.url))
const ledgerPath = path.join(scripts, 'steam-voice-ledger.json')
const voiceRoot = path.join(scripts, '../public/agents/assets/voice')
const jar = 'game-lib.jar'
const enumClass = 'com.corrodinggames.rts.game.units.ar'
const unitsDir = 'assets/units'
const zhProperties = 'assets/translations/Strings_zh_cn.properties'
const expectedSources = { native: 52, ini: 121, dontLoad: 10 }
const audio = {
  synth: 'System.Speech', voice: 'Microsoft Huihui Desktop', culture: 'zh-CN', rate: 0,
  encoding: 'PCM', sampleRate: 22050, bitsPerSample: 16, channels: 1, peakLimitDbfs: -18,
}
const categories = {
  land: '地面单位', air: '空中单位', sea: '海上单位', amphibious: '两栖单位',
  building: '建筑', experimental: '实验单位', experimental_land: '地面实验单位',
  experimental_air: '空中实验单位', experimental_sea: '海上实验单位',
  experimental_amphibious: '两栖实验单位', experimental_building: '实验建筑',
  other: '其他单位', mixed: '混合部队',
}
// Enemy damage is announced once per continuous engagement, on its first actual hit.
// The alert can stand alone or be followed by the friendly victim's name.
const events = {
  enemy_spotted: '发现敌方', enemy_damage: '我方单位受到攻击', construction_complete: '建造完成',
  unit_produced: '生产完成', unit_destroyed: '我方损失', enemy_destroyed: '已击毁敌方',
}
// Optional leftovers from the old numbered pack, not inputs to synthesis or WAV checks.
const legacyFiles = new Set([
  'event/attack_wave.wav', 'wave/intro.wav', 'wave/outro.wav',
  ...Array.from({ length: 100 }, (_, n) => `number/${n}.wav`),
])
const digits = '零一二三四五六七八九'

// Only used when neither displayLocaleKey nor the exact name yields Chinese in zh_cn.
// Variant names retain the parent name when known, with a suffix to clarify state.
const manual = {
  fogRevealer: '迷雾揭示器', damagingBorder: '伤害边界', zoneMarker: '区域标记',
  editorOrBuilder: '沙盒编辑器', dummyNonUnitWithTeam: '阵营占位对象',
  aaBeamGunship_afterburn: '防空激光射束战机，加力状态',
  c_amphibiousJet: '两栖喷气机', c_amphibiousJet_transition: '两栖喷气机，切换状态',
  c_amphibiousJet_underwater: '两栖喷气机，潜航状态',
  bugGeneratorN: '虫族发生器', bugGeneratorNT2: '二级虫族发生器', bugMeleeT31: '阿尔法杀手虫',
  bugPickup: '运输虫', bugWasp: '黄蜂虫', bugRangedT2: '二级远程虫', bugBee: '蜂虫',
  bugExtractor: '虫族资源抽取器', bugExtractorT2: '二级虫族资源抽取器', bugFly: '飞虫',
  bugGenerator: '虫族发生器', bugGeneratorT2: '二级虫族发生器',
  bugMelee: '近战虫', bugMeleeLarge: '大型近战虫', bugMeleeSmall: '小型近战虫',
  bugNest: '虫巢', bugRanged: '远程虫', bugSpore: '孢子虫', bugTurret: '虫族炮塔',
  laboratory: '实验室', mechFlyingLanded: '飞行机甲，着陆状态', mechFlyingTakeoff: '飞行机甲，起飞状态',
  flare_10s: '照明弹', missing: '缺失单位占位', modularSpider_nonEmpty: '模块化蜘蛛，已装配',
  nautilusSubmarineLand: '鹦鹉螺号，陆行状态', nautilusSubmarineSurface: '鹦鹉螺号，浮航状态',
  robotCrab: '侦察机器蟹', robotCrabWater: '侦察机器蟹，水上状态', crystal_mid: '中型水晶',
}

const utf8 = new TextDecoder('utf-8', { fatal: true })
const safeKey = /^[A-Za-z0-9_-]+$/
const han = /\p{Script=Han}/u
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const json = data => `${JSON.stringify(data, null, 2)}\n`
const slash = relativePath => relativePath.split(path.sep).join('/')
function requireThat(condition, message) {
  if (!condition) throw new Error(message)
}

function entries(dir) {
  return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1)
}

function filesBelow(dir) {
  return entries(dir).flatMap(entry => {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) return filesBelow(file)
    requireThat(entry.isFile(), `Not a regular file: ${file}`)
    return [file]
  })
}

function toSpokenName(zhName) {
  // Retain the exact source translation separately. Pronounce tiers as Chinese,
  // and normalize UI-only punctuation or Latin tokens for zh-CN synthesis.
  return zhName.replace(/^T([123])\s*-\s*(.+)$/u, (_, tier, name) => `${digits[tier]}级${name}`)
    .replace(/(.+?)\s*T([123])$/u, (_, name, tier) => `${digits[tier]}级${name}`)
    .replace(/^AA\s*/u, '防空').replace(/墙\s*\(V\)/u, '纵向墙').replace(/\.{3}$/u, '')
}

function buildLedger(steam) {
  const propsBytes = readFileSync(path.join(steam, zhProperties))
  const props = parseProperties(utf8.decode(propsBytes))
  const native = execFileSync('javap', ['-c', '-p', '-classpath', path.join(steam, jar), enumClass], {
    encoding: 'utf8', windowsHide: true,
  }).replaceAll('\r', '')
  const initializer = native.slice(native.indexOf('  static {};'))
  requireThat(native.includes('  static {};') && /java\.lang\.String v\(\);\n\s*Code:\n\s*0: aload_0\n[^\n]*Method name:\(\)Ljava\/lang\/String;\n\s*4: areturn/.test(native), 'Cannot confirm native v() returns the enum name')
  const keys = [...initializer.matchAll(/\/\/ String (\w+)\s*\n.*\n.*Method com\/corrodinggames\/rts\/game\/units\/ar\$\d+\."<init>"/g)].map(match => match[1])
  const seenManual = new Set()
  function candidate(type, key, source, localeKey = key) {
    requireThat(safeKey.test(key), `Unsafe internal unit key: ${key}`)
    const tried = [...new Set([localeKey, key])].map(locale => {
      const property = `units.${locale}.name`
      return { property, value: props.get(property) ?? null }
    })
    const zh = tried.find(result => result.value && han.test(result.value))
    if (!zh) seenManual.add(key)
    const zhName = zh?.value ?? (Object.hasOwn(manual, key) ? manual[key] : null)
    requireThat(zhName, `Missing manual Chinese name: ${key}`)
    return {
      type, key, source, zhStatus: zh ? 'official' : 'manual', zhProperty: zh?.property ?? null,
      zhLookups: tried, zhName, spoken: toSpokenName(zhName), wav: `unit/${key}.wav`,
    }
  }
  const nativeRows = keys.map((key, enumIndex) => candidate('native', key, { enumIndex }))
  const iniRows = []
  const excludedIni = []
  for (const file of filesBelow(path.join(steam, unitsDir)).filter(file => /\.ini$/i.test(file))) {
    const bytes = readFileSync(file)
    const core = Object.fromEntries(parseUnitIni(utf8.decode(bytes)).filter(row => row.section === 'core').map(row => [row.key, row.value]))
    const source = { file: slash(path.relative(steam, file)), sha256: sha256(bytes) }
    if (core.dont_load?.toLowerCase() === 'true') {
      excludedIni.push({ ...source, coreName: core.name ?? null, reason: '[core] dont_load: true' })
      continue
    }
    requireThat(core.name && core.name.toUpperCase() !== 'NULL', `Non-dont_load INI has no actual [core] name: ${file}`)
    source.displayLocaleKey = core.displayLocaleKey ?? null
    source.altNames = core.altNames ?? null
    source.overrideAndReplace = core.overrideAndReplace ?? null
    source.copyFrom = core.copyFrom ?? null
    iniRows.push(candidate('ini', core.name, source, core.displayLocaleKey || core.name))
  }
  requireThat(Object.keys(manual).every(key => seenManual.has(key)), 'Unused manual name: review changed Steam translations or inventory')
  requireThat(nativeRows.length === expectedSources.native && iniRows.length === expectedSources.ini && excludedIni.length === expectedSources.dontLoad,
    `Unexpected source counts: ${nativeRows.length} native, ${iniRows.length} INI, ${excludedIni.length} dont_load`)
  const units = [...nativeRows, ...iniRows]
  const ledger = {
    schemaVersion: 1,
    sources: {
      nativeEnum: { file: jar, class: enumClass, keyMethod: 'v() -> name()', sha256: sha256(readFileSync(path.join(steam, jar))) },
      ini: { directory: unitsDir, key: '[core] name', skipped: '[core] dont_load: true', aliasesAreKeys: false },
      zhCn: { file: zhProperties, sha256: sha256(propsBytes), lookup: 'units.<displayLocaleKey>.name then units.<exact key>.name; accept Chinese values only' },
    },
    audio,
    counts: {
      native: nativeRows.length, ini: iniRows.length, excludedIni: excludedIni.length,
      officialZh: units.filter(row => row.zhStatus === 'official').length,
      manualZh: units.filter(row => row.zhStatus === 'manual').length,
    },
    units, excludedIni, categories, events,
  }
  clipsFrom(ledger)
  return ledger
}

function clipsFrom(ledger) {
  requireThat(ledger.schemaVersion === 1 && json(ledger.audio) === json(audio), 'Invalid ledger schema or audio parameters')
  const tally = type => ledger.units.filter(row => row.type === type).length
  requireThat(ledger.units.length === expectedSources.native + expectedSources.ini && tally('native') === expectedSources.native
    && tally('ini') === expectedSources.ini && ledger.excludedIni.length === expectedSources.dontLoad, 'Invalid ledger inventory counts')
  const clips = ledger.units.map(row => {
    requireThat(safeKey.test(row.key) && row.wav === `unit/${row.key}.wav`, `Invalid unit key/path: ${row.key}`)
    return { file: row.wav, text: row.spoken }
  })
  requireThat(!Object.hasOwn(ledger, 'wave') && !Object.hasOwn(ledger, 'numbers'), 'Ledger contains retired wave or number rows')
  for (const [dir, expected, values] of [
    ['category', categories, ledger.categories], ['event', events, ledger.events],
  ]) {
    const keys = Object.keys(expected)
    requireThat(values && keys.length === Object.keys(values).length && keys.every(key => values[key] === expected[key]),
      `Invalid ${dir} keys or speech text`)
    for (const key of keys) clips.push({ file: `${dir}/${key}.wav`, text: values[key] })
  }
  const filenames = new Set()
  for (const { file, text } of clips) {
    // Windows resolves equivalent casing to the same file. Never silently merge them.
    requireThat(!filenames.has(file.toLowerCase()), `Duplicate or case-colliding WAV path: ${file}`)
    requireThat(typeof text === 'string' && han.test(text), `Missing Chinese speech text for ${file}`)
    filenames.add(file.toLowerCase())
  }
  return clips
}

const fileOnlyPowerShell = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$stage = $env:OHMYTX_VOICE_STAGE
$utf8 = [System.Text.UTF8Encoding]::new($false, $true)
$job = [System.IO.File]::ReadAllText([System.IO.Path]::Combine($stage, 'job.json'), $utf8) | ConvertFrom-Json
Add-Type -AssemblyName System.Speech
$format = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(
    [int]$job.audio.sampleRate, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$synth = [System.Speech.Synthesis.SpeechSynthesizer]::new()
try {
    # Never speak with the default output or fall back to another voice.
    $synth.SetOutputToNull()
    $synth.SelectVoice([string]$job.audio.voice)
    if ($synth.Voice.Name -cne $job.audio.voice -or $synth.Voice.Culture.Name -cne $job.audio.culture) {
        throw 'The exact offline zh-CN voice was not selected.'
    }
    $synth.Rate = [int]$job.audio.rate
    $synth.Volume = 100
    for ($i = 0; $i -lt $job.clips.Count; $i++) {
        $file = [System.IO.Path]::Combine($stage, ("raw-{0}.wav" -f $i))
        $synth.SetOutputToWaveFile($file, $format)
        $synth.Speak([string]$job.clips[$i].text)
        $synth.SetOutputToNull()
    }
} finally {
    $synth.Dispose()
}
`

function readPcm(wav, label) {
  requireThat(wav.length >= 44 && wav.toString('ascii', 0, 4) === 'RIFF' && wav.toString('ascii', 8, 12) === 'WAVE'
    && wav.readUInt32LE(4) === wav.length - 8, `${label}: invalid RIFF/WAVE length or header`)
  let fmt, data
  for (let offset = 12; offset < wav.length;) {
    requireThat(offset + 8 <= wav.length, `${label}: truncated chunk header`)
    const name = wav.toString('ascii', offset, offset + 4)
    const length = wav.readUInt32LE(offset + 4)
    const start = offset + 8
    offset = start + length + (length % 2)
    requireThat(offset <= wav.length, `${label}: truncated ${name} chunk`)
    if (name === 'fmt ') {
      requireThat(!fmt, `${label}: duplicate fmt chunk`)
      fmt = wav.subarray(start, start + length)
    } else if (name === 'data') {
      requireThat(!data, `${label}: duplicate data chunk`)
      data = wav.subarray(start, start + length)
    }
  }
  requireThat(fmt?.length >= 16 && fmt.readUInt16LE(0) === 1 && fmt.readUInt16LE(2) === audio.channels
    && fmt.readUInt32LE(4) === audio.sampleRate && fmt.readUInt16LE(14) === audio.bitsPerSample
    && fmt.readUInt16LE(12) === 2 && fmt.readUInt32LE(8) === audio.sampleRate * 2,
  `${label}: expected mono PCM16 at ${audio.sampleRate} Hz`)
  requireThat(data?.length > 0 && data.length % 2 === 0, `${label}: empty or incomplete PCM samples`)
  return data
}

function samplePeak(pcm) {
  let peak = 0
  for (let i = 0; i < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)))
  return peak
}
const maxPeak = Math.floor(32768 * 10 ** (audio.peakLimitDbfs / 20))
const dbfs = peak => Number((20 * Math.log10(peak / 32768)).toFixed(4))

function capPeak(wav, label) {
  const pcm = readPcm(wav, label)
  const peak = samplePeak(pcm)
  requireThat(peak > 0, `${label}: silent synthesis`)
  // Only reduce as needed; do not apply a second arbitrary gain or amplify quieter clips.
  const factor = Math.min(1, maxPeak / peak)
  const result = Buffer.alloc(44 + pcm.length)
  result.write('RIFF', 0)
  result.writeUInt32LE(result.length - 8, 4)
  result.write('WAVEfmt ', 8)
  result.writeUInt32LE(16, 16)
  result.writeUInt16LE(1, 20)
  result.writeUInt16LE(audio.channels, 22)
  result.writeUInt32LE(audio.sampleRate, 24)
  result.writeUInt32LE(audio.sampleRate * 2, 28)
  result.writeUInt16LE(2, 32)
  result.writeUInt16LE(audio.bitsPerSample, 34)
  result.write('data', 36)
  result.writeUInt32LE(pcm.length, 40)
  for (let i = 0; i < pcm.length; i += 2) result.writeInt16LE(Math.trunc(pcm.readInt16LE(i) * factor), 44 + i)
  return result
}

function inspectInventory(root, clips, allowLegacy) {
  const expected = new Set(clips.map(clip => clip.file))
  const found = filesBelow(root).map(file => slash(path.relative(root, file)))
  const names = new Set(found)
  const missing = clips.filter(({ file }) => !names.has(file))
  const extra = found.filter(file => !expected.has(file) && !(allowLegacy && legacyFiles.has(file)))
  requireThat(!extra.length, `Unexpected files in ${root}: ${extra.join(', ')}`)
  return missing
}

function verify(root, clips, allowLegacy = false) {
  const missing = inspectInventory(root, clips, allowLegacy)
  requireThat(!missing.length, `Missing active files in ${root}: ${missing.map(({ file }) => file).join(', ')}`)
  const metrics = clips.map(({ file }) => {
    const pcm = readPcm(readFileSync(path.join(root, file)), file)
    const peak = samplePeak(pcm)
    requireThat(peak > 0 && peak <= maxPeak, `${file}: invalid peak ${peak} (allowed 1..${maxPeak})`)
    return { file, samples: pcm.length / 2, samplePeak: peak, peakDbfs: dbfs(peak) }
  })
  const groups = {}
  for (const { file } of metrics) {
    const group = file.split('/')[0]
    groups[group] = (groups[group] ?? 0) + 1
  }
  const independentClips = new Set(clips.map(clip => clip.text)).size
  return {
    total: metrics.length, groups, independentClips, reusedFiles: metrics.length - independentClips, audio,
    quietestClipPeakDbfs: dbfs(Math.min(...metrics.map(clip => clip.samplePeak))),
    loudestClipPeakDbfs: dbfs(Math.max(...metrics.map(clip => clip.samplePeak))),
    clips: metrics,
  }
}

function generate(clips) {
  const existing = lstatSync(voiceRoot, { throwIfNoEntry: false })
  requireThat(!existing || existing.isDirectory(), `Not a normal output directory: ${voiceRoot}`)
  const missing = existing ? inspectInventory(voiceRoot, clips, true) : clips
  if (!missing.length) return
  requireThat(process.platform === 'win32', 'Synthesis requires Windows PowerShell and the specified local voice')
  const takes = [...new Set(missing.map(clip => clip.text))].map(text => ({ text }))
  const takeIndex = new Map(takes.map(({ text }, i) => [text, i]))
  const stage = mkdtempSync(path.join(tmpdir(), 'ohmytx-steam-voice-'))
  try {
    writeFileSync(path.join(stage, 'job.json'), json({ audio, clips: takes }), 'utf8')
    const ps = path.join(process.env.SystemRoot ?? 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
    const result = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(fileOnlyPowerShell, 'utf16le').toString('base64')], {
      env: { ...process.env, OHMYTX_VOICE_STAGE: stage }, stdio: 'inherit', windowsHide: true,
    })
    if (result.error) throw result.error
    requireThat(result.status === 0, `Synthesis stopped before publication (PowerShell exit ${result.status})`)
    const ready = path.join(stage, 'ready')
    for (const { file, text } of missing) {
      const dst = path.join(ready, file)
      mkdirSync(path.dirname(dst), { recursive: true })
      writeFileSync(dst, capPeak(readFileSync(path.join(stage, `raw-${takeIndex.get(text)}.wav`)), file))
    }
    verify(ready, missing)
    // Fail if the path appeared after the inventory scan rather than overwriting it.
    for (const { file } of missing) {
      const dst = path.join(voiceRoot, file)
      mkdirSync(path.dirname(dst), { recursive: true })
      copyFileSync(path.join(ready, file), dst, constants.COPYFILE_EXCL)
    }
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

function main([command, arg, ...rest]) {
  requireThat(!rest.length, 'Too many arguments')
  if (command === 'audit' || command === 'inventory') {
    requireThat(arg, `Usage: node scripts/steam-voice.mjs ${command} <steam-dir>`)
    const data = buildLedger(path.resolve(arg))
    if (command === 'inventory') writeFileSync(ledgerPath, json(data), 'utf8')
    else requireThat(json(data) === json(JSON.parse(utf8.decode(readFileSync(ledgerPath)))), 'Ledger differs from the current local Steam sources')
    console.log(json(data.counts).trimEnd())
    return
  }
  requireThat((command === 'generate' && !arg) || (command === 'verify' && (!arg || arg === '--json')),
    'Usage: node scripts/steam-voice.mjs inventory|audit <steam-dir> | generate | verify [--json]')
  const clips = clipsFrom(JSON.parse(utf8.decode(readFileSync(ledgerPath))))
  if (command === 'generate') generate(clips)
  const { clips: metrics, ...summary } = verify(voiceRoot, clips, true)
  console.log(json(arg === '--json' ? { ...summary, clips: metrics } : summary).trimEnd())
}

try {
  main(process.argv.slice(2))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
