import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react'
import type { DataSourceState } from '@ims/contracts'
import { Icon } from '../Icon'
import { RemoteWorkspacePage } from './RemoteWorkspacePage'
import { DataSourceGateNotice } from './DataSourceGateNotice'
import { useRemote } from './RemoteProvider'
import { useAdapter } from '../../context/adapter'

interface WorkspaceGateProps {
  onLogout: () => Promise<void>
  children: ReactNode
}

/**
 * 数据源工作区入口。状态未知或读取失败时不渲染任何业务数据；
 * 活动源为远端时，只有远端后端和远端会话都可用才进入工作区。
 */
export function WorkspaceGate({ onLogout, children }: WorkspaceGateProps) {
  const adapter = useAdapter()
  const [state, setState] = useState<DataSourceState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [retryRevision, setRetryRevision] = useState(0)
  const revisionRef = useRef(0)
  const { state: remoteState } = useRemote()

  useEffect(() => {
    let active = true
    const revision = ++revisionRef.current
    setError(null)
    const unsubscribe = adapter.business.dataSource.onChanged((next) => {
      if (!active) return
      revisionRef.current += 1
      setState(next)
      setError(null)
    })
    void adapter.business.dataSource.getState().then((next) => {
      if (active && revisionRef.current === revision) setState(next)
    }).catch((cause: unknown) => {
      if (!active || revisionRef.current !== revision) return
      console.error('Failed to read the data source state:', cause)
      setError('无法确认当前数据源')
    })
    return () => {
      active = false
      revisionRef.current += 1
      unsubscribe()
    }
  }, [retryRevision])

  if (error !== null) {
    return (
      <main className="auth-page">
        <section className="auth-card auth-status-card" aria-labelledby="workspace-error-title">
          <span className="empty-icon"><Icon name="alert" /></span>
          <h1 id="workspace-error-title">无法确认当前数据源</h1>
          <p role="alert">为避免显示错误的数据，工作区保持锁定。</p>
          <button type="button" className="button primary" onClick={() => setRetryRevision((value) => value + 1)}>重新检查</button>
        </section>
      </main>
    )
  }

  if (state === null) {
    return (
      <main className="auth-page">
        <section className="auth-card auth-status-card">
          <div className="auth-loading" role="status">
            <span className="loading-spinner" aria-hidden="true" />
            <p>正在确认数据源…</p>
          </div>
        </section>
      </main>
    )
  }

  // 显式“无选择”或“所选后端未注册”：不挂载任何业务工作区，提供显式操作与配置入口
  if (state.active === null || (state.active === 'local' && !state.availableSources.local)) {
    return <DataSourceGateNotice state={state} onLogout={onLogout} />
  }
  const remoteWorkspaceReady = state.availableSources.remote && remoteState?.status === 'authenticated'
  if (state.active === 'remote' && !remoteWorkspaceReady) {
    return <RemoteWorkspacePage onLogout={onLogout} remoteBackendAvailable={state.availableSources.remote} localBackendAvailable={state.availableSources.local} />
  }

  // generation 变化时重挂载整个业务工作区（查询、弹窗、选择、toast、设置与预览快照一并重置）
  return <Fragment key={state.generation}>{children}</Fragment>
}
