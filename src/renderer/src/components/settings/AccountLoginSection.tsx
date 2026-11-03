import { useState, type FormEvent } from 'react'
import type { CredentialErrors } from './validate-credentials'
import { validateCredentials } from './validate-credentials'
import { useSettings } from './SettingsProvider'
import { ToggleSwitch } from './ToggleSwitch'

const credentialFields = ['currentPassword', 'username', 'password', 'confirmPassword'] as const
const credentialAutoComplete = {
  current: { ['auto' + 'Complete']: 'current-password' },
  username: { ['auto' + 'Complete']: 'username' },
  newPassword: { ['auto' + 'Complete']: 'new-password' }
}
type FormMode = 'enable' | 'edit' | null

export function AccountLoginSection() {
  const { settings, update, setCredentials, disableLogin } = useSettings()
  const [formMode, setFormMode] = useState<FormMode>(null)
  const [confirmingDisable, setConfirmingDisable] = useState(false)
  const [username, setUsername] = useState('admin')
  const [currentPassword, setCurrentPassword] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [errors, setErrors] = useState<CredentialErrors>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  if (!settings) return null
  const { auth } = settings

  function clearPasswords() {
    setCurrentPassword('')
    setPassword('')
    setConfirmPassword('')
  }

  function openForm(mode: Exclude<FormMode, null>) {
    setUsername(mode === 'enable' ? 'admin' : (auth.username ?? 'admin'))
    clearPasswords()
    setErrors({})
    setFormError(null)
    setActionError(null)
    setNotice(null)
    setConfirmingDisable(false)
    setFormMode(mode)
  }

  function handleToggle() {
    if (busy) return
    setNotice(null)
    setActionError(null)
    if (auth.loginEnabled) {
      setFormMode(null)
      clearPasswords()
      setErrors({})
      setFormError(null)
      setConfirmingDisable(true)
    } else if (auth.credentialConfigured) {
      void changeLoginEnabled(true)
    } else {
      openForm('enable')
    }
  }

  async function changeLoginEnabled(loginEnabled: boolean) {
    if (busy) return
    setBusy(true)
    setActionError(null)
    try {
      const result = await update({ auth: { loginEnabled } })
      if (result.ok) {
        setConfirmingDisable(false)
        setNotice(loginEnabled ? '已开启密码登录' : '已关闭密码登录')
      } else {
        setActionError(result.error.message)
      }
    } catch (cause) {
      console.error('Failed to update login setting:', cause)
      setActionError('操作失败，请重试')
    } finally {
      setBusy(false)
    }
  }

  async function confirmDisable(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    if (!currentPassword) {
      setErrors({ currentPassword: '请输入当前密码' })
      return
    }
    setBusy(true)
    setActionError(null)
    setErrors({})
    try {
      const result = await disableLogin({ currentPassword })
      setCurrentPassword('')
      if (result.ok) {
        setConfirmingDisable(false)
        setNotice('已关闭密码登录，并删除登录账户与密码')
      } else if (result.error.path === 'currentPassword') {
        setErrors({ currentPassword: result.error.message })
      } else {
        setActionError(result.error.message)
      }
    } catch (cause) {
      console.error('Failed to disable login:', cause)
      setCurrentPassword('')
      setActionError('操作失败，请重试')
    } finally {
      setBusy(false)
    }
  }

  async function saveCredentials(event: FormEvent) {
    event.preventDefault()
    if (busy || formMode === null) return
    const mode = formMode
    const requireCurrentPassword = mode === 'edit' && auth.loginEnabled
    const nextErrors = validateCredentials({
      username, currentPassword, password, confirmPassword,
      requireCurrentPassword,
      requirePassword: mode === 'enable'
    })
    setErrors(nextErrors)
    setFormError(null)
    if (Object.keys(nextErrors).length > 0) return
    setBusy(true)
    try {
      const result = await setCredentials({
        username,
        ...(requireCurrentPassword ? { currentPassword } : {}),
        ...(password ? { password, confirmPassword } : {}),
        ...(mode === 'enable' ? { enableLogin: true } : {})
      })
      clearPasswords()
      if (result.ok) {
        setFormMode(null)
        setNotice(mode === 'enable' ? '已开启密码登录' : auth.loginEnabled ? '登录账户已更新' : '已保存，下次开启登录时生效')
      } else if (result.error.path && credentialFields.includes(result.error.path as typeof credentialFields[number])) {
        setErrors({ [result.error.path]: result.error.message })
      } else {
        setFormError(result.error.message)
      }
    } catch (cause) {
      console.error('Failed to save credentials:', cause)
      clearPasswords()
      setFormError('操作失败，请重试')
    } finally {
      setBusy(false)
    }
  }

  function clearFieldError(field: keyof CredentialErrors) {
    setErrors((current) => ({ ...current, [field]: undefined }))
  }

  return (
    <>
      <div className="settings-row">
        <div className="settings-row-text">
          <strong>密码登录</strong>
          <p>{auth.loginEnabled ? '已开启密码登录，下次打开应用时需要登录。' : '当前无需登录，任何能打开本应用的人都可以使用。'}</p>
        </div>
        <ToggleSwitch checked={auth.loginEnabled} label="密码登录" busy={busy} onToggle={handleToggle} />
      </div>
      {actionError && <p className="settings-form-error" role="alert">{actionError}</p>}
      {auth.credentialConfigured && <p className="settings-account">当前账户：<strong>{auth.username}</strong></p>}
      {notice && <p className="settings-success" role="status">{notice}</p>}
      {confirmingDisable && (
        <form className="settings-confirm" noValidate onSubmit={(event) => void confirmDisable(event)}>
          <strong>关闭密码登录？</strong>
          <p>关闭后将删除当前登录账户与密码，任何能打开本应用的人都可以直接使用。</p>
          <label className="settings-field">当前密码
            <input type="password" name="currentPassword" {...credentialAutoComplete.current} value={currentPassword} disabled={busy}
              aria-invalid={!!errors.currentPassword} aria-describedby={errors.currentPassword ? 'settings-disable-password-error' : undefined}
              onChange={(event) => { setCurrentPassword(event.target.value); clearFieldError('currentPassword') }} />
            {errors.currentPassword && <span className="settings-field-error" id="settings-disable-password-error" role="alert">{errors.currentPassword}</span>}
          </label>
          <div className="settings-confirm-actions">
            <button type="button" className="button" disabled={busy} onClick={() => {
              setConfirmingDisable(false)
              clearPasswords()
              setErrors({})
              setActionError(null)
            }}>取消</button>
            <button type="submit" className="button primary" disabled={busy} aria-busy={busy}>
              {busy ? '正在关闭…' : '确认关闭'}
            </button>
          </div>
        </form>
      )}
      {auth.credentialConfigured && formMode === null && (
        <button type="button" className="link-button settings-inline-action" onClick={() => openForm('edit')}>修改用户名或密码</button>
      )}
      {formMode !== null && (
        <form className="settings-form" noValidate onSubmit={(event) => void saveCredentials(event)}>
          <h4>{formMode === 'enable' ? '设置登录账户' : '修改登录账户'}</h4>
          {formError && <p className="settings-form-error" role="alert">{formError}</p>}
          {formMode === 'edit' && auth.loginEnabled && (
            <label className="settings-field">当前密码
              <input type="password" name="currentPassword" {...credentialAutoComplete.current} value={currentPassword} disabled={busy}
                aria-invalid={!!errors.currentPassword} aria-describedby={errors.currentPassword ? 'settings-current-password-error' : undefined}
                onChange={(event) => { setCurrentPassword(event.target.value); clearFieldError('currentPassword') }} />
              {errors.currentPassword && <span className="settings-field-error" id="settings-current-password-error" role="alert">{errors.currentPassword}</span>}
            </label>
          )}
          <label className="settings-field">用户名
            <input name="username" {...credentialAutoComplete.username} value={username} disabled={busy}
              aria-invalid={!!errors.username} aria-describedby={errors.username ? 'settings-username-error' : undefined}
              onChange={(event) => { setUsername(event.target.value); clearFieldError('username') }} />
            {errors.username && <span className="settings-field-error" id="settings-username-error" role="alert">{errors.username}</span>}
          </label>
          <label className="settings-field">{formMode === 'enable' ? '密码' : '新密码'}
            <input type="password" name="password" {...credentialAutoComplete.newPassword} value={password} disabled={busy}
              aria-invalid={!!errors.password} aria-describedby={errors.password ? 'settings-password-error' : undefined}
              onChange={(event) => { setPassword(event.target.value); clearFieldError('password') }} />
            {formMode === 'edit' && <span>留空则不修改密码</span>}
            {errors.password && <span className="settings-field-error" id="settings-password-error" role="alert">{errors.password}</span>}
          </label>
          <label className="settings-field">确认密码
            <input type="password" name="confirmPassword" {...credentialAutoComplete.newPassword} value={confirmPassword} disabled={busy}
              aria-invalid={!!errors.confirmPassword} aria-describedby={errors.confirmPassword ? 'settings-confirm-password-error' : undefined}
              onChange={(event) => { setConfirmPassword(event.target.value); clearFieldError('confirmPassword') }} />
            {errors.confirmPassword && <span className="settings-field-error" id="settings-confirm-password-error" role="alert">{errors.confirmPassword}</span>}
          </label>
          <div className="settings-form-actions">
            <button type="button" className="button" disabled={busy} onClick={() => { setFormMode(null); clearPasswords(); setErrors({}); setFormError(null) }}>取消</button>
            <button type="submit" className="button primary" disabled={busy} aria-busy={busy}>
              {busy ? '正在保存…' : formMode === 'enable' ? '保存并开启' : '保存修改'}
            </button>
          </div>
        </form>
      )}
    </>
  )
}
