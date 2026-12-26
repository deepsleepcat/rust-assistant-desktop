import { useCallback, useEffect, useState } from 'react'
import { useWorkspaceStore } from '../../stores/workspace'
import { getBridge } from '../../services/bridge'
import type { BridgeApi } from '../../types/bridge'

type GameDetectResult = Awaited<ReturnType<BridgeApi['game']['detect']>>

export function GameSettingsTab() {
  const settings = useWorkspaceStore((s) => s.settings)
  const { gamePath } = settings
  const updateSettings = useWorkspaceStore((s) => s.updateSettings)
  const [detect, setDetect] = useState<GameDetectResult | null>(null)
  const [detecting, setDetecting] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const runDetect = useCallback(async (configured?: string) => {
    setDetecting(true)
    setError(null)
    try {
      const result = await getBridge().game.detect(configured)
      setDetect(result)
      if (!result.found) setError('未找到铁锈战争安装目录，请手动选择包含 assets/units 的游戏文件夹')
    } catch (err) {
      setDetect(null)
      setError(`检测失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setDetecting(false)
    }
  }, [])

  useEffect(() => {
    const timer = setTimeout(() => void runDetect(gamePath || undefined), 0)
    return () => clearTimeout(timer)
  }, [runDetect, gamePath])

  const pickGameDir = async () => {
    const picked = await getBridge().project.openFolderDialog()
    if (picked) updateSettings({ gamePath: picked.rootPath })
  }

  return (
    <div className="setting-section">
      <div className="setting-title">游戏（铁锈战争）</div>
      <div className="setting-row">
        <span className="label">
          实时对局数据自动采集
          <div className="desc">游戏启动后按此开关连接只读探针并把可见单位数据保存在本机；不上传、不调用 AI，也不控制游戏。</div>
        </span>
        <button
          type="button"
          className={`switch${settings.gameAutoCollect ? ' on' : ''}`}
          role="switch"
          aria-label="实时对局数据自动采集"
          aria-checked={settings.gameAutoCollect}
          onClick={() => {
            const enabled = !settings.gameAutoCollect
            updateSettings({ gameAutoCollect: enabled })
            void getBridge().game.setAutoCollect(enabled).catch(() => {
              setError('自动采集设置已保存，但主进程未能更新采集状态')
            })
          }}
        >
          <span className="knob" />
        </button>
      </div>

      <div className="setting-row">
        <span className="label">
          游戏内语音提醒
          <div className="desc">启动游戏后自动附加只读探针，在本机提醒发现敌人、己方受击、建筑完工和生产队列完成。</div>
        </span>
        <button
          type="button"
          className={`switch${settings.gameVoiceAdvisorEnabled ? ' on' : ''}`}
          role="switch"
          aria-label="游戏内语音提醒"
          aria-checked={settings.gameVoiceAdvisorEnabled}
          onClick={() => {
            const enabled = !settings.gameVoiceAdvisorEnabled
            updateSettings({ gameVoiceAdvisorEnabled: enabled })
            setError(null)
            void getBridge().game.setVoiceAdvisor(enabled).then((result) => {
              if (result.message) setError(`语音提醒未能启动：${result.message}`)
            }).catch((err) => {
              setError(`语音提醒设置失败：${err instanceof Error ? err.message : String(err)}`)
            })
          }}
        >
          <span className="knob" />
        </button>
      </div>

      <div className="setting-row">
        <span className="label">
          游戏安装目录
          <div className="desc">支持自动检测 Steam 安装位置，也可手动指定。</div>
        </span>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <button className="btn" onClick={() => void runDetect(gamePath || undefined)} disabled={detecting}>
            {detecting ? '检测中…' : detect?.found ? '重新检测' : '自动检测'}
          </button>
          <button className="btn" onClick={() => void pickGameDir()} disabled={detecting}>手动选择</button>
        </div>
      </div>
      {!detecting && detect?.found && (
        <div className="setting-row" role="status">
          <span className="label">
            检测结果
            <div className="desc">已找到：{detect.gamePath}<br />官方单位 {detect.units.length} 个，游戏内模组 {detect.mods.length} 个</div>
          </span>
        </div>
      )}
      {error && <div className="setting-error" role="alert">{error}</div>}
      <p className="desc">试玩请用侧栏的「启动游戏」，导入官方示例或已安装模组请用项目区的「导入模组」。</p>
    </div>
  )
}
