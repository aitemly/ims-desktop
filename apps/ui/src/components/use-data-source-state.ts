import { useCallback, useEffect, useRef, useState } from 'react'
import type { DataSourceState } from '@ims/contracts'
import { useAdapter } from '../context/adapter'

/** 订阅当前窗口的数据源状态快照；推送优先于晚到的初始查询 */
export function useDataSourceState() {
  const adapter = useAdapter()
  const [state, setState] = useState<DataSourceState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [retryRevision, setRetryRevision] = useState(0)
  const revisionRef = useRef(0)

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
    }).catch(() => {
      if (active && revisionRef.current === revision) setError('无法确认当前数据源')
    })
    return () => {
      active = false
      revisionRef.current += 1
      unsubscribe()
    }
  }, [retryRevision])

  const retry = useCallback(() => setRetryRevision((value) => value + 1), [])
  return { state, error, retry }
}
