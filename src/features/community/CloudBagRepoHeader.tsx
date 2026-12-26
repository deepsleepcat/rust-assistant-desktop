import { AppIcon } from '../../components/AppIcon'
import type { CloudBagRepo } from '../../services/cloudBagApi'
import { formatBytes } from './cloudBagData'

const VISIBILITY_LABELS: Record<CloudBagRepo['visibility'], string> = { private: '私有', public: '公开', link: '链接可见' }
const REPO_TYPE_LABELS: Record<NonNullable<CloudBagRepo['repoType']>, string> = { mod: '单模组仓', collection: '模组集合仓', asset: '素材仓' }

export function CloudBagRepoHeader({ repo, onBack, canSync, syncTitle, onSync }: {
  repo: CloudBagRepo
  onBack: () => void
  canSync: boolean
  syncTitle: string
  onSync: () => void
}) {
  return (
      <div className="community-card post-card cloudbag-repo-head">
        <div className="post-card-title">
          <button className="btn-sm" onClick={onBack} title="返回仓库列表">← 返回</button>
          <span>{repo.title}</span>
          <span className="badge info">{REPO_TYPE_LABELS[repo.repoType ?? 'mod'] ?? repo.repoType}</span>
          <span className="badge">{VISIBILITY_LABELS[repo.visibility] ?? repo.visibility}</span>
          {repo.myRole && <span className="badge info">{repo.myRole === 'owner' ? '所有者' : repo.myRole === 'editor' ? '编辑者' : '查看者'}</span>}
        </div>
        <div className="post-card-meta">
          {repo.versionCount} 版本，{repo.fileCount} 文件，{formatBytes(repo.totalSize)}
          {repo.quota && `，配额 ${formatBytes(repo.quota.usedBytes)} / ${formatBytes(repo.quota.limitBytes)}`}
        </div>
        {repo.description && <p>{repo.description}</p>}
        <div className="mod-tags">{(repo.tags ?? []).map((tag) => <span className="badge" key={tag}>{tag}</span>)}</div>
        <div className="cloudbag-unsupported-row">
          <button className="btn primary" disabled={!canSync} title={syncTitle} onClick={onSync}>
            <AppIcon name="upload" size={12} /> 同步本地项目
          </button>
        </div>
      </div>
  )
}
