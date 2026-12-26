import { useState } from 'react'
import { useWorkspaceStore } from '../../stores/workspace'
import { useEscapeHandler } from '../../utils/modalStack'
import { getBridge } from '../../services/bridge'
import { joinProjectPath } from '../ai/aiQualityCheck'
import { parseIni, parseUnitListValue, sectionEnName, toEnKey } from '../editor/semanticChecks/helpers'

export function BulkRenameModal({ onClose }: { onClose: () => void }) {
  const project = useWorkspaceStore((s) => s.projects.find((p) => p.id === s.activeProjectId) ?? null)
  const [find, setFind] = useState('')
  const [replacement, setReplacement] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  useEscapeHandler(onClose)
  const run = async () => {
    if (!project || !find) return
    setBusy(true); setMessage('扫描中…')
    try {
      const bridge = getBridge()
      // 直接递归读目录，不能只从文件路径推导目录；这样完全空的文件夹也能被批量改名。
      const paths = new Set<string>()
      const rootKey = project.rootPath.replace(/\\/g, '/').replace(/\/$/, '')
      const toRelative = (absolutePath: string): string => {
        const normalized = absolutePath.replace(/\\/g, '/')
        const prefix = `${rootKey}/`
        return normalized.toLowerCase().startsWith(prefix.toLowerCase()) ? normalized.slice(prefix.length) : normalized
      }
      const walk = async (directory: string): Promise<void> => {
        const entries = await bridge.project.readDir(project.rootPath, directory, useWorkspaceStore.getState().settings.showHiddenFiles)
        for (const entry of entries) {
          const relative = toRelative(entry.path)
          if (!relative) continue
          paths.add(relative)
          if (entry.isDirectory) await walk(entry.path)
        }
      }
      await walk(project.rootPath)
      const items = [...paths].filter((p) => (p.split('/').pop() ?? '').includes(find)).map((oldPath) => ({ oldPath, newName: (oldPath.split('/').pop() ?? '').split(find).join(replacement) })).sort((a, b) => b.oldPath.split('/').length - a.oldPath.split('/').length)
      if (!items.length) { setMessage('没有匹配的文件或文件夹名'); return }
      const allPaths = [...paths].map((p) => p.toLowerCase())
      const destinations = items.map((x) => x.oldPath.replace(/[^/]+$/, x.newName).toLowerCase())
      if (new Set(destinations).size !== destinations.length || destinations.some((p) => allPaths.includes(p) && !items.some((i) => i.oldPath.toLowerCase() === p))) { setMessage('目标已存在或彼此冲突，未执行'); return }
      const preview = items.slice(0, 12).map((x) => `${x.oldPath} → ${x.newName}`).join('\\n')
      if (!window.confirm(`将改名 ${items.length} 个文件/文件夹：\\n${preview}${items.length > 12 ? '\\n…' : ''}`)) return
      for (const item of items) await useWorkspaceStore.getState().renameItem(joinProjectPath(project.rootPath, item.oldPath), item.newName)
      await useWorkspaceStore.getState().refreshTree()
      setMessage(`完成：已处理 ${items.length} 个文件/文件夹。`)
    } catch (e) { setMessage(`失败：${e instanceof Error ? e.message : String(e)}`) }
    finally { setBusy(false) }
  }
  return <div className="modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}><div className="modal-card confirm-card" onClick={(e) => e.stopPropagation()}><div className="modal-header">批量重命名文件</div><div className="modal-body mod-form"><p className="mod-tip">按文件名替换文字。先预览匹配数量并检查同名冲突，再确认执行。</p><label className="mod-field"><span>查找</span><input value={find} onChange={(e) => setFind(e.target.value)} /></label><label className="mod-field"><span>替换为</span><input value={replacement} onChange={(e) => setReplacement(e.target.value)} /></label>{message && <p className="mod-tip">{message}</p>}</div><div className="modal-footer"><button className="btn" onClick={onClose}>关闭</button><button className="btn primary" disabled={!find || busy} onClick={() => void run()}>{busy ? '处理中…' : '预览并执行'}</button></div></div></div>
}

