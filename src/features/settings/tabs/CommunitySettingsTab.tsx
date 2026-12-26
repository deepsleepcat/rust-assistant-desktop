import { useState } from 'react'
import { createPortal } from 'react-dom'
import { AppIcon } from '../../../components/AppIcon'
import { CommunityAuthForm, type CommunityAuthMode } from '../../../components/desktop/SurfaceAuthGate'
import { Modal } from '../../../components/Modal'
import { useWorkspaceStore } from '../../../stores/workspace'
import { createCommunityApi } from '../../../services/communityApi'

type AccountFeedback = { text: string; error?: boolean }

export function CommunitySettingsTab() {
  const endpoint = useWorkspaceStore((s) => s.settings.ai.communityEndpoint)
  const auth = useWorkspaceStore((s) => s.communityAuth)
  const logout = useWorkspaceStore((s) => s.logoutCommunity)
  const [intent, setIntent] = useState<'login' | 'switch' | null>(null)
  const [loggingOut, setLoggingOut] = useState(false)
  const [checkingConnection, setCheckingConnection] = useState(false)
  const [diagnostic, setDiagnostic] = useState<AccountFeedback | null>(null)
  const checkingSession = auth.status === 'checking'
  const submitting = auth.status === 'loading'
  const signedIn = auth.status === 'signed_in' || (submitting && intent === 'switch')
  const user = signedIn ? auth.user : null
  const name = user?.display_name?.trim() || user?.username || '已登录'
  const title = signedIn ? name : checkingSession ? '正在检查登录状态' : auth.status === 'offline' ? '正在离线使用' : '尚未登录'

  const checkConnection = async () => {
    setCheckingConnection(true)
    setDiagnostic(null)
    try {
      const result = await createCommunityApi(endpoint).health()
      setDiagnostic({ text: result.version ? `服务器在线 · ${result.version}` : '服务器在线' })
    } catch (error) {
      setDiagnostic({ text: error instanceof Error ? error.message : String(error), error: true })
    } finally {
      setCheckingConnection(false)
    }
  }

  return (
    <section className="settings-account" aria-label="云仓库账号">
      <div className="settings-account-card">
        <div className="settings-account-main">
          <div className="settings-account-mark" aria-hidden="true"><AppIcon name="user" size={22} /></div>
          <div className="settings-account-identity">
            <span className="settings-account-caption">云仓库账号</span>
            <h2>{title}</h2>
            {signedIn ? (
              <div className="settings-account-meta">
                {user?.username && user.username !== name && <span>@{user.username}</span>}
                <span className={`badge${user?.email_verified === true ? ' ok' : user?.email_verified === false ? ' warn' : ''}`}>
                  {user?.email_verified === true ? '邮箱已认证' : user?.email_verified === false ? '邮箱未认证' : '邮箱认证状态未知'}
                </span>
                {user?.email && <span>{user.email}</span>}
              </div>
            ) : <p>登录后可使用云仓库和仪表盘，本地编辑不需要账号。</p>}
          </div>
          <div className="settings-account-actions">
            <button type="button" className={signedIn ? 'btn' : 'btn primary'} disabled={checkingSession || submitting || loggingOut} onClick={() => setIntent(signedIn ? 'switch' : 'login')}>
              {signedIn ? '切换账号' : '登录云仓库'}
            </button>
            {signedIn && <button type="button" className="btn" disabled={submitting || loggingOut} onClick={() => {
              setLoggingOut(true)
              void logout().finally(() => setLoggingOut(false))
            }}>{loggingOut ? '正在退出…' : '退出登录'}</button>}
          </div>
        </div>
        {auth.status === 'error' && !intent && auth.error && <p className="setting-error" role="alert">{auth.error}</p>}
        {user?.email_verified === false && <AccountEmailVerification key={user.id} accountId={user.id} initialEmail={user.email ?? ''} endpoint={endpoint} />}
      </div>
      <details className="settings-account-diagnostics">
        <summary>连接诊断</summary>
        <div className="setting-row">
          <span className="label">测试云仓库服务器是否可连接</span>
          <button type="button" className="btn" onClick={() => void checkConnection()} disabled={checkingConnection}>
            {checkingConnection ? '测试中…' : '测试连接'}
          </button>
        </div>
        {diagnostic && <p className={diagnostic.error ? 'setting-error' : 'setting-muted'} role={diagnostic.error ? 'alert' : 'status'}>{diagnostic.text}</p>}
      </details>
      {intent && <AccountLoginDialog switching={intent === 'switch'} submitting={submitting} onClose={() => setIntent(null)} />}
    </section>
  )
}

function AccountLoginDialog({ switching, submitting, onClose }: { switching: boolean; submitting: boolean; onClose: () => void }) {
  const [mode, setMode] = useState<CommunityAuthMode>('login')
  const title = mode === 'register' ? '注册云仓库账号' : switching ? '切换云仓库账号' : '登录云仓库'
  return createPortal(
    <Modal title={title} onClose={onClose} closeDisabled={submitting}>
      <CommunityAuthForm mode={mode} onModeChange={setMode} onAuthenticated={onClose} />
    </Modal>,
    document.body,
  )
}

function AccountEmailVerification({ accountId, initialEmail, endpoint }: { accountId: number; initialEmail: string; endpoint: string }) {
  const [email, setEmail] = useState(initialEmail)
  const [code, setCode] = useState('')
  const [pending, setPending] = useState<'sending' | 'binding' | null>(null)
  const [feedback, setFeedback] = useState<AccountFeedback | null>(null)

  const verify = async (action: 'sending' | 'binding') => {
    setPending(action)
    setFeedback(null)
    try {
      const api = createCommunityApi(endpoint)
      if (action === 'sending') {
        await api.requestVerification(email.trim())
        setFeedback({ text: '验证码已发送，请查收邮箱' })
      } else {
        const user = await api.bindEmail(email.trim(), code.trim())
        const current = useWorkspaceStore.getState().communityAuth
        if (current.status !== 'signed_in' || current.user?.id !== accountId) return
        useWorkspaceStore.setState({ communityAuth: { status: 'signed_in', user, error: null } })
        setCode('')
      }
    } catch (error) {
      setFeedback({ text: error instanceof Error ? error.message : String(error), error: true })
    } finally {
      setPending(null)
    }
  }

  return (
    <details className="settings-account-verification">
      <summary>完成邮箱认证</summary>
      <p className="setting-muted">认证后可管理云仓库和发布模组版本。</p>
      <form onSubmit={(event) => { event.preventDefault(); if (!pending && email.trim() && code.trim()) void verify('binding') }}>
        <label className="surface-auth-field">
          邮箱地址
          <input className="input" type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} maxLength={320} required disabled={pending !== null} />
        </label>
        <label className="surface-auth-field">
          邮箱验证码
          <input className="input" autoComplete="one-time-code" value={code} onChange={(event) => setCode(event.target.value)} maxLength={12} required disabled={pending !== null} />
        </label>
        <div className="settings-account-actions">
          <button type="button" className="btn" onClick={() => void verify('sending')} disabled={pending !== null || !email.trim()}>{pending === 'sending' ? '发送中…' : '发送验证码'}</button>
          <button type="submit" className="btn primary" disabled={pending !== null || !email.trim() || !code.trim()}>{pending === 'binding' ? '认证中…' : '确认认证'}</button>
        </div>
      </form>
      {feedback && <p className={feedback.error ? 'setting-error' : 'setting-muted'} role={feedback.error ? 'alert' : 'status'}>{feedback.text}</p>}
    </details>
  )
}
