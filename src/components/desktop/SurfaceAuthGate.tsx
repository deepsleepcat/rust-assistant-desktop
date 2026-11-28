import { useRef, useState } from 'react'
import { AppIcon } from '../AppIcon'
import { useWorkspaceStore } from '../../stores/workspace'

type GateMode = 'login' | 'register'

/** 验证码重发冷却（秒）：与服务端限频（3 次/10 分钟）保持体面间隔。 */
const CODE_RESEND_COOLDOWN_SECONDS = 60

/** 工作面门禁：云仓库账号密码登录 / 邮箱验证码注册（会话令牌只进主进程 safeStorage）。 */
export function SurfaceAuthGate({ surfaceLabel, description }: { surfaceLabel: string; description: string }) {
  const auth = useWorkspaceStore((state) => state.communityAuth)
  const login = useWorkspaceStore((state) => state.loginCommunity)
  const register = useWorkspaceStore((state) => state.registerCommunity)
  const requestEmailVerification = useWorkspaceStore((state) => state.requestCommunityEmailVerification)
  const retry = useWorkspaceStore((state) => state.refreshCommunityAuth)
  const enterOffline = useWorkspaceStore((state) => state.enterOfflineMode)
  const setSurface = useWorkspaceStore((state) => state.setActiveSurface)
  const openSettings = useWorkspaceStore((state) => state.openSettings)
  const [mode, setMode] = useState<GateMode>('login')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [email, setEmail] = useState('')
  const [verificationCode, setVerificationCode] = useState('')
  const [codeCooldown, setCodeCooldown] = useState(0)
  const [codeHint, setCodeHint] = useState('')
  const codeTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const busy = auth.status === 'loading' || auth.status === 'checking'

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
        setCodeHint('验证码已发送，请查收邮箱')
        startCodeCooldown()
      })
      .catch((error: unknown) => {
        setCodeHint(error instanceof Error ? error.message : String(error))
      })
  }

  const submitRegister = () => {
    if (!username.trim() || !password || busy) return
    if (password !== confirmPassword) {
      // 复用错误条位：两次密码不一致属于表单问题，不进全局 auth.error
      setCodeHint('两次输入的密码不一致')
      return
    }
    setCodeHint('')
    void register({
      username: username.trim(),
      password,
      ...(email.trim() ? { email: email.trim() } : {}),
      ...(verificationCode.trim() ? { verificationCode: verificationCode.trim() } : {}),
    })
  }

  return (
    <section className="surface-auth-gate" aria-labelledby="surface-auth-title">
      <div className="surface-auth-mark"><AppIcon name="lock" size={18} /></div>
      <span className="surface-eyebrow">{surfaceLabel} / ONLINE ACCESS</span>
      <h1 id="surface-auth-title">{mode === 'login' ? `登录后打开${surfaceLabel}` : '注册云仓库账号'}</h1>
      <p>{description}</p>
      <p className="surface-auth-note">密码仅用于本次登录，不会保存；会话凭据由系统安全存储加密保管。没有账号？切换到注册，用邮箱验证码创建。</p>
      <form
        className="surface-auth-form"
        onSubmit={(event) => {
          event.preventDefault()
          if (mode === 'login') {
            if (!username.trim() || !password || busy) return
            void login(username.trim(), password)
          } else {
            submitRegister()
          }
        }}
      >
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
          {mode === 'login' ? (
            <button type="submit" className="btn primary" disabled={busy || !username.trim() || !password}>
              <AppIcon name="user" size={14} />{busy ? '正在登录…' : '登录云仓库'}
            </button>
          ) : (
            <button
              type="submit"
              className="btn primary"
              disabled={busy || !username.trim() || !password || (email.trim() !== '' && verificationCode.trim() === '')}
            >
              <AppIcon name="user" size={14} />{busy ? '正在注册…' : '注册并登录'}
            </button>
          )}
          <button type="button" className="btn" onClick={() => { enterOffline(); setSurface('editor') }}>
            离线回到工作区
          </button>
        </div>
      </form>
      <div className="surface-auth-status" role="status" aria-live="polite">
        {auth.status === 'error' && auth.error && <span className="surface-auth-error">{auth.error}</span>}
        {codeHint && <span className="surface-auth-note">{codeHint}</span>}
        {auth.status === 'checking' && '正在恢复已有登录状态…'}
        {auth.status === 'loading' && (mode === 'login' ? '正在登录云仓库…' : '正在注册云仓库…')}
        {auth.status === 'signed_out' && mode === 'login' && '使用云仓库账号密码登录。'}
        {auth.status === 'offline' && '当前为离线状态。'}
        <button
          type="button"
          className="surface-auth-switch"
          onClick={() => {
            setMode(mode === 'login' ? 'register' : 'login')
            setCodeHint('')
            setConfirmPassword('')
            setVerificationCode('')
          }}
        >
          {mode === 'login' ? '没有账号？注册新账号' : '已有账号？返回登录'}
        </button>
        {auth.status === 'error' && <button type="button" className="btn" onClick={() => void retry()}>重新检查</button>}
      </div>
      <button type="button" className="surface-auth-settings" onClick={() => openSettings('community')}>
        <AppIcon name="settings" size={13} />打开账号设置
      </button>
    </section>
  )
}
