import { useRef, useState, type FormEvent } from 'react'
import type { AuthSession, ChangePasswordRequest } from '../../../shared/auth'
import { APP_DISPLAY_NAME } from '../../../shared/app-info'
import { Icon } from './Icon'

type PasswordField = keyof ChangePasswordRequest
type PasswordErrors = Partial<Record<PasswordField, string>>

interface ChangePasswordPageProps {
  onSession: (session: AuthSession) => void
  onLogout: () => Promise<void>
}

export function validateChangePassword(input: ChangePasswordRequest): PasswordErrors {
  const errors: PasswordErrors = {}
  if (!input.currentPassword) errors.currentPassword = '请输入当前密码'
  if (!input.newPassword) errors.newPassword = '请输入新密码'
  else if (input.newPassword.length < 8 || input.newPassword.length > 128) errors.newPassword = '新密码需为 8–128 个字符'
  if (!input.confirmPassword) errors.confirmPassword = '请再次输入新密码'
  else if (input.newPassword !== input.confirmPassword) errors.confirmPassword = '两次输入的新密码不一致'
  if (input.newPassword && input.newPassword === input.currentPassword) errors.newPassword = '新密码不能与当前密码相同'
  return errors
}

export function ChangePasswordPage({ onSession, onLogout }: ChangePasswordPageProps) {
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [pending, setPending] = useState<'change' | 'logout' | null>(null)
  const [errors, setErrors] = useState<PasswordErrors>({})
  const [error, setError] = useState<string | null>(null)
  const currentPasswordRef = useRef<HTMLInputElement>(null)
  const newPasswordRef = useRef<HTMLInputElement>(null)
  const confirmPasswordRef = useRef<HTMLInputElement>(null)

  function focusField(field?: PasswordField) {
    if (field === 'currentPassword') currentPasswordRef.current?.focus()
    else if (field === 'newPassword') newPasswordRef.current?.focus()
    else if (field === 'confirmPassword') confirmPasswordRef.current?.focus()
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    setError(null)
    const input = { currentPassword, newPassword, confirmPassword }
    const validationErrors = validateChangePassword(input)
    setErrors(validationErrors)
    const firstInvalidField = (['currentPassword', 'newPassword', 'confirmPassword'] as const).find((field) => validationErrors[field])
    if (firstInvalidField) {
      focusField(firstInvalidField)
      return
    }
    setPending('change')
    try {
      const result = await window.authApi.changePassword(input)
      if (result.ok) {
        setCurrentPassword('')
        setNewPassword('')
        setConfirmPassword('')
        onSession(result.value)
        return
      }
      if (result.error.code === 'UNAUTHENTICATED') {
        onSession({ status: 'unauthenticated' })
        return
      }
      const field = result.error.field
      if (field === 'currentPassword' || field === 'newPassword' || field === 'confirmPassword') {
        setErrors({ [field]: result.error.message })
        if (field === 'currentPassword') setCurrentPassword('')
        focusField(field)
      } else {
        setError(result.error.message)
      }
    } catch {
      setError('修改密码失败，请重试')
    } finally {
      setPending(null)
    }
  }

  async function handleLogout() {
    if (pending) return
    setPending('logout')
    setError(null)
    try {
      await onLogout()
    } catch {
      setError('退出登录失败，请重试')
    } finally {
      setPending(null)
    }
  }

  const disabled = pending !== null
  return (
    <main className="auth-page">
      <section className="auth-card" aria-labelledby="change-password-title">
        <div className="auth-brand">
          <span className="auth-brand-icon"><Icon name="box" /></span>
          <span>{APP_DISPLAY_NAME}</span>
        </div>
        <div className="auth-heading">
          <div className="eyebrow">SECURITY CHECK</div>
          <h1 id="change-password-title">更新密码</h1>
          <p>首次登录需要更新密码，完成后才能进入货品管理。</p>
        </div>
        {error && <p className="banner-error auth-error" role="alert"><Icon name="alert" />{error}</p>}
        <form className="auth-form" onSubmit={(event) => void handleSubmit(event)} noValidate>
          <label className="field">
            <span>当前密码</span>
            <input
              ref={currentPasswordRef}
              name="currentPassword"
              type="password"
              autoComplete="current-password"
              required
              maxLength={128}
              disabled={disabled}
              value={currentPassword}
              onChange={(event) => { setCurrentPassword(event.target.value); setErrors((current) => ({ ...current, currentPassword: undefined })) }}
              aria-invalid={!!errors.currentPassword}
              aria-describedby={errors.currentPassword ? 'current-password-error' : undefined}
              autoFocus
            />
            {errors.currentPassword && <small className="field-error" id="current-password-error" role="alert">{errors.currentPassword}</small>}
          </label>
          <label className="field">
            <span>新密码</span>
            <input
              ref={newPasswordRef}
              name="newPassword"
              type="password"
              autoComplete="new-password"
              required
              minLength={8}
              maxLength={128}
              disabled={disabled}
              value={newPassword}
              onChange={(event) => { setNewPassword(event.target.value); setErrors((current) => ({ ...current, newPassword: undefined })) }}
              aria-invalid={!!errors.newPassword}
              aria-describedby={errors.newPassword ? 'new-password-error' : 'new-password-hint'}
            />
            {errors.newPassword
              ? <small className="field-error" id="new-password-error" role="alert">{errors.newPassword}</small>
              : <small className="form-help" id="new-password-hint">8–128 个字符，可使用空格与 Unicode 字符</small>}
          </label>
          <label className="field">
            <span>确认新密码</span>
            <input
              ref={confirmPasswordRef}
              name="confirmPassword"
              type="password"
              autoComplete="new-password"
              required
              minLength={8}
              maxLength={128}
              disabled={disabled}
              value={confirmPassword}
              onChange={(event) => { setConfirmPassword(event.target.value); setErrors((current) => ({ ...current, confirmPassword: undefined })) }}
              aria-invalid={!!errors.confirmPassword}
              aria-describedby={errors.confirmPassword ? 'confirm-password-error' : undefined}
            />
            {errors.confirmPassword && <small className="field-error" id="confirm-password-error" role="alert">{errors.confirmPassword}</small>}
          </label>
          <button type="submit" className="button primary auth-submit" disabled={disabled} aria-busy={pending === 'change'}>
            {pending === 'change' && <span className="loading-spinner" aria-hidden="true" />}
            <span role="status">{pending === 'change' ? '正在更新…' : '确认更新'}</span>
          </button>
        </form>
        <button type="button" className="link-button auth-logout" disabled={disabled} onClick={() => void handleLogout()}>
          {pending === 'logout' ? '正在退出…' : '退出登录'}
        </button>
      </section>
    </main>
  )
}
