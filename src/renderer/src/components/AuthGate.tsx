import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { AuthSession } from '../../../shared/auth'
import { Icon } from './Icon'
import { LoginPage } from './LoginPage'
import { ChangePasswordPage } from './ChangePasswordPage'

interface AuthGateProps {
  children: (onLogout: () => Promise<void>) => ReactNode
}

export function AuthGate({ children }: AuthGateProps) {
  const [session, setSession] = useState<AuthSession | null>(null)
  const [startupError, setStartupError] = useState(false)
  const [retryRevision, setRetryRevision] = useState(0)
  const [loginNotice, setLoginNotice] = useState<string | null>(null)
  const sessionRef = useRef<AuthSession | null>(null)
  const queryRevision = useRef(0)
  const logoutPending = useRef(false)

  const applySession = useCallback((next: AuthSession) => {
    const previous = sessionRef.current
    sessionRef.current = next
    setSession(next)
    setStartupError(false)
    if (next.status === 'unauthenticated') {
      if (previous && previous.status !== 'unauthenticated' && !logoutPending.current) {
        setLoginNotice('登录状态已失效，请重新登录')
      }
    } else {
      setLoginNotice(null)
    }
  }, [])

  useEffect(() => {
    let active = true
    const revision = ++queryRevision.current
    const unsubscribe = window.authApi.onSessionChanged((next) => {
      if (!active) return
      // A push can arrive while getSession is in flight; the older query must not overwrite it.
      queryRevision.current += 1
      applySession(next)
    })
    void window.authApi.getSession().then((next) => {
      if (active && queryRevision.current === revision) applySession(next)
    }).catch(() => {
      if (!active || queryRevision.current !== revision) return
      sessionRef.current = null
      setSession(null)
      setStartupError(true)
    })
    return () => {
      active = false
      queryRevision.current += 1
      unsubscribe()
    }
  }, [applySession, retryRevision])

  const logout = useCallback(async () => {
    logoutPending.current = true
    try {
      const next = await window.authApi.logout()
      applySession(next)
      setLoginNotice(null)
    } finally {
      logoutPending.current = false
    }
  }, [applySession])

  if (session === null) {
    if (startupError) {
      return (
        <main className="auth-page">
          <section className="auth-card auth-status-card" aria-labelledby="session-error-title" role="alert">
            <span className="empty-icon"><Icon name="alert" /></span>
            <h1 id="session-error-title">无法确认登录状态</h1>
            <p>请检查应用状态后重试。货品工作区将保持锁定。</p>
            <button type="button" className="button primary" onClick={() => { setStartupError(false); setRetryRevision((value) => value + 1) }}>
              重新检查
            </button>
          </section>
        </main>
      )
    }
    return (
      <main className="auth-page">
        <div className="auth-loading" role="status">
          <span className="loading-spinner" aria-hidden="true" />
          <p>正在确认登录状态…</p>
        </div>
      </main>
    )
  }
  if (session.status === 'unauthenticated') return <LoginPage onSession={applySession} notice={loginNotice} />
  if (session.status === 'password-change-required') return <ChangePasswordPage onSession={applySession} onLogout={logout} />
  return children(logout)
}
