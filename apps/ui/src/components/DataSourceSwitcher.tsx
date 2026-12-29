import { useEffect, useRef, useState } from 'react'
import type { DataSource, DataSourceState } from '@ims/contracts'
import { useAdapter } from '../context/adapter'

export const DATA_SOURCE_LABELS: Record<DataSource, string> = {
  local: '本地数据',
  remote: '远端数据'
}

export const REMOTE_UNAVAILABLE_REASON = '远端数据访问尚未提供，暂不能切换'

export interface DataSourceView {
  currentLabel: string
  remoteLabel: string
  /** 窄屏使用的短标签，含义与原因保持一致 */
  remoteShortLabel: string
  remoteAvailable: boolean
  remoteDisabledReason: string | null
}

/**
 * 状态到界面文案的纯映射（导出以便渲染测试覆盖组合）。
 * 未知/未加载状态显示“正在确认数据源”，显式无选择显示“未选择数据源”，绝不默认显示为本地。
 */
export function describeDataSource(state: DataSourceState | null): DataSourceView {
  const remoteAvailable = state?.availableSources.remote === true
  const currentLabel = state === null
    ? '正在确认数据源'
    : state.active === null
      ? '未选择数据源'
      : state.active === 'local' && !state.availableSources.local
        ? '本地数据（不可用）'
        : state.active === 'remote' && !state.availableSources.remote
          ? '远端数据（未启用）'
          : DATA_SOURCE_LABELS[state.active]
  return {
    currentLabel,
    remoteLabel: remoteAvailable ? DATA_SOURCE_LABELS.remote : `${DATA_SOURCE_LABELS.remote}（暂未开放）`,
    remoteShortLabel: remoteAvailable ? '远端' : '远端（暂未开放）',
    remoteAvailable,
    remoteDisabledReason: remoteAvailable ? null : REMOTE_UNAVAILABLE_REASON
  }
}

/**
 * 顶栏的数据源状态与选择：始终显示当前模式；
 * 远端后端未提供时远端选项保持禁用并说明原因，而不是一个会失败的切换。
 */
import { extractSwitchErrorMessage } from '../model/errors.ts'
export { extractSwitchErrorMessage }

export function DataSourceSwitcher() {
  const adapter = useAdapter()
  const [state, setState] = useState<DataSourceState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const revisionRef = useRef(0)

  useEffect(() => {
    let active = true
    const revision = ++revisionRef.current
    const unsubscribe = adapter.business.dataSource.onChanged((next) => {
      if (!active) return
      // 推送可能早于 getState 返回，旧查询不能覆盖新状态
      revisionRef.current += 1
      setState(next)
    })
    void adapter.business.dataSource.getState().then((next) => {
      if (active && revisionRef.current === revision) setState(next)
    }).catch((cause: unknown) => {
      if (!active) return
      console.error('Failed to read the data source state:', cause)
      setError('无法读取数据源状态')
    })
    return () => {
      active = false
      revisionRef.current += 1
      unsubscribe()
    }
  }, [])

  async function switchTo(target: DataSource) {
    setError(null)
    try {
      const revision = ++revisionRef.current
      const next = await adapter.business.dataSource.switch({ target })
      if (revisionRef.current === revision) setState(next)
    } catch (cause) {
      console.error('Failed to switch the data source:', cause)
      setError(extractSwitchErrorMessage(cause, '切换数据源失败，请重试'))
    }
  }

  const view = describeDataSource(state)
  const active = state?.active ?? null
  // 状态未知或正在切换时禁用全部控件
  const busy = state === null || state.transitioning

  return (
    <div className="data-source" role="group" aria-label="数据源">
      <span className="data-source-current" role="status" aria-busy={busy}>
        <i className="status-dot" />{view.currentLabel}
      </span>
      <div className="data-source-options">
        <button
          type="button"
          className="data-source-option"
          aria-pressed={active === 'local'}
          disabled={busy || (state !== null && !state.availableSources.local) || active === 'local'}
          title={state !== null && !state.availableSources.local ? '本地数据服务在当前版本中未启用' : undefined}
          onClick={() => void switchTo('local')}
        >
          本地
        </button>
        <button
          type="button"
          className="data-source-option"
          aria-pressed={active === 'remote'}
          disabled={busy || !view.remoteAvailable || active === 'remote'}
          title={view.remoteDisabledReason ?? undefined}
          onClick={() => void switchTo('remote')}
        >
          <span className="data-source-label-long">{view.remoteLabel}</span>
          <span className="data-source-label-short" aria-hidden="true">{view.remoteShortLabel}</span>
        </button>
      </div>
      {state?.transitioning && <span className="data-source-hint" role="status">{state.phase === 'checking' || state.phase === 'draining' ? '正在准备切换…' : '正在切换…'}</span>}
      {view.remoteDisabledReason && <span className="sr-only">{view.remoteDisabledReason}</span>}
      {error && (
        <div className="data-source-error-popover" role="alert">
          <p>{error}</p>
          <button type="button" className="link-button" onClick={() => setError(null)}>关闭</button>
        </div>
      )}
    </div>
  )
}
