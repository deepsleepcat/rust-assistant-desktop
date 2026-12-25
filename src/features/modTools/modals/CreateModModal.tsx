/**
 * 创建/编辑模组自述文件弹窗（M40 巨型文件拆分：自 ModToolModals.tsx 迁出）。
 * 已存在 mod-info.txt 时进入编辑模式（覆盖式写回），否则创建。
 */
import { useEffect, useState } from 'react'
import { useWorkspaceStore } from '../../../stores/workspace'
import { AppIcon } from '../../../components/AppIcon'
import { useEscapeHandler } from '../../../utils/modalStack'
import { getBridge } from '../../../services/bridge'
import type { ModCreateInput } from '../../../types/bridge'

/** 编辑模式的回填数据（来自 mod:readModInfo） */
export interface ModInfoEditorData {
  title: string
  description?: string
  author?: string
  version?: string
  thumbnail?: string
  minVersion?: string
  musicFiles: string[]
  musicExclusive: boolean
  mapsFiles: string[]
  mapsExtra: boolean
  /** M8：自定义音乐/地图目录（编辑保存时原样传回，防止覆盖用户手改的 sourceFolder） */
  musicSourceFolder?: string
  mapsSourceFolder?: string
  /** M8：更新链接（写入 [mod] update: 键） */
  updateUrl?: string
}

