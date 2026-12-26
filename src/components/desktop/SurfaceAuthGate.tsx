import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { AppIcon } from '../AppIcon'
import { useWorkspaceStore } from '../../stores/workspace'

export type CommunityAuthMode = 'login' | 'register'

/** 验证码重发冷却（秒）：与服务端限频（3 次/10 分钟）保持体面间隔。 */
const CODE_RESEND_COOLDOWN_SECONDS = 60

export function SurfaceAuthGate({ surfaceLabel, description }: { surfaceLabel: string; description: string }) {
  const enterOffline = useWorkspaceStore((state) => state.enterOfflineMode)
  const setSurface = useWorkspaceStore((state) => state.setActiveSurface)
  const openSettings = useWorkspaceStore((state) => state.openSettings)
  const [mode, setMode] = useState<CommunityAuthMode>('login')
  const titleId = useId()
  return (
    <section className="surface-auth-gate" aria-labelledby={titleId}>
      <div className="surface-auth-mark"><AppIcon name="lock" size={18} /></div>
      <span className="surface-eyebrow">{surfaceLabel} / ONLINE ACCESS</span>
      <h1 id={titleId}>{mode === 'login' ? `登录后打开${surfaceLabel}` : '注册云仓库账号'}</h1>
      <p>{description}</p>
      <CommunityAuthForm
        mode={mode}
        onModeChange={setMode}
        secondaryAction={<button type="button" className="btn" onClick={() => { enterOffline(); setSurface('editor') }}>离线回到工作区</button>}
      />
      <button type="button" className="surface-auth-settings" onClick={() => openSettings('community')}>
        <AppIcon name="settings" size={13} />打开账号设置
      </button>
    </section>
  )
}

export function CommunityAuthForm({ mode, onModeChange, onAuthenticated, secondaryAction }: {
  mode: CommunityAuthMode
  onModeChange: (mode: CommunityAuthMode) => void
  onAuthenticated?: () => void
  secondaryAction?: ReactNode
}) {
  const auth = useWorkspaceStore((state) => state.communityAuth)
  const login = useWorkspaceStore((state) => state.loginCommunity)
  const register = useWorkspaceStore((state) => state.registerCommunity)
  const requestEmailVerification = useWorkspaceStore((state) => state.requestCommunityEmailVerification)
  const retry = useWorkspaceStore((state) => state.refreshCommunityAuth)
  const [attempted, setAttempted] = useState(false)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [email, setEmail] = useState('')
  const [verificationCode, setVerificationCode] = useState('')
  const [codeCooldown, setCodeCooldown] = useState(0)
  const [codeHint, setCodeHint] = useState('')
  const mounted = useRef(false)
  const codeTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const busy = auth.status === 'loading' || auth.status === 'checking'
  const authError = attempted || auth.status === 'error' ? auth.error : null

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (codeTimerRef.current) clearInterval(codeTimerRef.current)
    }
  }, [])

  const startCodeCooldown = () => {
    setCodeCooldown(CODE_RESEND_COOLDOWN_SECONDS)
    if (codeTimerRef.current) clearInterval(codeTimerRef.current)
    codeTimerRef.current = setInterval(() => {
      setCodeCooldown((seconds) => {
        if (seconds <= 1) {
          if (codeTimerRef.current) clearInterval(codeTimerRef.current)
          codeTimerRef.current = null
          return 0
        }
        return seconds - 1
      })
    }, 1000)
  }

  const requestCode = () => {
    if (!email.trim() || codeCooldown > 0 || busy) return
    setCodeHint('')
    void requestEmailVerification(email.trim())
      .then(() => {
        if (!mounted.current) return
        setCodeHint('验证码已发送，请查收邮箱')
        startCodeCooldown()
      })
      .catch((error: unknown) => {
        setCodeHint(error instanceof Error ? error.message : String(error))
      })
  }

  const requiresCode = mode === 'register' && Boolean(email.trim())
  const canSubmit = !busy && Boolean(username.trim() && password && (!requiresCode || verificationCode.trim()))

  const submit = async () => {
    if (!canSubmit) return
    if (mode === 'register' && password !== confirmPassword) {
      setCodeHint('两次输入的密码不一致')
      return
    }
    setAttempted(true)
    setCodeHint('')
    const authenticated = mode === 'login' ? await login(username, password) : await register({
      username: username.trim(),
      password,
      ...(requiresCode ? { email: email.trim(), verificationCode: verificationCode.trim() } : {}),
    })
    if (authenticated && mounted.current) onAuthenticated?.()
  }

  return (
    <>
      <p className="surface-auth-note">密码只用于登录，不会保存到本机。</p>
      <form className="surface-auth-form" onSubmit={(event) => { event.preventDefault(); void submit() }}>
        {mode === 'register' && (
          <label className="surface-auth-field">
            <span>邮箱{email.trim() ? '' : '（选填，用于接收验证码与找回密码）'}</span>
            <input
              className="input"
              type="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              autoComplete="email"
              maxLength={320}
              disabled={busy}
            />
          </label>
        )}
        {mode === 'register' && email.trim() !== '' && (
          <label className="surface-auth-field">
            <span>邮箱验证码</span>
            <div className="surface-auth-code-row">
              <input
                className="input"
                value={verificationCode}
                onChange={(event) => setVerificationCode(event.target.value)}
                autoComplete="one-time-code"
                maxLength={12}
                disabled={busy}
              />
              <button
                type="button"
                className="btn"
                onClick={requestCode}
                disabled={busy || !email.trim() || codeCooldown > 0}
              >
                {codeCooldown > 0 ? `${codeCooldown}s 后重发` : '获取验证码'}
              </button>
            </div>
          </label>
        )}
        <label className="surface-auth-field">
          <span>用户名</span>
          <input
            className="input"
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            autoComplete="username"
            maxLength={64}
            disabled={busy}
          />
        </label>
        <label className="surface-auth-field">
          <span>密码</span>
          <input
            className="input"
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
            disabled={busy}
          />
        </label>
        {mode === 'register' && (
          <label className="surface-auth-field">
            <span>确认密码</span>
            <input
              className="input"
              type="password"
              value={confirmPassword}
              onChange={(event) => setConfirmPassword(event.target.value)}
              autoComplete="new-password"
              disabled={busy}
            />
          </label>
        )}
        <div className="surface-auth-actions">
          <button type="submit" className="btn primary" disabled={!canSubmit}>
            {mode === 'login' ? (busy ? '正在登录…' : '登录云仓库') : (busy ? '正在注册…' : '注册并登录')}
          </button>
          {secondaryAction}
        </div>
      </form>
      <div className="surface-auth-status" role="status">
        {authError && <span className="surface-auth-error">{authError}</span>}
        {codeHint && <span className="surface-auth-note">{codeHint}</span>}
        {auth.status === 'checking' && '正在恢复已有登录状态…'}
        {auth.status === 'loading' && (mode === 'login' ? '正在登录云仓库…' : '正在注册云仓库…')}
        {auth.status === 'offline' && '当前为离线状态。'}
      </div>
      <div className="surface-auth-links">
        <button
          type="button"
          className="surface-auth-switch"
          disabled={busy}
          onClick={() => {
            onModeChange(mode === 'login' ? 'register' : 'login')
            setCodeHint('')
            setPassword('')
            setConfirmPassword('')
            setVerificationCode('')
            setAttempted(false)
          }}
        >
          {mode === 'login' ? '没有账号？注册新账号' : '已有账号？返回登录'}
        </button>
        {auth.status === 'error' && !attempted && <button type="button" className="btn" onClick={() => void retry()}>重新检查</button>}
      </div>
    </>
  )
}
