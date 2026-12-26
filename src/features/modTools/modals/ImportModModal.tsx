import { useEffect, useState } from 'react'
import { AppIcon } from '../../../components/AppIcon'
import { Modal } from '../../../components/Modal'
import { getBridge } from '../../../services/bridge'
import { useWorkspaceStore } from '../../../stores/workspace'
import type { GameModImportSource } from '../../../stores/types'
import type { BridgeApi, ModImportKind } from '../../../types/bridge'

type GameSources = Awaited<ReturnType<BridgeApi['game']['detect']>>

export function ImportModModal({ onClose, onSelect }: { onClose: () => void; onSelect: (kind: ModImportKind) => Promise<void> }) {
  const configured = useWorkspaceStore((s) => s.settings.gamePath)
  const [sources, setSources] = useState<GameSources | 'unavailable' | null>(null)
  const [selectedMod, setSelectedMod] = useState('')
  useEffect(() => {
    let active = true
    void getBridge().game.detect(configured || undefined).then((result) => {
      if (active) setSources(result)
    }).catch(() => {
      if (active) setSources('unavailable')
    })
    return () => { active = false }
  }, [configured])

  const choose = (kind: ModImportKind) => {
    onClose()
    void onSelect(kind)
  }
  const chooseGame = (source: GameModImportSource) => {
    onClose()
    void useWorkspaceStore.getState().startGameModImport(source)
  }
  const game = sources && sources !== 'unavailable' && sources.found && sources.gamePath
    ? { ...sources, gamePath: sources.gamePath }
    : null
  const mod = game?.mods.includes(selectedMod) ? selectedMod : game?.mods[0] ?? ''

  return (
    <Modal title="导入模组" onClose={onClose} footer={<button className="btn" onClick={onClose}>取消</button>}>
      <p className="import-mod-intro">选择导入来源：</p>
      <div className="import-mod-options">
        <button className="import-mod-option" onClick={() => choose('archive')} autoFocus>
          <span className="import-mod-icon"><AppIcon name="archive" size={20} /></span>
          <span className="import-mod-copy"><strong>模组文件</strong><span>.rwmod / .zip</span></span>
          <span className="import-mod-detail">解压到指定位置</span>
        </button>
        <button className="import-mod-option" onClick={() => choose('folder')}>
          <span className="import-mod-icon"><AppIcon name="folder" size={20} /></span>
          <span className="import-mod-copy"><strong>模组文件夹</strong><span>已有项目目录</span></span>
          <span className="import-mod-detail">直接作为项目打开</span>
        </button>
      </div>
      <section className="import-game-sources" aria-label="游戏来源">
        <h3>从铁锈战争导入</h3>
        {sources === null ? <p className="import-mod-intro" role="status">正在读取游戏里的可导入内容…</p>
          : !game ? <div className="import-game-row">
              <p className="import-mod-intro" role="status">{sources === 'unavailable' ? '暂时无法读取游戏来源，仍可从文件或文件夹导入。' : '未找到游戏安装目录，配置后即可导入游戏里的内容。'}</p>
              <button className="btn" onClick={() => {
                onClose()
                useWorkspaceStore.getState().openSettings('game')
              }}>游戏设置</button>
            </div>
            : <>
                <div className="import-game-row">
                  <div><strong>官方单位示例</strong><p>{game.units.length ? `复制 ${game.units.length} 个官方单位到所选文件夹` : '未找到可导入的官方单位'}</p></div>
                  <button className="btn" disabled={!game.units.length} onClick={() => chooseGame({ gamePath: game.gamePath, unitCount: game.units.length })}>导入官方示例</button>
                </div>
                <div className="import-game-installed">
                  <label htmlFor="import-game-mod">游戏内已安装的模组</label>
                  {game.mods.length ? <div className="import-game-row">
                    <select id="import-game-mod" className="select" value={mod} onChange={(event) => setSelectedMod(event.target.value)}>
                      {game.mods.map((file) => <option key={file} value={file}>{file}</option>)}
                    </select>
                    <button className="btn" onClick={() => chooseGame({ gamePath: game.gamePath, fileName: mod })}>导入所选模组</button>
                  </div> : <p className="import-mod-intro">游戏目录里还没有可导入的模组包。</p>}
                </div>
              </>}
      </section>
    </Modal>
  )
}
