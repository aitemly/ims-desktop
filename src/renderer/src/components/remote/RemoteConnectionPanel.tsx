import { useEffect, useState, type FormEvent } from 'react'
import type { RemoteConnectionState, RemoteResult } from '../../../../shared/remote'
import { Icon } from '../Icon'
import { useUnsavedChangesGuard } from '../settings/unsaved-changes'
import { useRemote } from './RemoteProvider'

interface RemoteConnectionPanelProps {
  variant: 'settings' | 'page'
}

interface CredentialDraft {
  username: string
  currentPassword: string
  password: string
  confirmPassword: string
}

const EMPTY_CREDENTIALS: CredentialDraft = {
  username: '',
  currentPassword: '',
  password: '',
  confirmPassword: ''
}

const STATUS_LABELS: Record<RemoteConnectionState['status'], string> = {
  unconfigured: '未配置',
  checking: '正在检查',
  authenticated: '已登录',
  unauthenticated: '需要登录',
  unavailable: '服务不可用'
}

function formatExpiry(value: string | null): string | null {
  if (value === null) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toLocaleString('zh-CN')
}

function messageFrom(result: RemoteResult<RemoteConnectionState>): string {
  return result.ok ? '' : result.error.message
}

export function RemoteConnectionPanel({ variant }: RemoteConnectionPanelProps) {
  const { state, loading, loadError, configure, check, login, logout, updateCredentials } = useRemote()
  const [serviceUrl, setServiceUrl] = useState('')
  const [loginUsername, setLoginUsername] = useState('')
  const [loginPassword, setLoginPassword] = useState('')
  const [credentialsOpen, setCredentialsOpen] = useState(false)
  const [credentials, setCredentials] = useState<CredentialDraft>(EMPTY_CREDENTIALS)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => {
    if (state === null) return
    setServiceUrl(state.serviceUrl)
    setLoginUsername(state.username)
  }, [state?.serviceUrl, state?.username])

  useEffect(() => {
    if (state?.status === 'unauthenticated' || state?.status === 'unconfigured') setLoginPassword('')
    if (state?.status !== 'authenticated') setCredentialsOpen(false)
  }, [state?.status])

  const credentialsDirty = credentialsOpen && (
    credentials.username !== (state?.username ?? '') ||
    credentials.currentPassword.length > 0 ||
    credentials.password.length > 0 ||
    credentials.confirmPassword.length > 0
  )
  const dirty = serviceUrl !== (state?.serviceUrl ?? '') ||
    loginUsername !== (state?.username ?? '') ||
    loginPassword.length > 0 ||
    credentialsDirty
  useUnsavedChangesGuard(dirty)

  async function run(action: () => Promise<RemoteResult<RemoteConnectionState>>, success: string): Promise<RemoteResult<RemoteConnectionState>> {
    if (busy !== null) return { ok: false, error: { code: 'BUSY', message: '正在处理远端请求' } }
    setBusy(success)
    setError(null)
    setNotice(null)
    try {
      const result = await action()
      if (result.ok) setNotice(success)
      else setError(messageFrom(result))
      return result
    } finally {
      setBusy(null)
    }
  }

  async function saveConfiguration(event: FormEvent) {
    event.preventDefault()
    if (!serviceUrl.trim()) {
      setError('请输入远端服务地址')
      return
    }
    await run(() => configure({ serviceUrl, username: state?.username ?? loginUsername }), '远端服务地址已保存')
  }

  async function submitLogin(event: FormEvent) {
    event.preventDefault()
    if (!loginUsername.trim() || !loginPassword) {
      setError('请输入远端用户名和密码')
      return
    }
    const result = await run(() => login({ username: loginUsername, password: loginPassword }), '远端登录成功')
    setLoginPassword('')
    if (result.ok) setCredentials(EMPTY_CREDENTIALS)
  }

  async function submitCredentials(event: FormEvent) {
    event.preventDefault()
    const hasNewPassword = credentials.password.length > 0 || credentials.confirmPassword.length > 0
    const result = await run(() => updateCredentials({
      username: credentials.username,
      currentPassword: credentials.currentPassword,
      ...(hasNewPassword ? { password: credentials.password, confirmPassword: credentials.confirmPassword } : {})
    }), '远端账户已更新')
    setCredentials((current) => ({ ...current, currentPassword: '', password: '', confirmPassword: '' }))
    if (result.ok) {
      setCredentialsOpen(false)
      setCredentials(EMPTY_CREDENTIALS)
    }
  }

  function openCredentials() {
    setCredentials({ ...EMPTY_CREDENTIALS, username: state?.username ?? '' })
    setCredentialsOpen(true)
    setError(null)
    setNotice(null)
  }

  const status = state?.status ?? null
  const expiry = formatExpiry(state?.sessionExpiresAt ?? null)
  const configured = (state?.serviceUrl ?? '').length > 0

  return (
    <div className={`remote-connection remote-connection-${variant}`}>
      {loading && state === null && (
        <p className="settings-status" role="status"><span className="loading-spinner" aria-hidden="true" />正在读取远端连接…</p>
      )}
      {loadError && <p className="settings-form-error" role="alert">{loadError}</p>}

      <form className="remote-form remote-config-form" onSubmit={(event) => void saveConfiguration(event)} noValidate>
        <h4>服务连接</h4>
        <div className="settings-field">
          <label htmlFor={`remote-service-url-${variant}`}>服务地址</label>
          <input
            id={`remote-service-url-${variant}`}
            type="url"
            inputMode="url"
            autoComplete="url"
            placeholder="https://ims.example.com"
            value={serviceUrl}
            disabled={busy !== null}
            onChange={(event) => setServiceUrl(event.target.value)}
          />
          <span className="settings-field-hint">生产环境仅允许 HTTPS；HTTP 只接受本机 loopback 开发地址。</span>
        </div>
        <div className="settings-form-actions">
          <button type="button" className="button" disabled={busy !== null || !configured} onClick={() => void run(check, '远端服务连接正常')}>
            测试连接
          </button>
          <button type="submit" className="button primary" disabled={busy !== null} aria-busy={busy === '远端服务地址已保存'}>
            {busy === '远端服务地址已保存' && <span className="loading-spinner" aria-hidden="true" />}
            保存地址
          </button>
        </div>
      </form>

      {state !== null && (
        <div className="remote-status" role="status">
          <span className={`status-dot remote-status-${state.status}`} aria-hidden="true" />
          <strong>{STATUS_LABELS[state.status]}</strong>
          {state.username && <span>账户：{state.username}</span>}
          {expiry && <span>会话有效至：{expiry}</span>}
        </div>
      )}
      {state?.warning && <p className="remote-warning" role="status"><Icon name="alert" />{state.warning}</p>}
      {state?.error && <p className="settings-form-error" role="alert">{state.error.message}</p>}
      {error && <p className="settings-form-error" role="alert">{error}</p>}
      {notice && <p className="settings-success" role="status">{notice}</p>}

      {configured && status !== 'authenticated' && (
        <form className="remote-form remote-login-form" onSubmit={(event) => void submitLogin(event)} noValidate>
          <h4>登录远端</h4>
          <div className="settings-field">
            <label htmlFor={`remote-login-username-${variant}`}>用户名</label>
            <input
              id={`remote-login-username-${variant}`}
              name="username"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              value={loginUsername}
              disabled={busy !== null}
              onChange={(event) => setLoginUsername(event.target.value)}
            />
          </div>
          <div className="settings-field">
            <label htmlFor={`remote-login-password-${variant}`}>密码</label>
            <input
              id={`remote-login-password-${variant}`}
              name="password"
              type="password"
              autoComplete="current-password"
              value={loginPassword}
              disabled={busy !== null}
              onChange={(event) => setLoginPassword(event.target.value)}
            />
          </div>
          <div className="settings-form-actions">
            <button type="submit" className="button primary" disabled={busy !== null} aria-busy={busy === '远端登录成功'}>
              {busy === '远端登录成功' && <span className="loading-spinner" aria-hidden="true" />}
              登录
            </button>
          </div>
        </form>
      )}

      {status === 'authenticated' && (
        <div className="remote-account-actions">
          <button type="button" className="button" disabled={busy !== null} onClick={openCredentials}>修改远端账户</button>
          <button type="button" className="button danger" disabled={busy !== null} onClick={() => void run(logout, '已退出远端登录')}>
            退出远端登录
          </button>
        </div>
      )}

      {credentialsOpen && status === 'authenticated' && (
        <form className="remote-form remote-credentials-form" onSubmit={(event) => void submitCredentials(event)} noValidate>
          <h4>修改远端账户</h4>
          <div className="settings-field">
            <label htmlFor={`remote-current-password-${variant}`}>当前密码</label>
            <input
              id={`remote-current-password-${variant}`}
              name="currentPassword"
              type="password"
              autoComplete="current-password"
              value={credentials.currentPassword}
              disabled={busy !== null}
              onChange={(event) => setCredentials((current) => ({ ...current, currentPassword: event.target.value }))}
            />
          </div>
          <div className="settings-field">
            <label htmlFor={`remote-credentials-username-${variant}`}>用户名</label>
            <input
              id={`remote-credentials-username-${variant}`}
              name="username"
              autoComplete="username"
              value={credentials.username}
              disabled={busy !== null}
              onChange={(event) => setCredentials((current) => ({ ...current, username: event.target.value }))}
            />
          </div>
          <div className="settings-field">
            <label htmlFor={`remote-new-password-${variant}`}>新密码</label>
            <input
              id={`remote-new-password-${variant}`}
              name="password"
              type="password"
              autoComplete="new-password"
              value={credentials.password}
              disabled={busy !== null}
              onChange={(event) => setCredentials((current) => ({ ...current, password: event.target.value }))}
            />
            <span className="settings-field-hint">8–72 字节；留空则只修改用户名。</span>
          </div>
          <div className="settings-field">
            <label htmlFor={`remote-confirm-password-${variant}`}>确认新密码</label>
            <input
              id={`remote-confirm-password-${variant}`}
              name="confirmPassword"
              type="password"
              autoComplete="new-password"
              value={credentials.confirmPassword}
              disabled={busy !== null}
              onChange={(event) => setCredentials((current) => ({ ...current, confirmPassword: event.target.value }))}
            />
          </div>
          <div className="settings-form-actions">
            <button type="button" className="button" disabled={busy !== null} onClick={() => { setCredentialsOpen(false); setCredentials(EMPTY_CREDENTIALS) }}>取消</button>
            <button type="submit" className="button primary" disabled={busy !== null} aria-busy={busy === '远端账户已更新'}>
              {busy === '远端账户已更新' && <span className="loading-spinner" aria-hidden="true" />}
              保存修改
            </button>
          </div>
        </form>
      )}
    </div>
  )
}
