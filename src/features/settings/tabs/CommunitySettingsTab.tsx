/**
 * 设置 → 社区：服务器连接测试、账号密码登录、邮箱认证、退出。
 * 从 SettingsModal 拆出（M39 巨型函数治理）；认证状态来自工作区 store 的 communityAuth。
 */
import { useState } from 'react'
import { useWorkspaceStore } from '../../../stores/workspace'
import { createCommunityApi } from '../../../services/communityApi'

export function CommunitySettingsTab() {
  const settings = useWorkspaceStore((s) => s.settings)
  const communityAuth = useWorkspaceStore((s) => s.communityAuth)
  const loginCommunity = useWorkspaceStore((s) => s.loginCommunity)
  const logoutCommunity = useWorkspaceStore((s) => s.logoutCommunity)
  const [communityCheck, setCommunityCheck] = useState<string | null>(null)
  const [communityChecking, setCommunityChecking] = useState(false)
  const communityUser = communityAuth.user
  const signedIn = communityAuth.status === 'signed_in'
  const accountStatus = signedIn ? communityUser?.display_name || communityUser?.username || '已登录'
    : communityAuth.status === 'loading' ? '正在登录'
    : communityAuth.status === 'checking' ? '正在检查会话'
    : communityAuth.status === 'error' ? '会话检查失败' : '未登录'
  const [communityUsername, setCommunityUsername] = useState('')
  const [communityPassword, setCommunityPassword] = useState('')
  const [communityEmail, setCommunityEmail] = useState('')
  const [communityVerificationCode, setCommunityVerificationCode] = useState('')
  const [communityVerificationBusy, setCommunityVerificationBusy] = useState(false)
  const [communityBindingBusy, setCommunityBindingBusy] = useState(false)

  // 社区页签错误直接派生显示（communityCheck 为操作反馈，communityAuth.error 为认证错误）
  const communityError = communityCheck ?? (communityAuth.status === 'error' ? communityAuth.error : null)

  const requestCommunityVerification = async () => {
    setCommunityVerificationBusy(true)
    setCommunityCheck(null)
    try {
      await createCommunityApi(settings.ai.communityEndpoint).requestVerification(communityEmail.trim())
      setCommunityCheck('✓ 验证码已发送，请查收邮箱')
    } catch (err) {
      setCommunityCheck(`✗ ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setCommunityVerificationBusy(false)
    }
  }

  const bindCommunityEmail = async () => {
    if (communityAuth.status !== 'signed_in') return
    setCommunityBindingBusy(true)
    setCommunityCheck(null)
    const accountId = communityUser?.id
    try {
      const user = await createCommunityApi(settings.ai.communityEndpoint).bindEmail(communityEmail.trim(), communityVerificationCode.trim())
      const current = useWorkspaceStore.getState().communityAuth
      if (current.status !== 'signed_in' || current.user?.id !== accountId) return
      useWorkspaceStore.setState({ communityAuth: { status: 'signed_in', user, error: null } })
      setCommunityVerificationCode('')
      setCommunityCheck('✓ 邮箱认证完成')
    } catch (err) {
      setCommunityCheck(`✗ ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setCommunityBindingBusy(false)
    }
  }

  return (
    <div className="setting-section">
      <div className="setting-title">云仓库账号</div>
      <div className="setting-row">
        <span className="label">账号状态</span>
        <span role="status">{accountStatus}</span>
        {!signedIn && <span className="desc">本地编辑可用</span>}
      </div>
      <div className="setting-row">
        <span className="label">服务器连接</span>
        <button
          className="btn"
          disabled={communityChecking}
          onClick={async () => {
            setCommunityChecking(true)
            setCommunityCheck(null)
            try {
              const result = await createCommunityApi(settings.ai.communityEndpoint).health()
              setCommunityCheck(`✓ 在线，${result.version ?? '未知版本'}`)
            } catch (err) {
              setCommunityCheck(`✗ ${err instanceof Error ? err.message : String(err)}`)
            } finally {
              setCommunityChecking(false)
            }
          }}
        >
          {communityChecking ? '测试中…' : '测试连接'}
        </button>
        {communityError && <span style={{ fontSize: 12, color: communityError.startsWith('✓') ? 'var(--text-secondary)' : 'var(--danger)' }}>{communityError}</span>}
      </div>
      <div className="setting-row community-auth-row">
        <span className="label">
          账号密码登录
          <div className="desc">密码仅用于本次登录，不会保存；会话凭据由系统安全存储加密保管。</div>
        </span>
        <input
          aria-label="云仓库用户名"
          value={communityUsername}
          onChange={(e) => setCommunityUsername(e.target.value)}
          placeholder="用户名"
          autoComplete="username"
          maxLength={64}
          style={{ width: 150 }}
        />
        <input
          aria-label="云仓库密码"
          type="password"
          value={communityPassword}
          onChange={(e) => setCommunityPassword(e.target.value)}
          placeholder="密码"
          autoComplete="current-password"
          style={{ width: 150 }}
        />
        <button
          className="btn primary"
          disabled={communityAuth.status === 'loading' || communityAuth.status === 'checking' || !communityUsername.trim() || !communityPassword}
          onClick={() => void loginCommunity(communityUsername, communityPassword)}
        >
          {signedIn ? '重新登录 / 切换账号' : communityAuth.status === 'loading' ? '登录中…' : '登录云仓库'}
        </button>
        {communityAuth.status === 'error' && <span className="setting-error-inline">{communityAuth.error}</span>}
      </div>
      {communityUser && <div className="local-note">当前账号：{communityUser.display_name ?? communityUser.username}，会话已安全保存在本机</div>}
      <div className="setting-row">
        <span className="label">邮箱绑定与认证</span>
        <span className="desc">{!signedIn ? '登录后可绑定邮箱并完成认证'
          : communityUser?.email_verified === true ? `${communityUser.email ? `${communityUser.email}，` : ''}已认证`
          : communityUser?.email_verified === false ? '邮箱未认证' : '暂未获取邮箱认证状态'}</span>
      </div>
      {communityUser && communityUser.email_verified === false && <div className="setting-row community-auth-row">
        <span className="label">
          完成邮箱认证
          <div className="desc">服务器要求邮箱认证时，认证后才能管理云仓库（保存设置、发布版本等）</div>
        </span>
        <input aria-label="认证邮箱" type="email" value={communityEmail} onChange={(e) => setCommunityEmail(e.target.value)} placeholder="邮箱" style={{ width: 180 }} />
        <input aria-label="认证邮箱验证码" value={communityVerificationCode} onChange={(e) => setCommunityVerificationCode(e.target.value)} placeholder="邮箱验证码" style={{ width: 140 }} />
        <button className="btn" disabled={communityVerificationBusy || !communityEmail.trim()} onClick={() => void requestCommunityVerification()}>{communityVerificationBusy ? '发送中…' : '发送验证码'}</button>
        <button className="btn primary" disabled={communityBindingBusy || !communityEmail.trim() || !communityVerificationCode.trim()} onClick={() => void bindCommunityEmail()}>{communityBindingBusy ? '认证中…' : '完成认证'}</button>
      </div>}
      {communityAuth.status === 'signed_in' && <div className="setting-row"><span className="label">退出云仓库账号</span><button className="btn" onClick={() => {
        void logoutCommunity().then(() => setCommunityCheck('已退出云仓库账号'))
      }}>退出登录</button></div>}
    </div>
  )
}
