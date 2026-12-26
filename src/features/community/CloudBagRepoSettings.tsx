import { useState } from 'react'
import { PanelState } from '../../components/PanelState'
import type { CloudBagApi, CloudBagRepo } from '../../services/cloudBagApi'

export function SettingsView({ api, repo, canWrite, onChanged, onDeleted }: { api: CloudBagApi; repo: CloudBagRepo; canWrite: boolean; onChanged: () => void; onDeleted: () => void }) {
  const [title, setTitle] = useState(repo.title)
  const [description, setDescription] = useState(repo.description)
  const [tags, setTags] = useState((repo.tags ?? []).join(', '))
  const [busy, setBusy] = useState(false)
  const [destroying, setDestroying] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const isOwner = repo.myRole === 'owner'
  const save = async () => {
    setBusy(true)
    setMessage(null)
    try {
      await api.updateRepo(repo.slug, {
        title: title.trim(),
        description: description.trim(),
        tags: tags.split(/[,，]/).map((item) => item.trim()).filter(Boolean).slice(0, 8),
      })
      setMessage('已保存仓库设置')
      onChanged()
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }
  const destroy = async () => {
    // 在途守卫：删除按钮若无 in-flight 状态，连点会并发两次 deleteRepo（第二次 not_found）。
    if (destroying) return
    if (!window.confirm(`确定删除仓库「${repo.title}」吗？仓库将对成员不可见（软删除）。`)) return
    setDestroying(true)
    try {
      await api.deleteRepo(repo.slug)
      onChanged()
      // 仓库已软删除：留在详情页只会拿到 not_found。直接回列表并让列表重新取数，
      // 避免「点了删除界面没变化」，也避免列表继续显示已删除仓库。
      onDeleted()
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err))
    } finally {
      setDestroying(false)
    }
  }
  if (!isOwner) return <PanelState kind="empty" title="仅所有者可修改仓库设置" description={`你的角色：${repo.myRole ?? '无'}。`} />
  const writeTitle = canWrite ? undefined : '请先完成邮箱认证后再管理仓库'
  return (
    <div className="cloudbag-section">
      {!canWrite && <div className="local-note community-warning">请先完成邮箱认证后再管理仓库（保存设置 / 删除仓库在认证前不可用）。</div>}
      <div className="community-form">
        <label>仓库名称<input value={title} onChange={(event) => setTitle(event.target.value)} maxLength={128} /></label>
        <label>仓库简介<textarea value={description} onChange={(event) => setDescription(event.target.value)} maxLength={500} rows={4} /></label>
        <label>标签<input value={tags} onChange={(event) => setTags(event.target.value)} placeholder="逗号分隔，最多 8 个" /></label>
      </div>
      {message && <div className={`local-note${message === '已保存仓库设置' ? '' : ' community-warning'}`} role="status">{message}</div>}
      <div className="cloudbag-unsupported-row">
        <button className="btn primary" disabled={busy || !canWrite} title={writeTitle} onClick={() => void save()}>{busy ? '保存中…' : '保存设置'}</button>
        <button className="btn-danger" disabled={busy || destroying || !canWrite} title={destroying ? '正在删除仓库…' : writeTitle} onClick={() => void destroy()}>{destroying ? '删除中…' : '删除仓库'}</button>
      </div>
    </div>
  )
}

