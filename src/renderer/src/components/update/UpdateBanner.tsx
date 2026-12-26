import { useState } from 'react'
import { useSettingsPanel } from '../settings/SettingsProvider'
import { Icon } from '../Icon'
import { formatBytes, useUpdate } from './UpdateProvider'

/** 顶栏下方的全局更新提示：只提示与展示进度，下载与安装均由用户手动触发 */
export function UpdateBanner() {
  const { state, dismissedVersion, dismiss, download, install, openReleasePage } = useUpdate()
  const settingsPanel = useSettingsPanel()
  const [actionError, setActionError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  if (!state) return null
  const { status, availableVersion } = state
  const showBanner = status === 'available' || status === 'downloading' || status === 'downloaded'
  if (!showBanner || (status === 'available' && availableVersion !== null && dismissedVersion === availableVersion)) {
    return null
  }

  const percent = state.progress ? Math.round(state.progress.percent) : 0

  async function handleDownload() {
    setBusy(true)
    setActionError(null)
    const result = await download()
    if (!result.ok) setActionError(result.error.message)
    setBusy(false)
  }

  async function handleInstall() {
    setBusy(true)
    setActionError(null)
    const result = await install()
    if (!result.ok) {
      setActionError(result.error.message)
      setBusy(false)
    }
  }

  return (
    <div className="update-banner" role="region" aria-label="应用更新提示">
      <div className="update-banner-body">
        <Icon name="download" />
        <div className="update-banner-text">
          {status === 'available' && (
            <>
              <strong>发现新版本 v{availableVersion}</strong>
              <span>当前版本 v{state.currentVersion}，确认后可手动下载更新。</span>
            </>
          )}
          {status === 'downloading' && (
            <>
              <strong>正在下载 v{availableVersion}（{percent}%）</strong>
              {state.progress && (
                <span>
                  {formatBytes(state.progress.transferred)} / {formatBytes(state.progress.total)}
                  {state.progress.bytesPerSecond > 0 && ` · ${formatBytes(state.progress.bytesPerSecond)}/s`}
                </span>
              )}
            </>
          )}
          {status === 'downloaded' && (
            <>
              <strong>v{availableVersion} 已下载完成</strong>
              <span>重启应用后自动完成安装，请先保存正在编辑的内容。</span>
            </>
          )}
          {actionError && <span className="update-banner-error" role="alert">{actionError}</span>}
        </div>
      </div>
      <div className="update-banner-actions">
        {status === 'downloading' && (
          <div className="update-progress-track" aria-hidden="true">
            <div className="update-progress-fill" style={{ width: `${Math.min(100, Math.max(0, percent))}%` }} />
          </div>
        )}
        {status === 'available' && (
          <button type="button" className="button primary" disabled={busy} onClick={() => void handleDownload()}>
            立即下载
          </button>
        )}
        {status === 'downloaded' && (
          <button type="button" className="button primary" disabled={busy} onClick={() => void handleInstall()}>
            重启并安装
          </button>
        )}
        <button type="button" className="button" onClick={() => settingsPanel.open('about')}>查看详情</button>
        {status === 'available' && (
          <button type="button" className="link-button" onClick={() => dismiss(availableVersion)}>暂不提醒</button>
        )}
        <button type="button" className="link-button" onClick={() => void openReleasePage()}>发布页</button>
      </div>
    </div>
  )
}
