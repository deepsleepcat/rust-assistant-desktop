import { useEffect, useState, type ReactElement } from 'react'
import { getBridge } from '../../services/bridge'
import { useWorkspaceStore } from '../../stores/workspace'
import type { GameRunSession } from '../../types/bridge'

function stateLabel(state: GameRunSession['state']): string {
  return ({
    idle: '空闲',
    starting: '准备启动',
    running: '运行中',
    exited: '已退出',
    failed: '启动失败',
    'log-unavailable': '等待日志',
  })[state]
}

export function GameRunStatus(): ReactElement | null {
  const [session, setSession] = useState<GameRunSession | null>(null)
  const [expanded, setExpanded] = useState(true)
  const bridge = getBridge()

  useEffect(() => {
    let alive = true
    void bridge.game.status().then((value) => { if (alive) setSession(value) }).catch(() => undefined)
    const unsubscribe = bridge.game.onEvent((event) => { if (alive) setSession(event.session) })
    return () => { alive = false; unsubscribe() }
  }, [bridge])

  if (!session) return null
  const errorCount = session.errors.filter((error) => error.severity === 'error').length
  const warningCount = session.errors.filter((error) => error.severity === 'warning').length
  const reload = async () => {
    const result = await bridge.game.readLog()
    setSession(result)
  }
  return (
    <section className="game-run-status" aria-live="polite" aria-label="游戏运行状态">
      <header className="game-run-status-head">
        <div>
          <strong>游戏运行</strong>
          <span className={`game-run-state game-run-state-${session.state}`}>{stateLabel(session.state)}</span>
        </div>
        <button type="button" className="icon-btn" aria-label={expanded ? '收起游戏运行面板' : '展开游戏运行面板'} onClick={() => setExpanded((value) => !value)}>{expanded ? '−' : '+'}</button>
      </header>
      {expanded && (
        <div className="game-run-status-body">
          <div className="game-run-meta">
            {session.logPath ? <span title={session.logPath}>日志：{session.logPath.split(/[\\/]/).pop()}</span> : <span>日志：尚未找到</span>}
            {session.logStale && <span>可能是旧日志</span>}
            <span>{errorCount} 个错误，{warningCount} 个警告</span>
          </div>
          <p className="game-run-empty">
            对局采集：{{ disabled: '已关闭', attaching: '正在连接探针', recording: '正在本机记录', stopped: '已停止', failed: `失败（${session.collection.errorCode ?? '未知原因'}）` }[session.collection.status]}
          </p>
          {session.errors.length === 0 ? (
            <p className="game-run-empty">暂时没有解析到错误。可以点击重新读取日志。</p>
          ) : (
            <div className="game-run-errors">
              {session.errors.map((error) => (
                <article className={`game-run-error game-run-error-${error.severity}`} key={error.id}>
                  <div className="game-run-error-message">{error.message}</div>
                  {error.displayPath && <div className="game-run-error-location">{error.displayPath}{error.line ? `:${error.line}` : ''}</div>}
                  <div className="game-run-error-actions">
                    {error.canJump && error.filePath && error.line ? (
                      <button type="button" className="btn-sm" onClick={() => useWorkspaceStore.getState().jumpToFileLine(error.filePath!, error.line!)}>跳转到错误</button>
                    ) : <span className="game-run-no-jump">无法定位到项目文件</span>}
                  </div>
                </article>
              ))}
            </div>
          )}
          <button type="button" className="btn-sm" onClick={() => void reload()}>重新读取日志</button>
        </div>
      )}
    </section>
  )
}