export function UnitRenameModal({ onClose }: { onClose: () => void }) {
  const project = useWorkspaceStore((s) => s.projects.find((p) => p.id === s.activeProjectId) ?? null)
  const [oldName, setOldName] = useState('')
  const [newName, setNewName] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  useEscapeHandler(onClose)
  const run = async () => {
    if (!project || !oldName || !newName || oldName === newName) return
    setBusy(true); setMessage('扫描单位定义和引用…')
    try {
      const bridge = getBridge()
      const files = (await bridge.mod.scanResources(project.rootPath)).files.filter((p) => /\.(ini|template)$/i.test(p))
      const defs: Array<{ path: string; content: string }> = []
      const changed: Array<{ path: string; content: string; count: number }> = []
      let newNameExists = false
      for (const rel of files) {
        const path = joinProjectPath(project.rootPath, rel)
        const content = (await bridge.project.readFile(project.rootPath, path)).content
        if (content.length > 2 * 1024 * 1024) continue
        const ini = parseIni(content)
        const lines = content.split(/\r?\n/)
        let count = 0
        for (const section of ini.sections) {
          if (sectionEnName(section, undefined) === 'core') {
            const nameKv = section.kvs.find((kv) => toEnKey(kv.key, undefined).toLowerCase() === 'name')
            if (nameKv?.value.trim().toLowerCase() === oldName.toLowerCase()) {
              const row = nameKv.line - 1
              const start = lines[row]?.indexOf(nameKv.value) ?? -1
              if (start >= 0) { lines[row] = lines[row].slice(0, start) + newName + lines[row].slice(start + nameKv.value.length); count++; }
            }
          }
          for (const kv of section.kvs) {
            const key = toEnKey(kv.key, undefined).toLowerCase()
            if (!(/^builtfrom_\d+_name$/.test(key) || ['convertto', 'spawnunit', 'spawnunits'].includes(key))) continue
            if (!parseUnitListValue(kv.value).some((v) => v.toLowerCase() === oldName.toLowerCase())) continue
            const row = kv.line - 1
            const start = lines[row]?.indexOf(kv.value) ?? -1
            if (start < 0) continue
            const value = kv.value.split(/([,;])/).map((part) => part.replace(/(^\s*)([^,*()]+?)(\s*(?:\*\d+)?\s*(?:\(.*\))?\s*)$/, (whole, lead: string, name: string, tail: string) => name.trim().toLowerCase() === oldName.toLowerCase() ? lead + newName + tail : whole)).join('')
            if (value !== kv.value) { lines[row] = lines[row].slice(0, start) + value + lines[row].slice(start + kv.value.length); count++ }
          }
        }
        const updated = lines.join(content.includes('\r\n') ? '\r\n' : '\n')
        if (count) changed.push({ path, content: updated, count })
        const coreName = ini.sections.find((s) => sectionEnName(s, undefined) === 'core')?.kvs.find((kv) => toEnKey(kv.key, undefined).toLowerCase() === 'name')?.value.trim().toLowerCase()
        if (coreName === oldName.toLowerCase()) defs.push({ path, content: updated })
        if (coreName === newName.toLowerCase()) newNameExists = true
      }
      if (!defs.length) { setMessage('找不到该单位定义，没有文件被修改。'); return }
      if (newNameExists) { setMessage('新单位名已被占用，没有文件被修改。'); return }
      const refs = changed.reduce((sum, x) => sum + x.count, 0)
      const changedPaths = new Set(changed.map((x) => x.path.replace(/\\\\/g, '/').toLowerCase()))
      const dirty = useWorkspaceStore.getState().openTabs.filter((tab) => tab.dirty && changedPaths.has(tab.path.replace(/\\\\/g, '/').toLowerCase()))
      if (dirty.length) { setMessage(`有 ${dirty.length} 个受影响文件尚未保存，请先保存或关闭后重试。`); return }
      if (!window.confirm(`将更新 ${defs.length} 个定义文件及 ${refs} 行引用（共 ${changed.length} 个文件）。继续？`)) return
      for (const item of changed) await bridge.project.writeFile(project.rootPath, item.path, item.content, { hasBom: item.content.charCodeAt(0) === 0xfeff })
      await useWorkspaceStore.getState().refreshTree()
      setMessage(`完成：修改 ${changed.length} 个文件，共 ${refs} 行。`)
    } catch (e) { setMessage(`失败：${e instanceof Error ? e.message : String(e)}`) }
    finally { setBusy(false) }
  }
  return <div className="modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}><div className="modal-card confirm-card" onClick={(e) => e.stopPropagation()}><div className="modal-header">重命名单位并更新引用</div><div className="modal-body mod-form"><p className="mod-tip">只改单位定义和 builtFrom、convertTo、spawnUnit(s) 等代码字段，不改说明文字。执行前会展示统计并确认。</p><label className="mod-field"><span>原单位名</span><input value={oldName} onChange={(e) => setOldName(e.target.value)} /></label><label className="mod-field"><span>新单位名</span><input value={newName} onChange={(e) => setNewName(e.target.value)} /></label>{message && <p className="mod-tip">{message}</p>}</div><div className="modal-footer"><button className="btn" onClick={onClose}>关闭</button><button className="btn primary" disabled={!oldName || !newName || busy} onClick={() => void run()}>{busy ? '处理中…' : '预览并执行'}</button></div></div></div>
}
