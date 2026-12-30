import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type {
  ConfigureRemoteRequest,
  RemoteConnectionState,
  RemoteCredentialsRequest,
  RemoteLoginRequest,
  RemoteResult
} from '@ims/contracts'
import { useAdapter } from '../../context/adapter'

interface RemoteContextValue {
  state: RemoteConnectionState | null
  loading: boolean
  loadError: string | null
  refresh(): Promise<void>
  configure(input: ConfigureRemoteRequest): Promise<RemoteResult<RemoteConnectionState>>
  check(): Promise<RemoteResult<RemoteConnectionState>>
  login(input: RemoteLoginRequest): Promise<RemoteResult<RemoteConnectionState>>
  logout(): Promise<RemoteResult<RemoteConnectionState>>
  updateCredentials(input: RemoteCredentialsRequest): Promise<RemoteResult<RemoteConnectionState>>
}

const RemoteContext = createContext<RemoteContextValue | null>(null)

export function useRemote(): RemoteContextValue {
  const value = useContext(RemoteContext)
  if (!value) throw new Error('useRemote must be used inside RemoteProvider')
  return value
}

export function RemoteProvider({ children }: { children: ReactNode }) {
  const adapter = useAdapter()
  const [state, setState] = useState<RemoteConnectionState | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const queryRevision = useRef(0)

  const refresh = useCallback(async () => {
    const revision = ++queryRevision.current
    setLoading(true)
    setLoadError(null)
    try {
      const result = await adapter.platform.remote.getState()
      if (queryRevision.current !== revision) return
      if (result.ok) setState(result.value)
      else setLoadError(result.error.message)
    } catch (cause) {
      if (queryRevision.current !== revision) return
      console.error('Failed to load the remote connection state:', cause)
      setLoadError('无法读取远端连接状态')
    } finally {
      if (queryRevision.current === revision) setLoading(false)
    }
  }, [])

  useEffect(() => {
    const unsubscribe = adapter.platform.remote.onChanged((next) => {
      // 推送可能早于查询返回，旧查询不能覆盖新状态。
      queryRevision.current += 1
      setState(next)
      setLoading(false)
      setLoadError(null)
    })
    void refresh()
    return () => {
      queryRevision.current += 1
      unsubscribe()
    }
  }, [refresh])

  const run = useCallback(async (
    action: () => Promise<RemoteResult<RemoteConnectionState>>
  ): Promise<RemoteResult<RemoteConnectionState>> => {
    try {
      const result = await action()
      if (result.ok) {
        queryRevision.current += 1
        setState(result.value)
        setLoadError(null)
      } else {
        // 服务会广播失败后的状态；查询一次保证事件丢失时界面仍能收敛。
        await refresh()
      }
      return result
    } catch (cause) {
      console.error('Remote connection action failed:', cause)
      await refresh()
      return { ok: false, error: { code: 'INTERNAL_ERROR', message: '远端操作失败，请重试' } }
    }
  }, [refresh])

  const value = useMemo<RemoteContextValue>(() => ({
    state,
    loading,
    loadError,
    refresh,
    configure: (input) => run(() => adapter.platform.remote.configure(input)),
    check: () => run(() => adapter.platform.remote.check()),
    login: (input) => run(() => adapter.platform.remote.login(input)),
    logout: () => run(() => adapter.platform.remote.logout()),
    updateCredentials: (input) => run(() => adapter.platform.remote.updateCredentials(input))
  }), [state, loading, loadError, refresh, run])

  return <RemoteContext.Provider value={value}>{children}</RemoteContext.Provider>
}