export function CreateModModal({ rootPath, onClose, onSubmit }: {
  rootPath: string | null
  onClose: () => void
  onSubmit: (params: ModCreateInput) => Promise<boolean | void>
}) {
  const newProject = rootPath === null
  const [title, setTitle] = useState('')
  const [folderName, setFolderName] = useState('')
  const [busy, setBusy] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [description, setDescription] = useState('')
  const [author, setAuthor] = useState('')
  const [version, setVersion] = useState('1.0')
  // M8 更新链接（http/https，写入 [mod] update: 键）
  const [updateUrl, setUpdateUrl] = useState('')
  // M6.5 背景音乐：源文件绝对路径列表 + 独占播放开关
  const [musicFiles, setMusicFiles] = useState<string[]>([])
  const [musicExclusive, setMusicExclusive] = useState(true)
  const [existing, setExisting] = useState<ModInfoEditorData | null>(null)
  const [loading, setLoading] = useState(!newProject)
  const close = () => { if (!busy) onClose() }

  useEscapeHandler(close)

  useEffect(() => {
    if (!rootPath) return
    let alive = true
    void getBridge()
      .mod.readModInfo(rootPath)
      .then((info) => {
        if (!alive) return
        if (info) {
          setExisting(info)
          setTitle(info.title)
          setDescription(info.description ?? '')
          setAuthor(info.author ?? '')
          setVersion(info.version ?? '1.0')
          setUpdateUrl(info.updateUrl ?? '')
          setMusicExclusive(info.musicExclusive)
        }
      })
      .catch((error: unknown) => {
        if (alive) setLoadError(error instanceof Error ? error.message : String(error))
      })
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [rootPath])

  const chooseMusic = async () => {
    try {
      const files = await getBridge().mod.chooseMusic()
      if (files.length > 0) setMusicFiles((prev) => [...prev, ...files.filter((f) => !prev.includes(f))])
    } catch {
      /* 用户取消或失败：保持原状 */
    }
  }

  const submit = async () => {
    if (!title.trim() || loading || loadError || busy) return
    // 更新链接校验：为空或合法 http(s) 链接（不符合就拦截并提示，避免写入脏数据）
    if (updateUrl.trim() && !/^https?:\/\/\S+$/i.test(updateUrl.trim())) {
      useWorkspaceStore.getState().notify('更新链接需以 http:// 或 https:// 开头')
      return
    }
    if (existing) {
      // 编辑模式：覆盖式写回
      void useWorkspaceStore.getState().saveModInfo({
        title: title.trim(),
        description: description.trim() || undefined,
        author: author.trim() || undefined,
        version: version.trim() || undefined,
        thumbnail: existing.thumbnail,
        minVersion: existing.minVersion,
        musicFiles: existing.musicFiles,
        musicExclusive: musicExclusive,
        mapsFiles: existing.mapsFiles,
        mapsExtra: existing.mapsExtra,
        // M8：原样传回自定义目录，防止覆盖用户手改的 sourceFolder
        musicSourceFolder: existing.musicSourceFolder,
        mapsSourceFolder: existing.mapsSourceFolder,
        updateUrl: updateUrl.trim() || undefined,
      })
      onClose()
      return
    }
    setBusy(true)
    try {
      const created = await onSubmit({
        name: newProject ? folderName.trim() || undefined : undefined,
        title: title.trim(),
        description: description.trim() || undefined,
        author: author.trim() || undefined,
        version: version.trim() || undefined,
        musicFiles: musicFiles.length > 0 ? musicFiles : undefined,
        musicExclusive: musicFiles.length > 0 ? musicExclusive : undefined,
        updateUrl: updateUrl.trim() || undefined,
      })
      if (created !== false) onClose()
    } finally {
      setBusy(false)
    }
  }

  const heading = newProject ? '新建模组' : loading || loadError ? '模组自述文件' : existing ? '编辑模组自述文件' : '创建模组自述文件'
  const musicNames = musicFiles.map((f) => f.split(/[\\/]/).pop() ?? f)

  return (
    <div className="modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="modal-card confirm-card" role="dialog" aria-modal="true" aria-label={heading}>
        <div className="modal-header">{heading}</div>
        <div className="modal-body mod-form" inert={busy}>
          {loading ? (
            <p className="mod-tip">正在读取 mod-info.txt…</p>
          ) : loadError ? (
            <p className="mod-tip" role="alert">无法读取模组自述文件：{loadError}</p>
          ) : (
          <>
          <label className="mod-field">
            <span>模组标题（游戏内显示）<em>*</em></span>
            <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="如 我的模组" autoFocus />
          </label>
          {newProject && (
            <label className="mod-field">
              <span>文件夹名（可选）</span>
              <input value={folderName} onChange={(e) => setFolderName(e.target.value)} placeholder="默认使用模组标题" />
            </label>
          )}
          <label className="mod-field">
            <span>描述（可选）</span>
            <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={3} placeholder="模组介绍，将写入 mod-info.txt" />
          </label>
          <div className="mod-row">
            <label className="mod-field">
              <span>作者</span>
              <input value={author} onChange={(e) => setAuthor(e.target.value)} placeholder="可选" />
            </label>
            <label className="mod-field">
              <span>版本</span>
              <input value={version} onChange={(e) => setVersion(e.target.value)} placeholder="1.0" />
            </label>
          </div>
          <label className="mod-field">
            <span>更新链接（可选）</span>
            <input value={updateUrl} onChange={(e) => setUpdateUrl(e.target.value)} placeholder="https://…（写入 mod-info.txt 的 update 键）" />
          </label>
          {!existing && (
            <div className="mod-field">
              <span>背景音乐（可选）</span>
              <button type="button" className="btn" onClick={() => void chooseMusic()}>选择音乐…</button>
              {musicNames.length > 0 && (
                <ul className="music-list">
                  {musicNames.map((n, i) => (
                    <li key={`${n}-${i}`}>
                      <span title={musicFiles[i]}>{n}</span>
                      <button type="button" className="icon-btn" title="移除" onClick={() => setMusicFiles((prev) => prev.filter((_, j) => j !== i))}>
                        <AppIcon name="close" size={12} />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <div className="mod-tip">支持 mp3 / wav / flac / m4a / ogg，将自动转换为 ogg 并放入 music/ 目录。</div>
            </div>
          )}
          {existing && existing.musicFiles.length > 0 && (
            <div className="mod-field">
              <span>背景音乐（music/ 目录）</span>
              <ul className="music-list">
                {existing.musicFiles.map((f) => (
                  <li key={f}>
                    <span title={f}>{f.split('/').pop()}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {existing && existing.mapsFiles.length > 0 && (
            <div className="mod-field">
              <span>地图（maps/ 目录）</span>
              <ul className="music-list">
                {existing.mapsFiles.map((f) => (
                  <li key={f}>
                    <span title={f}>{f.split('/').pop()}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {(existing ? existing.musicFiles.length > 0 : musicFiles.length > 0) && (
            <div className="setting-row">
              <span className="label">
                独占播放
                <div className="desc">使用本模组单位时独占播放背景音乐</div>
              </span>
              <button
                className={`switch${musicExclusive ? ' on' : ''}`}
                role="switch"
                aria-checked={musicExclusive}
                onClick={() => setMusicExclusive(!musicExclusive)}
              >
                <span className="knob" />
              </button>
            </div>
          )}
          <p className="mod-tip">{newProject ? '会在所选位置新建模组文件夹，不覆盖同名文件夹。' : existing ? '保存将覆盖 mod-info.txt，音乐和地图文件不会改动。' : '将在当前项目内创建 mod-info.txt。'}</p>
          </>
          )}
        </div>
        <div className="modal-footer">
          <button className="btn" disabled={busy} onClick={close}>取消</button>
          <button className="btn primary" disabled={busy || loading || Boolean(loadError) || !title.trim()} onClick={() => void submit()}>
            {loading ? '读取中…' : busy ? '处理中…' : newProject ? '选择位置并创建' : existing ? '保存修改' : '创建自述文件'}
          </button>
        </div>
      </div>
    </div>
  )
}
