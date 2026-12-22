import { useEffect, useRef, useState } from 'react'
import type { DataSource, DataSourceState } from '../../../shared/data-source'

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
 * 状态尚未加载时按本地显示：生产环境的默认活动源就是本地。
 */
export function describeDataSource(state: DataSourceState | null): DataSourceView {
  const remoteAvailable = state?.availableSources.remote === true
  return {
    currentLabel: DATA_SOURCE_LABELS[state?.active ?? 'local'],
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
export function DataSourceSwitcher() {
  const [state, setState] = useState<DataSourceState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const revisionRef = useRef(0)

  useEffect(() => {
    if (!window.dataSourceApi) {
      setError('无法读取数据源状态')
      return
    }
    let active = true
    const revision = ++revisionRef.current
    const unsubscribe = window.dataSourceApi.onChanged((next) => {
      if (!active) return
      // 推送可能早于 getState 返回，旧查询不能覆盖新状态
      revisionRef.current += 1
      setState(next)
    })
    void window.dataSourceApi.getState().then((next) => {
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
      const next = await window.dataSourceApi.switch({ target })
      if (revisionRef.current === revision) setState(next)
    } catch (cause) {
      console.error('Failed to switch the data source:', cause)
      setError('切换数据源失败，请重试')
    }
  }

  const view = describeDataSource(state)
  const active = state?.active ?? 'local'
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
          disabled={busy || active === 'local'}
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
      {state?.transitioning && <span className="data-source-hint" role="status">正在切换…</span>}
      {view.remoteDisabledReason && <span className="sr-only">{view.remoteDisabledReason}</span>}
      {error && <span className="data-source-error" role="alert" title={error}>{error}</span>}
    </div>
  )
}
