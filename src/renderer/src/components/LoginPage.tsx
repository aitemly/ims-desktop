import { useRef, useState, type FormEvent } from 'react'
import type { AuthState } from '../../../shared/auth'
import { APP_DISPLAY_NAME } from '../../../shared/app-info'
import { Icon } from './Icon'

interface LoginPageProps {
  /** 已配置的用户名，来自 AuthState.username，用于预填 */
  username: string
  onState: (state: AuthState) => void
  notice?: string | null
}

export function LoginPage({ username: initialUsername, onState, notice = null }: LoginPageProps) {
  const [username, setUsername] = useState(initialUsername)
  const [password, setPassword] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const passwordRef = useRef<HTMLInputElement>(null)

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    setError(null)
    if (!username.trim() || !password) {
      setError('请输入用户名和密码')
      return
    }
    setPending(true)
    try {
      const result = await window.authApi.login({ username, password })
      if (result.ok) {
        setPassword('')
        onState(result.value)
        return
      }
      setPassword('')
      setError(result.error.message)
      passwordRef.current?.focus()
    } catch {
      setPassword('')
      setError('登录失败，请检查应用状态后重试')
      passwordRef.current?.focus()
    } finally {
      setPending(false)
    }
  }

  return (
    <main className="auth-page">
      <section className="auth-card" aria-labelledby="login-title">
        <div className="auth-brand">
          <span className="auth-brand-icon"><Icon name="box" /></span>
          <span>{APP_DISPLAY_NAME}</span>
        </div>
        <div className="auth-heading">
          <div className="eyebrow">LOCAL WORKSPACE</div>
          <h1 id="login-title">欢迎回来</h1>
          <p>登录后管理你的货品、颜色与库存。</p>
        </div>
        {(notice || error) && <p className="banner-error auth-error" role="alert"><Icon name="alert" />{error ?? notice}</p>}
        <form className="auth-form" onSubmit={(event) => void handleSubmit(event)} noValidate>
          <label className="field">
            <span>用户名</span>
            <input
              name="username"
              type="text"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              required
              maxLength={128}
              disabled={pending}
              value={username}
              onChange={(event) => setUsername(event.target.value)}
            />
          </label>
          <label className="field">
            <span>密码</span>
            <input
              ref={passwordRef}
              name="password"
              type="password"
              autoComplete="current-password"
              required
              minLength={1}
              maxLength={128}
              disabled={pending}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoFocus
            />
          </label>
          <button type="submit" className="button primary auth-submit" disabled={pending} aria-busy={pending}>
            {pending && <span className="loading-spinner" aria-hidden="true" />}
            <span role="status">{pending ? '正在登录…' : '登录'}</span>
          </button>
        </form>
        <p className="auth-footnote"><span className="status-dot" /> 数据仅保存在本机</p>
      </section>
    </main>
  )
}
