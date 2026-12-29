import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { AuthState } from '@ims/contracts'
import { Icon } from './Icon'
import { LoginPage } from './LoginPage'
import { useAdapter } from '../context/adapter'

interface AuthGateProps {
  children: (onLogout: () => Promise<void>) => ReactNode
}

export interface AuthStateContextValue {
  auth: AuthState
  /** 设置写入后用响应里的结果立即同步认证态 */
  applyState(next: AuthState): void
}

const AuthStateContext = createContext<AuthStateContextValue | null>(null)

/** 工作区与设置区块读取认证态，不需要新增 props 透传 */
export function useAuthState(): AuthStateContextValue {
  const value = useContext(AuthStateContext)
  if (!value) throw new Error('useAuthState must be used inside AuthGate')
  return value
}

/** 认证门的两态决策：开启登录且未登录时显示登录页（导出以便渲染测试覆盖组合） */
export function shouldShowLogin(
  auth: AuthState
): auth is { loginEnabled: true; username: string; signedIn: false } {
  return auth.loginEnabled && !auth.signedIn
}

export function AuthGate({ children }: AuthGateProps) {
  const adapter = useAdapter()
  const [auth, setAuth] = useState<AuthState | null>(null)
  const [startupError, setStartupError] = useState(false)
  const [retryRevision, setRetryRevision] = useState(0)
  const [loginNotice, setLoginNotice] = useState<string | null>(null)
  const authRef = useRef<AuthState | null>(null)
  const queryRevision = useRef(0)
  const logoutPending = useRef(false)

  const applyState = useCallback((next: AuthState) => {
    const previous = authRef.current
    authRef.current = next
    setAuth(next)
    setStartupError(false)
    const signedOut = next.loginEnabled && !next.signedIn
    const wasSignedIn = previous?.loginEnabled === true && previous.signedIn
    if (signedOut) {
      if (wasSignedIn && !logoutPending.current) setLoginNotice('登录状态已失效，请重新登录')
    } else {
      setLoginNotice(null)
    }
  }, [])

  useEffect(() => {
    let active = true
    const revision = ++queryRevision.current
    const unsubscribe = adapter.platform.auth.onStateChanged((next) => {
      if (!active) return
      // 推送可能早于 getState 返回，旧查询不能覆盖新状态
      queryRevision.current += 1
      applyState(next)
    })
    void adapter.platform.auth.getState().then((next) => {
      if (active && queryRevision.current === revision) applyState(next)
    }).catch(() => {
      if (!active || queryRevision.current !== revision) return
      authRef.current = null
      setAuth(null)
      setStartupError(true)
    })
    return () => {
      active = false
      queryRevision.current += 1
      unsubscribe()
    }
  }, [applyState, retryRevision])

  const logout = useCallback(async () => {
    logoutPending.current = true
    try {
      const next = await adapter.platform.auth.logout()
      applyState(next)
      setLoginNotice(null)
    } finally {
      logoutPending.current = false
    }
  }, [applyState])

  // 认证态确定后才有意义，这里固定住引用避免下游 useEffect 反复触发
  const contextValue = useMemo<AuthStateContextValue>(
    () => ({ auth: auth as AuthState, applyState }),
    [auth, applyState]
  )

  if (auth === null) {
    if (startupError) {
      return (
        <main className="auth-page">
          <section className="auth-card auth-status-card" aria-labelledby="session-error-title">
            <span className="empty-icon"><Icon name="alert" /></span>
            <h1 id="session-error-title">无法确认登录状态</h1>
            <p role="alert">请检查应用状态后重试。货品工作区将保持锁定。</p>
            <button type="button" className="button primary" onClick={() => { setStartupError(false); setRetryRevision((value) => value + 1) }}>
              重新检查
            </button>
          </section>
        </main>
      )
    }
    return (
      <main className="auth-page">
        <section className="auth-card auth-status-card">
          <div className="auth-loading" role="status">
            <span className="loading-spinner" aria-hidden="true" />
            <p>正在确认登录状态…</p>
          </div>
        </section>
      </main>
    )
  }

  if (shouldShowLogin(auth)) {
    const recoveryNotice = 'recoveryNotice' in auth && typeof auth.recoveryNotice === 'string' ? auth.recoveryNotice : null
    return <LoginPage username={auth.username} onState={applyState} notice={recoveryNotice ?? loginNotice} />
  }

  return (
    <AuthStateContext.Provider value={contextValue}>
      {children(logout)}
    </AuthStateContext.Provider>
  )
}
