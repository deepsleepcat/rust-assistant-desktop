import { useEffect, useState } from 'react'
import { useWorkspaceStore } from '../../../stores/workspace'
import { getBridge } from '../../../services/bridge'
import type { AiCheckResult } from '../../../types/ai'
import { parseStoredUsage, summarizeUsage, type AiUsageSummary } from '../../ai/usageStats'

export function AiSettingsTab() {
  const auth = useWorkspaceStore((s) => s.communityAuth)
  const notify = useWorkspaceStore((s) => s.notify)
  const openSettings = useWorkspaceStore((s) => s.openSettings)
  const [aiCheck, setAiCheck] = useState<{ account: typeof auth; result: AiCheckResult } | null>(null)
  const [aiChecking, setAiChecking] = useState(false)
  const [usage, setUsage] = useState<AiUsageSummary | null>(null)
  const signedIn = auth.status === 'signed_in'
  const checkingSession = auth.status === 'checking' || auth.status === 'loading'
  const result = aiCheck?.account === auth ? aiCheck.result : null

  useEffect(() => {
    let alive = true
    void getBridge().store.get('aiUsage')
      .then((raw) => alive && setUsage(summarizeUsage(parseStoredUsage(raw))))
      .catch(() => alive && setUsage(summarizeUsage([])))
    return () => { alive = false }
  }, [])

  const checkConnection = async () => {
    setAiChecking(true)
    setAiCheck(null)
    try {
      setAiCheck({ account: auth, result: await getBridge().ai.check() })
    } catch (error) {
      setAiCheck({ account: auth, result: { ok: false, message: error instanceof Error ? error.message : '无法连接社区 AI' } })
    } finally {
      setAiChecking(false)
    }
  }

  const clearUsage = async () => {
    try {
      await getBridge().store.set('aiUsage', [])
      setUsage(summarizeUsage([]))
      notify('本地 AI 用量统计已清空')
    } catch (err) {
      notify(`清空失败：${err instanceof Error ? err.message : String(err)}（统计记录保留）`)
    }
  }

  return (
    <div className="setting-section">
      <div className="setting-title">AI 助手</div>
      <div className="setting-row">
        <span className="label">社区模型</span>
        <span className="setting-muted">{result?.model ?? '由社区分配'}</span>
      </div>
      <div className="setting-row">
        <span className="label">社区账号</span>
        {signedIn ? (
          <span className="setting-muted">{auth.user?.display_name?.trim() || auth.user?.username || '已登录'}</span>
        ) : checkingSession ? (
          <span className="setting-muted">正在检查登录状态…</span>
        ) : (
          <button type="button" className="btn primary" onClick={() => openSettings('community')}>去登录社区</button>
        )}
      </div>
      {signedIn && (
        <div className="setting-row">
          <span className="label">服务连接</span>
          <button type="button" className="btn" disabled={aiChecking} onClick={() => void checkConnection()}>
            {aiChecking ? '测试中…' : '测试连接'}
          </button>
          {result && <span className={result.ok ? 'setting-muted' : 'setting-error'} role={result.ok ? 'status' : 'alert'}>{result.message}</span>}
        </div>
      )}

      <div className="setting-divider" />
      <div className="setting-title">本地 AI 用量</div>
      <div className="desc" style={{ marginBottom: 8 }}>Token 数为本机估算，不作为社区计费依据。</div>
      <div className="data-version-list">
        <div className="data-version-row"><span>今日</span><code>{usage ? `${usage.todayCalls} 次，${usage.todayTokens} token` : '…'}</code></div>
        <div className="data-version-row"><span>近 7 天</span><code>{usage ? `${usage.weekCalls} 次，${usage.weekTokens} token` : '…'}</code></div>
        <div className="data-version-row"><span>累计</span><code>{usage ? `${usage.totalCalls} 次，${usage.totalTokens} token` : '…'}</code></div>
      </div>
      <div className="setting-row">
        <span className="label">
          清空统计
          <span className="desc">不影响对话历史。</span>
        </span>
        <button type="button" className="btn" onClick={() => void clearUsage()}>清空</button>
      </div>
    </div>
  )
}
