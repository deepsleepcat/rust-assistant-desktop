import { useEffect, useState } from 'react'
import { useWorkspaceStore } from '../../../stores/workspace'
import { getBridge } from '../../../services/bridge'
import type { AiCheckResult } from '../../../types/ai'
import { parseStoredUsage, summarizeUsage, type AiUsageSummary } from '../../ai/usageStats'

export function AiSettingsTab() {
  const settings = useWorkspaceStore((s) => s.settings)
  const updateSettings = useWorkspaceStore((s) => s.updateSettings)
  const notify = useWorkspaceStore((s) => s.notify)
  const [keyInput, setKeyInput] = useState('')
  const [keyConfigured, setKeyConfigured] = useState(false)
  const [secureStorageAvailable, setSecureStorageAvailable] = useState(false)
  const [result, setResult] = useState<AiCheckResult | null>(null)
  const [aiChecking, setAiChecking] = useState(false)
  const [keySaving, setKeySaving] = useState(false)
  const [usage, setUsage] = useState<AiUsageSummary | null>(null)

  useEffect(() => {
    let alive = true
    void getBridge().ai.keyStatus().then((status) => {
      if (!alive) return
      setSecureStorageAvailable(status.available)
      setKeyConfigured(status.configured)
    }).catch(() => alive && setSecureStorageAvailable(false))
    void getBridge().store.get('aiUsage')
      .then((raw) => alive && setUsage(summarizeUsage(parseStoredUsage(raw))))
      .catch(() => alive && setUsage(summarizeUsage([])))
    return () => { alive = false }
  }, [])

  const saveKey = async () => {
    setKeySaving(true)
    try {
      await getBridge().ai.saveKey(keyInput)
      setKeyInput('')
      setKeyConfigured(true)
      window.dispatchEvent(new Event('new-api-key-status-changed'))
      setResult(null)
      notify('New API Key 已安全保存')
    } catch (error) {
      notify(`保存失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setKeySaving(false)
    }
  }

  const deleteKey = async () => {
    try {
      await getBridge().ai.deleteKey()
      setKeyInput('')
      setKeyConfigured(false)
      window.dispatchEvent(new Event('new-api-key-status-changed'))
      setResult(null)
      notify('New API Key 已删除')
    } catch (error) {
      notify(`删除失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const checkConnection = async () => {
    setAiChecking(true)
    setResult(null)
    try {
      const checked = await getBridge().ai.check()
      setResult(checked)
      if (checked.ok && checked.models?.length && !checked.models.includes(settings.ai.newApiModel)) {
        updateSettings({ ai: { ...settings.ai, newApiModel: checked.models[0] } })
      }
    } catch (error) {
      setResult({ ok: false, message: error instanceof Error ? error.message : '无法连接 New API' })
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
      <div className="setting-title">New API 模型服务</div>
      <div className="desc" style={{ marginBottom: 8 }}>云仓库继续使用社区登录；模型请求使用此处保存的 New API Key。</div>
      <div className="setting-row">
        <label className="label" htmlFor="new-api-key">New API Key</label>
        <input id="new-api-key" className="input" type="password" value={keyInput} autoComplete="off" spellCheck={false}
          placeholder={keyConfigured ? '已保存。输入新 Key 可替换' : '粘贴 New API 签发的 API Key'}
          disabled={!secureStorageAvailable || keySaving} onChange={(event) => setKeyInput(event.target.value)} />
        <button type="button" className="btn primary" disabled={!secureStorageAvailable || keySaving || !keyInput.trim()} onClick={() => void saveKey()}>
          {keySaving ? '保存中…' : '安全保存'}
        </button>
        {keyConfigured && <button type="button" className="btn" disabled={keySaving} onClick={() => void deleteKey()}>删除 Key</button>}
      </div>
      {!secureStorageAvailable && <div className="setting-error" role="alert">系统安全存储不可用，无法安全保存 API Key。</div>}
      <div className="setting-row">
        <span className="label">模型</span>
        <select className="input" value={settings.ai.newApiModel} disabled={!result?.ok || !result.models?.length}
          onChange={(event) => updateSettings({ ai: { ...settings.ai, newApiModel: event.target.value } })}>
          {!settings.ai.newApiModel && <option value="">先测试连接以读取可用模型</option>}
          {settings.ai.newApiModel && !result?.models?.includes(settings.ai.newApiModel) && <option value={settings.ai.newApiModel}>{settings.ai.newApiModel}（当前保存值）</option>}
          {result?.models?.map((model) => <option key={model} value={model}>{model}</option>)}
        </select>
        <button type="button" className="btn" disabled={!keyConfigured || aiChecking} onClick={() => void checkConnection()}>
          {aiChecking ? '测试中…' : '测试连接'}
        </button>
      </div>
      {result && <div className={result.ok ? 'setting-muted' : 'setting-error'} role={result.ok ? 'status' : 'alert'}>{result.message}</div>}

      <div className="setting-divider" />
      <div className="setting-title">本地 AI 用量</div>
      <div className="desc" style={{ marginBottom: 8 }}>Token 数为本机估算，与 New API 的实际计费统计可能不同。</div>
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
