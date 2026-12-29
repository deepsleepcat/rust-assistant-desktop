import { AppIcon } from '../../../components/AppIcon'
import { Modal } from '../../../components/Modal'
import { useWorkspaceStore } from '../../../stores/workspace'
import type { CheckLocation } from '../../../types/bridge'
import { joinProjectPath } from '../../../utils/projectPath'

type CheckIssue = { level: 'error' | 'warning' | 'info'; message: string; file?: string; locations?: CheckLocation[] }

export function CheckModal({ title, source, issues, scanned, pending, failure, onRetry, onClose }: {
  title: string
  source: '单位检查' | '运行前检查'
  issues: CheckIssue[]
  scanned?: string
  pending?: boolean
  failure?: string
  onRetry?: () => void
  onClose: () => void
}) {
  const errors = issues.filter((issue) => issue.level === 'error')
  const warnings = issues.filter((issue) => issue.level === 'warning')
  const info = issues.filter((issue) => issue.level === 'info')
  const projectId = useWorkspaceStore((s) => s.activeProjectId)
  const askAi = (issue: CheckIssue) => {
    if (!projectId) return
    const locations = issue.locations?.length
      ? issue.locations.map(({ file, line }) => ({ path: file, ...(line && line > 0 ? { line } : {}) }))
      : issue.file ? [{ path: issue.file }] : []
    if (useWorkspaceStore.getState().askAiAboutModCheck(projectId, {
      kind: 'modCheck', source, severity: issue.level, message: issue.message, locations,
    })) onClose()
  }

  const openLocation = ({ file, line }: CheckLocation) => {
    const store = useWorkspaceStore.getState()
    const project = store.projects.find((item) => item.id === store.activeProjectId)
    if (!project) return
    const path = joinProjectPath(project.rootPath, file)
    onClose()
    if (line) store.jumpToFileLine(path, line)
    else void store.openFile(path)
  }

  return (
    <Modal title={title} onClose={onClose} footer={<button className="btn primary" onClick={onClose}>关闭</button>}>
      <div className="mod-check-body">
        <p className="mod-check-summary">{scanned && `${scanned} · `}只检查已保存的文件</p>
        {pending ? <p className="mod-check-summary" role="status">正在检查模组…</p>
          : failure ? <div role="alert" className="setting-error">检查失败：{failure}{onRetry && <button className="btn" onClick={onRetry}>重试</button>}</div>
            : issues.length === 0 ? <p className="mod-check-ok" role="status"><AppIcon name="check" size={14} /> 未发现问题</p>
              : <>
                  <p className="mod-check-summary" role="status">
                    <span className="mod-check-count-error">{errors.length} 个错误</span> · {warnings.length} 个警告{info.length > 0 && ` · ${info.length} 条提示`}
                  </p>
                  <ul className="mod-check-list" aria-label="检查问题">
                    {[...errors, ...warnings, ...info].map((issue, i) => (
                      <li key={i} className={`mod-check-${issue.level}`}>
                        <AppIcon name={issue.level === 'error' ? 'cross' : issue.level === 'warning' ? 'warn' : 'info'} size={14} />
                        <div className="mod-check-issue">
                          <p>{issue.message}</p>
                          {issue.locations?.map((location) => (
                            <button key={`${location.file}:${location.line ?? ''}`} type="button" className="btn mod-check-location" onClick={() => openLocation(location)} title={location.file}>
                              <code>{location.file}{location.line ? `:${location.line}` : ''}</code>
                              <span>{location.line ? '定位' : '打开文件'}</span>
                            </button>
                          ))}
                          {!issue.locations?.length && issue.file && <code>{issue.file}</code>}
                          {projectId && <button type="button" className="btn mod-check-location" onClick={() => askAi(issue)} title="加入 AI 草稿，不会立即发送">问 AI</button>}
                        </div>
                      </li>
                    ))}
                  </ul>
                </>}
      </div>
    </Modal>
  )
}
