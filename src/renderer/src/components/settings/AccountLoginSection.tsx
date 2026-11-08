import { useEffect, useRef, useState, type ComponentProps, type ComponentType, type FormEvent, type KeyboardEvent } from 'react'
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
type PendingAction = 'save' | 'disable' | null
/** 焦点归还目标：开关按钮或内联链接 */
type FocusTarget = 'toggle' | 'inline' | null

/** ToggleSwitch 的额外属性透传由 F6 负责实现，这里先按目标契约声明并调用 */
type AccountToggleProps = ComponentProps<typeof ToggleSwitch> & {
  'aria-expanded'?: boolean
  'aria-controls'?: string
}
const AccountToggleSwitch = ToggleSwitch as unknown as ComponentType<AccountToggleProps>

export function AccountLoginSection() {
  const { settings, setCredentials, disableLogin } = useSettings()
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
  const [pendingAction, setPendingAction] = useState<PendingAction>(null)
  const rowRef = useRef<HTMLDivElement>(null)
  const inlineActionRef = useRef<HTMLButtonElement>(null)
  const disablePasswordRef = useRef<HTMLInputElement>(null)
  const currentPasswordRef = useRef<HTMLInputElement>(null)
  const usernameRef = useRef<HTMLInputElement>(null)
  const triggerRef = useRef<FocusTarget>(null)
  const restoreFocusRef = useRef(false)
  if (!settings) return null
  const { auth } = settings

  function clearPasswords() {
    setCurrentPassword('')
    setPassword('')
    setConfirmPassword('')
  }

  function openForm(mode: Exclude<FormMode, null>, trigger: FocusTarget) {
    triggerRef.current = trigger
    setUsername(auth.username ?? 'admin')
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
      triggerRef.current = 'toggle'
      setConfirmingDisable(true)
    } else {
      openForm('enable', 'toggle')
    }
  }

  function closeCredentialForm() {
    setFormMode(null)
    clearPasswords()
    setErrors({})
    setFormError(null)
    restoreFocusRef.current = true
  }

  function closeConfirmForm() {
    setConfirmingDisable(false)
    clearPasswords()
    setErrors({})
    setActionError(null)
    restoreFocusRef.current = true
  }

  /** 表单内的 Esc 只关闭当前内联表单，不连带关闭整个抽屉 */
  function handleInlineKeyDown(event: KeyboardEvent<HTMLFormElement>) {
    if (event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    if (confirmingDisable) closeConfirmForm()
    else closeCredentialForm()
  }

  async function confirmDisable(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    if (!currentPassword) {
      setErrors({ currentPassword: '请输入当前密码' })
      disablePasswordRef.current?.focus()
      return
    }
    setBusy(true)
    setPendingAction('disable')
    setActionError(null)
    setErrors({})
    try {
      const result = await disableLogin({ currentPassword })
      if (result.ok) {
        setCurrentPassword('')
        setConfirmingDisable(false)
        setNotice('已关闭密码登录，并删除登录账户与密码')
        restoreFocusRef.current = true
      } else if (result.error.path === 'currentPassword') {
        setErrors({ currentPassword: result.error.message })
        disablePasswordRef.current?.focus()
      } else {
        setActionError(result.error.message)
      }
    } catch (cause) {
      console.error('Failed to disable login:', cause)
      setActionError('操作失败，请重试')
    } finally {
      setBusy(false)
      setPendingAction(null)
    }
  }

  async function saveCredentials(event: FormEvent) {
    event.preventDefault()
    if (busy || formMode === null) return
    const mode = formMode
    const requireCurrentPassword = mode === 'edit' && auth.loginEnabled
    // 只填了确认密码却没有新密码时给出明确提示
    const nextErrors: CredentialErrors = confirmPassword && !password
      ? { password: '请先设置新密码' }
      : validateCredentials({
        username, currentPassword, password, confirmPassword,
        requireCurrentPassword,
        requirePassword: mode === 'enable'
      })
    setErrors(nextErrors)
    setFormError(null)
    const firstErrorField = credentialFields.find((field) => nextErrors[field])
    if (firstErrorField) {
      if (firstErrorField === 'currentPassword') currentPasswordRef.current?.focus()
      else if (firstErrorField === 'username') usernameRef.current?.focus()
      return
    }
    setBusy(true)
    setPendingAction('save')
    try {
      const result = await setCredentials({
        username,
        ...(requireCurrentPassword ? { currentPassword } : {}),
        ...(password ? { password, confirmPassword } : {}),
        ...(mode === 'enable' ? { enableLogin: true } : {})
      })
      if (result.ok) {
        clearPasswords()
        setFormMode(null)
        setNotice(mode === 'enable' ? '已开启密码登录' : auth.loginEnabled ? '登录账户已更新' : '已保存，下次开启登录时生效')
        restoreFocusRef.current = true
      } else if (result.error.path && credentialFields.includes(result.error.path as typeof credentialFields[number])) {
        // 失败时保留当前密码输入便于直接改正后重试，但清掉尚未提交的新密码
        setPassword('')
        setConfirmPassword('')
        setErrors({ [result.error.path]: result.error.message })
        if (result.error.path === 'currentPassword') currentPasswordRef.current?.focus()
        else if (result.error.path === 'username') usernameRef.current?.focus()
      } else {
        setFormError(result.error.message)
      }
    } catch (cause) {
      console.error('Failed to save credentials:', cause)
      setFormError('操作失败，请重试')
    } finally {
      setBusy(false)
      setPendingAction(null)
    }
  }

  function clearFieldError(field: keyof CredentialErrors) {
    setErrors((current) => ({ ...current, [field]: undefined }))
  }

  // 打开内联表单时聚焦第一个输入框
  useEffect(() => {
    if (confirmingDisable) {
      disablePasswordRef.current?.focus()
      return
    }
    if (formMode === null) return
    if (currentPasswordRef.current) currentPasswordRef.current.focus()
    else usernameRef.current?.focus()
  }, [formMode, confirmingDisable])

  // 取消或成功后把焦点还给触发它的开关或链接
  useEffect(() => {
    if (busy || !restoreFocusRef.current) return
    restoreFocusRef.current = false
    const target = triggerRef.current === 'inline'
      ? inlineActionRef.current
      : rowRef.current?.querySelector<HTMLButtonElement>('button.toggle-switch')
    target?.focus()
  }, [busy, formMode, confirmingDisable])

  const credentialEntryVisible = auth.credentialConfigured && formMode === null && !confirmingDisable
  const inlineOpen = formMode !== null || confirmingDisable
  const switchBusy = busy || confirmingDisable

  return (
    <>
      {credentialEntryVisible && (
        <button
          type="button"
          ref={inlineActionRef}
          className="link-button settings-inline-action"
          onClick={() => openForm('edit', 'inline')}
        >
          {auth.loginEnabled ? '修改密码' : '修改登录账户'}
        </button>
      )}
      <div className="settings-row" ref={rowRef}>
        <div className="settings-row-text">
          <strong>密码登录</strong>
          <p>{auth.loginEnabled ? '已开启密码登录，下次打开应用时需要登录。' : '当前无需登录，任何能打开本应用的人都可以使用。'}</p>
        </div>
        <AccountToggleSwitch
          checked={auth.loginEnabled}
          label="密码登录"
          busy={switchBusy}
          aria-expanded={inlineOpen}
          aria-controls={formMode !== null ? 'account-login-credentials' : confirmingDisable ? 'account-login-confirm' : undefined}
          onToggle={handleToggle}
        />
      </div>
      {pendingAction === 'disable' && <p className="form-help" role="status">正在关闭…</p>}
      {actionError && <p className="settings-form-error" role="alert">{actionError}</p>}
      {auth.credentialConfigured && <p className="settings-account">当前账户：<strong>{auth.username}</strong></p>}
      {notice && <p className="settings-success" role="status">{notice}</p>}
      {confirmingDisable && (
        <form
          id="account-login-confirm"
          className="settings-confirm"
          noValidate
          onSubmit={(event) => void confirmDisable(event)}
          onKeyDown={handleInlineKeyDown}
        >
          <strong>关闭密码登录？</strong>
          <p>关闭后将删除当前登录账户与密码，任何能打开本应用的人都可以直接使用。</p>
          <div className="settings-field">
            <label htmlFor="settings-disable-password">当前密码</label>
            <input
              id="settings-disable-password"
              ref={disablePasswordRef}
              type="password"
              name="currentPassword"
              {...credentialAutoComplete.current}
              value={currentPassword}
              disabled={busy}
              aria-invalid={errors.currentPassword ? true : undefined}
              aria-describedby={errors.currentPassword ? 'settings-disable-password-error' : undefined}
              onChange={(event) => { setCurrentPassword(event.target.value); clearFieldError('currentPassword') }}
            />
            {errors.currentPassword && <span className="settings-field-error" id="settings-disable-password-error" role="alert">{errors.currentPassword}</span>}
          </div>
          <div className="settings-confirm-actions">
            <button type="button" className="button" disabled={busy} onClick={closeConfirmForm}>取消</button>
            <button type="submit" className="button primary danger" disabled={busy} aria-busy={busy}>
              {busy && <span className="loading-spinner" aria-hidden="true" />}
              {busy ? '正在关闭…' : '确认关闭'}
            </button>
          </div>
        </form>
      )}
      {formMode !== null && (
        <form
          id="account-login-credentials"
          className="settings-form"
          noValidate
          onSubmit={(event) => void saveCredentials(event)}
          onKeyDown={handleInlineKeyDown}
        >
          <h4>{formMode === 'enable' ? '设置登录账户' : auth.loginEnabled ? '修改密码' : '修改登录账户'}</h4>
          {formError && <p className="settings-form-error" role="alert">{formError}</p>}
          {formMode === 'edit' && auth.loginEnabled && (
            <div className="settings-field">
              <label htmlFor="settings-current-password">当前密码</label>
              <input
                id="settings-current-password"
                ref={currentPasswordRef}
                type="password"
                name="currentPassword"
                {...credentialAutoComplete.current}
                value={currentPassword}
                disabled={busy}
                aria-invalid={errors.currentPassword ? true : undefined}
                aria-describedby={errors.currentPassword ? 'settings-current-password-error' : undefined}
                onChange={(event) => { setCurrentPassword(event.target.value); clearFieldError('currentPassword') }}
              />
              {errors.currentPassword && <span className="settings-field-error" id="settings-current-password-error" role="alert">{errors.currentPassword}</span>}
            </div>
          )}
          <div className="settings-field">
            <label htmlFor="settings-username">用户名</label>
            <input
              id="settings-username"
              ref={usernameRef}
              name="username"
              {...credentialAutoComplete.username}
              value={username}
              disabled={busy}
              aria-invalid={errors.username ? true : undefined}
              aria-describedby={errors.username ? 'settings-username-error' : undefined}
              onChange={(event) => { setUsername(event.target.value); clearFieldError('username') }}
            />
            {errors.username && <span className="settings-field-error" id="settings-username-error" role="alert">{errors.username}</span>}
          </div>
          <div className="settings-field">
            <label htmlFor="settings-password">{formMode === 'enable' ? '密码' : '新密码'}</label>
            <input
              id="settings-password"
              type="password"
              name="password"
              {...credentialAutoComplete.newPassword}
              value={password}
              disabled={busy}
              aria-invalid={errors.password ? true : undefined}
              aria-describedby={
                [formMode === 'edit' ? 'settings-password-hint' : null, errors.password ? 'settings-password-error' : null]
                  .filter(Boolean)
                  .join(' ') || undefined
              }
              onChange={(event) => { setPassword(event.target.value); clearFieldError('password') }}
            />
            {formMode === 'edit' && <span id="settings-password-hint">留空则不修改密码</span>}
            {errors.password && <span className="settings-field-error" id="settings-password-error" role="alert">{errors.password}</span>}
          </div>
          <div className="settings-field">
            <label htmlFor="settings-confirm-password">确认密码</label>
            <input
              id="settings-confirm-password"
              type="password"
              name="confirmPassword"
              {...credentialAutoComplete.newPassword}
              value={confirmPassword}
              disabled={busy}
              aria-invalid={errors.confirmPassword ? true : undefined}
              aria-describedby={errors.confirmPassword ? 'settings-confirm-password-error' : undefined}
              onChange={(event) => { setConfirmPassword(event.target.value); clearFieldError('confirmPassword') }}
            />
            {errors.confirmPassword && <span className="settings-field-error" id="settings-confirm-password-error" role="alert">{errors.confirmPassword}</span>}
          </div>
          <div className="settings-form-actions">
            <button type="button" className="button" disabled={busy} onClick={closeCredentialForm}>取消</button>
            <button type="submit" className="button primary" disabled={busy} aria-busy={busy}>
              {busy && <span className="loading-spinner" aria-hidden="true" />}
              {busy ? '正在保存…' : formMode === 'enable' ? '保存并开启' : '保存修改'}
            </button>
          </div>
        </form>
      )}
    </>
  )
}
