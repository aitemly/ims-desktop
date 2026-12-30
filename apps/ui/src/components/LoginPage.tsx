import { useRef, useState, type FormEvent } from 'react'
import type { AuthState } from '@ims/contracts'
import { APP_DISPLAY_NAME } from '@ims/contracts'
import { Icon } from './Icon'
import { useAdapter } from '../context/adapter'

interface LoginPageProps {
  /** 已配置的用户名，来自 AuthState.username，用于预填 */
  username: string
  onState: (state: AuthState) => void
  notice?: string | null
}

interface LoginFieldErrors {
  username?: string
  password?: string
}

export function LoginPage({ username: initialUsername, onState, notice = null }: LoginPageProps) {
  const adapter = useAdapter()
  const [username, setUsername] = useState(initialUsername)
  const [password, setPassword] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = useState<LoginFieldErrors>({})
  const usernameRef = useRef<HTMLInputElement>(null)
  const passwordRef = useRef<HTMLInputElement>(null)

  function clearFieldError(field: keyof LoginFieldErrors) {
    setFieldErrors((current) => ({ ...current, [field]: undefined }))
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    setError(null)
    const nextErrors: LoginFieldErrors = {}
    if (!username.trim()) nextErrors.username = '请输入用户名'
    if (!password) nextErrors.password = '请输入密码'
    setFieldErrors(nextErrors)
    if (nextErrors.username) {
      usernameRef.current?.focus()
      return
    }
    if (nextErrors.password) {
      passwordRef.current?.focus()
      return
    }
    setPending(true)
    try {
      const result = await adapter.platform.auth.login({ username, password })
      if (result.ok) {
        setPassword('')
        onState(result.value)
        return
      }
      setPassword('')
      setError(result.error.message)
    } catch {
      setPassword('')
      setError('登录失败，请检查应用状态后重试')
    } finally {
      setPending(false)
    }
    // 输入框在提交期间保持可用，失败后的聚焦才生效
    passwordRef.current?.focus()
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
        {error && <p className="banner-error auth-error" role="alert"><Icon name="alert" />{error}</p>}
        {notice && <p className="form-help auth-error" role="alert">{notice}</p>}
        <form className="auth-form" onSubmit={(event) => void handleSubmit(event)} noValidate>
          <div>
            <label className="field" htmlFor="login-username">
              <span>用户名</span>
              <input
                id="login-username"
                ref={usernameRef}
                name="username"
                type="text"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                required
                maxLength={64}
                value={username}
                aria-invalid={fieldErrors.username ? true : undefined}
                aria-describedby={fieldErrors.username ? 'login-username-error' : undefined}
                onChange={(event) => { setUsername(event.target.value); clearFieldError('username') }}
              />
            </label>
            {fieldErrors.username && <span className="field-error" id="login-username-error">{fieldErrors.username}</span>}
          </div>
          <div>
            <label className="field" htmlFor="login-password">
              <span>密码</span>
              <input
                id="login-password"
                ref={passwordRef}
                name="password"
                type="password"
                autoComplete="current-password"
                required
                minLength={1}
                maxLength={128}
                value={password}
                aria-invalid={fieldErrors.password ? true : undefined}
                aria-describedby={fieldErrors.password ? 'login-password-error' : undefined}
                onChange={(event) => { setPassword(event.target.value); clearFieldError('password') }}
                autoFocus
              />
            </label>
            {fieldErrors.password && <span className="field-error" id="login-password-error">{fieldErrors.password}</span>}
          </div>
          <button type="submit" className="button primary auth-submit" disabled={pending} aria-busy={pending}>
            {pending && <span className="loading-spinner" aria-hidden="true" />}
            登录
          </button>
        </form>
        {/* 状态文本移出按钮，读屏才能稳定播报 */}
        <p className="form-help" role="status">{pending ? '正在登录…' : ''}</p>
        <p className="auth-footnote"><span className="status-dot" /> 数据仅保存在本机</p>
      </section>
    </main>
  )
}
