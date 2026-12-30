import { useState } from 'react'
import type { DataSource, DataSourceState } from '@ims/contracts'
import { useAuthState } from '../AuthGate'
import { Icon } from '../Icon'
import { extractSwitchErrorMessage } from '../../model/errors'
import { useAdapter } from '../../context/adapter'
import { useSettingsPanel } from '../settings/SettingsProvider'
import { RemoteConnectionPanel } from './RemoteConnectionPanel'
import { DataSourceSwitcher } from '../DataSourceSwitcher'

interface DataSourceGateNoticeProps {
  readonly state: DataSourceState
  readonly onLogout: () => Promise<void>
}

/**
 * 显式“未选择数据源”或“已选源缺失”的状态页：
 * 绝不展示本地货品、绝不自动改源；只提供可用的显式选择入口与全局设置入口。
 */
export function DataSourceGateNotice({ state, onLogout }: DataSourceGateNoticeProps) {
  const adapter = useAdapter()
  const { auth } = useAuthState()
  const settingsPanel = useSettingsPanel()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [loggingOut, setLoggingOut] = useState(false)

  const unselected = state.active === null
  const noBackends = !state.availableSources.local && !state.availableSources.remote
  const title = unselected
    ? noBackends ? '尚未配置可用的数据源' : '尚未选择数据源'
    : '已选择的数据源不可用'

  const description = unselected
    ? noBackends
      ? '当前应用未启用本地或远端业务数据源，不会默认使用本地数据。可在全局设置中检查配置。'
      : '当前尚未选择业务数据源。请选择本地或远端数据源后进入工作区；普通业务操作不会自行选择后端。'
    : `已选择${state.active === 'local' ? '本地' : '远端'}数据源，但该数据服务在当前版本中未启用或不可用。系统保持原选择，不会自动切换到其他数据源。`

  async function choose(target: DataSource) {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await adapter.business.dataSource.switch({ target })
    } catch (cause) {
      setError(extractSwitchErrorMessage(cause, '切换数据源失败，请重试'))
    } finally {
      setBusy(false)
    }
  }

  const showRemotePanel = unselected || state.active === 'local' || state.active === 'remote'

  return (
    <main className="auth-page remote-workspace-page" aria-labelledby="datasource-gate-title">
      <section className="auth-card remote-workspace-card">
        <div className="auth-brand">
          <span className="auth-brand-icon"><Icon name="box" /></span>
          <span>数据源选择</span>
        </div>
        <div className="auth-heading">
          <div className="eyebrow">DATA SOURCE</div>
          <h1 id="datasource-gate-title">{title}</h1>
          <p>{description}</p>
        </div>

        <div className="gate-source-switcher"><DataSourceSwitcher /></div>
        {error && <p className="settings-form-error" role="alert">{error}</p>}

        {!noBackends && (
          <div className="remote-workspace-actions">
            {state.availableSources.local && state.active !== 'local' && (
              <button type="button" className="button" disabled={busy || state.transitioning} onClick={() => void choose('local')}>
                {state.active === null ? '使用本地数据' : '切换到本地数据'}
              </button>
            )}
            {state.availableSources.remote && state.active !== 'remote' && (
              <button type="button" className="button primary" disabled={busy || state.transitioning} onClick={() => void choose('remote')}>
                {state.active === null ? '使用远端数据' : '切换到远端数据'}
              </button>
            )}
          </div>
        )}

        {showRemotePanel && (
          <details className="gate-remote-config" open={!state.availableSources.local || state.active === null}>
            <summary>远端连接配置</summary>
            <RemoteConnectionPanel variant="page" />
          </details>
        )}

        <div className="remote-workspace-actions">
          <button type="button" className="button" aria-label="打开全局设置" onClick={() => settingsPanel.open('account')}>全局设置</button>
          {auth.loginEnabled && (
            <button
              type="button"
              className="button"
              disabled={loggingOut}
              onClick={() => {
                setLoggingOut(true)
                void onLogout().finally(() => setLoggingOut(false))
              }}
            >
              退出本地登录
            </button>
          )}
        </div>
      </section>
    </main>
  )
}
