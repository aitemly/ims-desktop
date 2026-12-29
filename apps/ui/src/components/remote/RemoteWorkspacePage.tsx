import { useState } from 'react'
import { APP_DISPLAY_NAME } from '@ims/contracts'
import { useAuthState } from '../AuthGate'
import { Icon } from '../Icon'
import { RemoteConnectionPanel } from './RemoteConnectionPanel'
import { useRemote } from './RemoteProvider'
import { useSettingsPanel } from '../settings/SettingsProvider'
import { describeRemoteStatus } from './remote-status'
import { useAdapter } from '../../context/adapter'

interface RemoteWorkspacePageProps {
  onLogout: () => Promise<void>
  remoteBackendAvailable?: boolean
  localBackendAvailable?: boolean
}

/** 活动源为远端但无法进入远端工作区时的唯一界面；绝不展示本地货品作为替代。 */
export function RemoteWorkspacePage({ onLogout, remoteBackendAvailable = true, localBackendAvailable = true }: RemoteWorkspacePageProps) {
  const adapter = useAdapter()
  const { state } = useRemote()
  const settingsPanel = useSettingsPanel()
  const { auth } = useAuthState()
  const [switching, setSwitching] = useState(false)
  const [switchError, setSwitchError] = useState<string | null>(null)
  const [loggingOut, setLoggingOut] = useState(false)
  const view = describeRemoteStatus(state)

  async function switchToLocal() {
    if (switching) return
    setSwitching(true)
    setSwitchError(null)
    try {
      await adapter.business.dataSource.switch({ target: 'local' })
    } catch (cause) {
      console.error('Failed to switch from remote to local:', cause)
      setSwitchError('切换到本地失败，请重试')
    } finally {
      setSwitching(false)
    }
  }

  async function logoutLocal() {
    if (loggingOut) return
    setLoggingOut(true)
    try {
      await onLogout()
    } finally {
      setLoggingOut(false)
    }
  }

  return (
    <main className="auth-page remote-workspace-page">
      <section className="auth-card remote-workspace-card" aria-labelledby="remote-workspace-title">
        <div className="auth-brand">
          <span className="auth-brand-icon"><Icon name="box" /></span>
          <span>{APP_DISPLAY_NAME}</span>
        </div>
        <div className="auth-heading">
          <div className="eyebrow">REMOTE WORKSPACE</div>
          <h1 id="remote-workspace-title">{view.title}</h1>
          <p>{view.description}</p>
          {!remoteBackendAvailable && <p className="settings-hint">当前已选择远端数据，但当前版本未注入远端货品数据访问实现；不会切换到本地数据。</p>}
        </div>
        <p className="remote-isolation-note">
          <Icon name="alert" />当前不会显示本地数据，也不会自动切换数据源。
        </p>
        <RemoteConnectionPanel variant="page" />
        {switchError && <p className="settings-form-error" role="alert">{switchError}</p>}
        <div className="remote-workspace-actions">
          <button type="button" className="button primary" disabled={switching || !localBackendAvailable} aria-busy={switching} title={!localBackendAvailable ? '本地数据服务未在当前版本中启用' : undefined} onClick={() => void switchToLocal()}>
            {switching && <span className="loading-spinner" aria-hidden="true" />}
            {switching ? '正在切换…' : '切换到本地数据'}
          </button>
          <button type="button" className="button" aria-label="打开全局设置" onClick={() => settingsPanel.open('account')}>全局设置</button>
          {auth.loginEnabled && (
            <button type="button" className="button" disabled={loggingOut} onClick={() => void logoutLocal()}>
              {loggingOut ? '正在退出…' : '退出本地登录'}
            </button>
          )}
        </div>
      </section>
    </main>
  )
}
