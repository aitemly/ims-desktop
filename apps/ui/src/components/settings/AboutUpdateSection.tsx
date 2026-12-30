import { useState } from 'react'
import { ToggleSwitch } from './ToggleSwitch'
import { useSettings } from './SettingsProvider'
import { formatBytes, useUpdate } from '../update/UpdateProvider'

function formatCheckedAt(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString('zh-CN', { hour12: false })
}

export function AboutUpdateSection() {
  const { state, check, download, install, openReleasePage } = useUpdate()
  const { settings, update } = useSettings()
  const [busy, setBusy] = useState<'check' | 'download' | 'install' | 'toggle' | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  if (!state) return null

  const { status } = state
  const progress = state.progress

  async function runCheck() {
    setBusy('check')
    setActionError(null)
    const result = await check()
    if (!result.ok) setActionError(result.error.message)
    setBusy(null)
  }

  async function runDownload() {
    setBusy('download')
    setActionError(null)
    const result = await download()
    if (!result.ok) setActionError(result.error.message)
    setBusy(null)
  }

  async function runInstall() {
    setBusy('install')
    setActionError(null)
    const result = await install()
    if (!result.ok) {
      setActionError(result.error.message)
      setBusy(null)
    }
  }

  async function toggleAutoCheck() {
    if (!settings || busy) return
    setBusy('toggle')
    setActionError(null)
    const result = await update({ update: { autoCheck: !settings.update.autoCheck } })
    if (!result.ok) setActionError(result.error.message)
    setBusy(null)
  }

  const canRetryDownload = status === 'error' && state.lastFailedAction === 'download'
  const autoCheck = settings?.update.autoCheck ?? true

  return (
    <div className="update-section">
      <div className="update-version-card">
        <div>
          <strong>当前版本 v{state.currentVersion}</strong>
          <p>更新来自公开的 GitHub Releases（aitemly/ims-desktop），不会自动下载。</p>
        </div>
        <div className="update-version-actions">
          <button
            type="button"
            className="button primary"
            disabled={!state.supported || status === 'checking' || status === 'downloading' || busy !== null}
            onClick={() => void runCheck()}
          >
            {status === 'checking' || busy === 'check' ? '正在检查…' : '检查更新'}
          </button>
          <button type="button" className="button" onClick={() => void openReleasePage()}>打开发布页</button>
        </div>
      </div>

      {!state.supported && (
        <p className="settings-account" role="status">{state.unsupportedReason}</p>
      )}

      {state.supported && (
        <div className="settings-row">
          <div className="settings-row-text">
            <strong id="settings-auto-check-label">自动检查更新</strong>
            <p>启动后及使用期间定期检查新版本并提示，下载与安装仍需手动确认。</p>
          </div>
          <ToggleSwitch
            id="settings-auto-check-toggle"
            checked={autoCheck}
            labelledBy="settings-auto-check-label"
            busy={busy === 'toggle'}
            onToggle={() => void toggleAutoCheck()}
          />
        </div>
      )}

      <div className="update-status-box" aria-live="polite">
        {status === 'idle' && state.supported && <p>尚未检查更新{autoCheck ? '，应用将在后台自动检查' : '，可点击上方按钮手动检查'}。</p>}
        {status === 'checking' && <p><span className="loading-spinner" aria-hidden="true" />正在从 GitHub Releases 检查新版本…</p>}
        {status === 'up-to-date' && (
          <p className="settings-success">
            当前已是最新版本（v{state.currentVersion}）{state.lastCheckedAt ? `，检查时间 ${formatCheckedAt(state.lastCheckedAt)}` : ''}。
          </p>
        )}
        {status === 'available' && (
          <div className="update-available-box">
            <p><strong>发现新版本 v{state.availableVersion}</strong>（当前 v{state.currentVersion}）</p>
            <div className="update-version-actions">
              <button
                type="button"
                className="button primary"
                disabled={busy !== null}
                onClick={() => void runDownload()}
              >
                立即下载更新
              </button>
              <button type="button" className="button" onClick={() => void openReleasePage()}>查看发布说明</button>
            </div>
            {state.releaseNotes && (
              <details className="update-notes">
                <summary>更新日志</summary>
                <pre>{state.releaseNotes}</pre>
              </details>
            )}
          </div>
        )}
        {status === 'downloading' && (
          <div className="update-downloading-box">
            <p>
              正在下载 v{state.availableVersion ?? ''}：{Math.round(progress?.percent ?? 0)}%
              {progress ? `（${formatBytes(progress.transferred)} / ${formatBytes(progress.total)}）` : ''}
            </p>
            <div className="update-progress-track" aria-hidden="true">
              <div
                className="update-progress-fill"
                style={{ width: `${Math.min(100, Math.max(0, progress?.percent ?? 0))}%` }}
              />
            </div>
          </div>
        )}
        {status === 'downloaded' && (
          <div className="update-downloaded-box">
            <p className="settings-success">v{state.availableVersion} 已下载完成。点击重启并安装后，应用将关闭并自动更新。</p>
            <div className="update-version-actions">
              <button type="button" className="button primary" disabled={busy !== null} onClick={() => void runInstall()}>
                {busy === 'install' ? '正在重启…' : '重启并安装'}
              </button>
            </div>
          </div>
        )}
        {status === 'error' && (
          <div className="update-error-box">
            <p className="settings-form-error" role="alert">{state.error ?? '检查更新失败，请稍后重试。'}</p>
            <div className="update-version-actions">
              {canRetryDownload ? (
                <button type="button" className="button primary" disabled={busy !== null} onClick={() => void runDownload()}>
                  重新下载
                </button>
              ) : (
                <button
                  type="button"
                  className="button"
                  disabled={busy !== null || !state.supported}
                  onClick={() => void runCheck()}
                >
                  重新检查
                </button>
              )}
              <button type="button" className="link-button" onClick={() => void openReleasePage()}>前往发布页手动下载</button>
            </div>
          </div>
        )}
        {actionError && status !== 'error' && <p className="settings-form-error" role="alert">{actionError}</p>}
      </div>
    </div>
  )
}
