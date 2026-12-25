import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent } from 'react'
import { ConfirmDialog } from '../ConfirmDialog'
import { Icon } from '../Icon'
import { createCredentialDraft, EMPTY_CREDENTIAL_DRAFT, isCredentialDraftDirty, type CredentialDraft } from './credential-form'
import type { CredentialErrors, CredentialField } from './validate-credentials'
import { CREDENTIAL_FIELDS, isCredentialField, validateCredentials } from './validate-credentials'
import { useSettings } from './SettingsProvider'
import { ToggleSwitch } from './ToggleSwitch'
import { useUnsavedChangesGuard } from './unsaved-changes'

const credentialAutoComplete = {
  current: { autoComplete: 'current-password' },
  username: { autoComplete: 'username' },
  newPassword: { autoComplete: 'new-password' }
}
type FormMode = 'enable' | 'edit' | null
/** 焦点归还目标：开关按钮或内联链接 */
type FocusTarget = 'toggle' | 'inline' | null

export function AccountLoginSection() {
  const { settings, setCredentials, disableLogin } = useSettings()
  const [formMode, setFormMode] = useState<FormMode>(null)
  const [confirmingDisable, setConfirmingDisable] = useState(false)
  const [draft, setDraft] = useState<CredentialDraft>(EMPTY_CREDENTIAL_DRAFT)
  const [initialDraft, setInitialDraft] = useState<CredentialDraft>(EMPTY_CREDENTIAL_DRAFT)
  const [showPassword, setShowPassword] = useState(false)
  const [errors, setErrors] = useState<CredentialErrors>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [pendingDiscard, setPendingDiscard] = useState<(() => void) | null>(null)
  const rowRef = useRef<HTMLDivElement>(null)
  const inlineActionRef = useRef<HTMLButtonElement>(null)
  const disablePasswordRef = useRef<HTMLInputElement>(null)
  const currentPasswordRef = useRef<HTMLInputElement>(null)
  const usernameRef = useRef<HTMLInputElement>(null)
  const passwordRef = useRef<HTMLInputElement>(null)
  const confirmPasswordRef = useRef<HTMLInputElement>(null)
  const triggerRef = useRef<FocusTarget>(null)
  const restoreFocusRef = useRef(false)
  const pendingServerFocusRef = useRef<CredentialField | null>(null)
  /** 凭据表单的字段 → ref 映射，校验失败时按字段聚焦 */
  const credentialFieldRefs: Record<CredentialField, React.RefObject<HTMLInputElement | null>> = {
    currentPassword: currentPasswordRef,
    username: usernameRef,
    password: passwordRef,
    confirmPassword: confirmPasswordRef
  }

  const inlineOpen = formMode !== null || confirmingDisable
  // 仅凭据表单的输入是需要保存的内容；关闭登录确认里的当前密码只是校验，取消即丢弃
  const formDirty = formMode !== null && isCredentialDraftDirty(draft, initialDraft)
  useUnsavedChangesGuard(formDirty)

  function resetDraft(next: CredentialDraft) {
    setDraft(next)
    setInitialDraft(next)
    setShowPassword(false)
  }

  function clearFieldError(field: CredentialField) {
    setErrors((current) => ({ ...current, [field]: undefined }))
  }

  function updateDraft(patch: Partial<CredentialDraft>) {
    setDraft((current) => ({ ...current, ...patch }))
  }

  /** 表单存在未提交输入时先确认，确认后才丢弃 */
  function requestDiscard(next: () => void) {
    if (pendingDiscard) return
    if (!formDirty) {
      next()
      return
    }
    setPendingDiscard(() => next)
  }

  function openForm(mode: Exclude<FormMode, null>, trigger: FocusTarget) {
    triggerRef.current = trigger
    resetDraft(createCredentialDraft(auth))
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
    requestDiscard(() => {
      if (auth.loginEnabled) {
        setFormMode(null)
        resetDraft(EMPTY_CREDENTIAL_DRAFT)
        setErrors({})
        setFormError(null)
        triggerRef.current = 'toggle'
        setConfirmingDisable(true)
      } else {
        openForm('enable', 'toggle')
      }
    })
  }

  function closeCredentialForm() {
    setFormMode(null)
    resetDraft(EMPTY_CREDENTIAL_DRAFT)
    setErrors({})
    setFormError(null)
    restoreFocusRef.current = true
  }

  function closeConfirmForm() {
    setConfirmingDisable(false)
    resetDraft(EMPTY_CREDENTIAL_DRAFT)
    setErrors({})
    setActionError(null)
    restoreFocusRef.current = true
  }

  function requestCloseCredentialForm() {
    requestDiscard(closeCredentialForm)
  }

  function requestCloseConfirmForm() {
    closeConfirmForm()
  }

  /** 表单内的 Esc 只关闭当前内联表单，不连带关闭整个设置页 */
  function handleInlineKeyDown(event: KeyboardEvent<HTMLFormElement>) {
    if (event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    if (confirmingDisable) requestCloseConfirmForm()
    else requestCloseCredentialForm()
  }

  /** 整行可点：点击行内文字与点击开关等价；开关自身的事件不重复触发 */
  function handleRowClick(event: MouseEvent<HTMLDivElement>) {
    if (switchBusy) return
    if ((event.target as HTMLElement).closest('.toggle-switch')) return
    handleToggle()
  }

  async function confirmDisable(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    if (!draft.currentPassword) {
      setErrors({ currentPassword: '请输入当前密码' })
      disablePasswordRef.current?.focus()
      return
    }
    setBusy(true)
    setActionError(null)
    setErrors({})
    try {
      const result = await disableLogin({ currentPassword: draft.currentPassword })
      if (result.ok) {
        resetDraft(EMPTY_CREDENTIAL_DRAFT)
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
    }
  }

  async function saveCredentials(event: FormEvent) {
    event.preventDefault()
    if (busy || formMode === null) return
    const mode = formMode
    const requireCurrentPassword = mode === 'edit' && auth.loginEnabled
    const { username, currentPassword, password, confirmPassword } = draft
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
    const firstErrorField = CREDENTIAL_FIELDS.find((field) => nextErrors[field])
    if (firstErrorField) {
      credentialFieldRefs[firstErrorField].current?.focus()
      return
    }
    setBusy(true)
    try {
      const result = await setCredentials({
        username,
        ...(requireCurrentPassword ? { currentPassword } : {}),
        ...(password ? { password, confirmPassword } : {}),
        ...(mode === 'enable' ? { enableLogin: true } : {})
      })
      if (result.ok) {
        resetDraft(EMPTY_CREDENTIAL_DRAFT)
        setFormMode(null)
        setNotice(mode === 'enable' ? '已开启密码登录' : auth.loginEnabled ? '登录账户已更新' : '已保存，下次开启登录时生效')
        restoreFocusRef.current = true
      } else if (isCredentialField(result.error.path)) {
        // 失败时保留当前密码输入便于直接改正后重试，但清掉尚未提交的新密码
        updateDraft({ password: '', confirmPassword: '' })
        setErrors({ [result.error.path]: result.error.message })
        pendingServerFocusRef.current = result.error.path
      } else {
        setFormError(result.error.message)
      }
    } catch (cause) {
      console.error('Failed to save credentials:', cause)
      setFormError('操作失败，请重试')
    } finally {
      setBusy(false)
    }
  }

  /** 确认密码失焦时即时校验两端是否一致（两端都非空才有意义） */
  function handleConfirmPasswordBlur() {
    if (!draft.password || !draft.confirmPassword) return
    if (draft.password === draft.confirmPassword) clearFieldError('confirmPassword')
    else setErrors((current) => ({ ...current, confirmPassword: '两次输入的密码不一致' }))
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

  // 服务端错误返回时输入仍因 busy 而 disabled；解除忙碌并提交 DOM 后再聚焦。
  useEffect(() => {
    if (busy) return
    const field = pendingServerFocusRef.current
    if (!field) return
    pendingServerFocusRef.current = null
    credentialFieldRefs[field].current?.focus()
  }, [busy])

  // 取消或成功后把焦点还给触发它的开关或链接
  useEffect(() => {
    if (busy || !restoreFocusRef.current) return
    restoreFocusRef.current = false
    const target = triggerRef.current === 'inline'
      ? inlineActionRef.current
      : rowRef.current?.querySelector<HTMLButtonElement>('button.toggle-switch')
    target?.focus()
  }, [busy, formMode, confirmingDisable])

  if (!settings) return null
  const { auth } = settings

  const credentialEntryVisible = auth.credentialConfigured && formMode === null && !confirmingDisable
  const switchBusy = busy || confirmingDisable
  const passwordType = showPassword ? 'text' : 'password'
  const passwordToggleLabel = showPassword ? '隐藏密码' : '显示密码'

  function renderPasswordToggle() {
    return (
      <button
        type="button"
        className="icon-button settings-password-toggle"
        aria-label={passwordToggleLabel}
        aria-pressed={showPassword}
        disabled={busy}
        onClick={() => setShowPassword((current) => !current)}
      >
        <Icon name={showPassword ? 'eyeOff' : 'eye'} />
      </button>
    )
  }

  return (
    <>
      <div
        className={`settings-row${switchBusy ? '' : ' is-interactive'}`}
        ref={rowRef}
        onClick={handleRowClick}
      >
        <div className="settings-row-text">
          <strong id="settings-login-label">密码登录</strong>
          <p>{auth.loginEnabled ? '已开启密码登录，下次打开应用时需要登录。' : '当前无需登录，任何能打开本应用的人都可以使用。'}</p>
        </div>
        <ToggleSwitch
          id="settings-login-toggle"
          checked={auth.loginEnabled}
          labelledBy="settings-login-label"
          busy={switchBusy}
          onToggle={handleToggle}
        />
      </div>
      {actionError && <p className="settings-form-error" role="alert">{actionError}</p>}
      {auth.credentialConfigured && (
        <p className="settings-account">
          当前账户：<strong>{auth.username}</strong>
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
        </p>
      )}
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
              value={draft.currentPassword}
              disabled={busy}
              aria-invalid={errors.currentPassword ? true : undefined}
              aria-describedby={errors.currentPassword ? 'settings-disable-password-error' : undefined}
              onChange={(event) => { updateDraft({ currentPassword: event.target.value }); clearFieldError('currentPassword') }}
            />
            {errors.currentPassword && <span className="settings-field-error" id="settings-disable-password-error" role="alert">{errors.currentPassword}</span>}
          </div>
          <div className="settings-confirm-actions">
            <button type="button" className="button" disabled={busy} onClick={requestCloseConfirmForm}>取消</button>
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
                value={draft.currentPassword}
                disabled={busy}
                aria-invalid={errors.currentPassword ? true : undefined}
                aria-describedby={errors.currentPassword ? 'settings-current-password-error' : undefined}
                onChange={(event) => { updateDraft({ currentPassword: event.target.value }); clearFieldError('currentPassword') }}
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
              placeholder="admin"
              value={draft.username}
              disabled={busy}
              aria-invalid={errors.username ? true : undefined}
              aria-describedby={errors.username ? 'settings-username-error' : undefined}
              onChange={(event) => { updateDraft({ username: event.target.value }); clearFieldError('username') }}
            />
            {errors.username && <span className="settings-field-error" id="settings-username-error" role="alert">{errors.username}</span>}
          </div>
          <div className="settings-field">
            <label htmlFor="settings-password">{formMode === 'enable' ? '密码' : '新密码'}</label>
            <div className="settings-input-affix">
              <input
                id="settings-password"
                ref={passwordRef}
                type={passwordType}
                name="password"
                {...credentialAutoComplete.newPassword}
                value={draft.password}
                disabled={busy}
                aria-invalid={errors.password ? true : undefined}
                aria-describedby={
                  ['settings-password-rule', formMode === 'edit' ? 'settings-password-hint' : null, errors.password ? 'settings-password-error' : null]
                    .filter(Boolean)
                    .join(' ') || undefined
                }
                onChange={(event) => { updateDraft({ password: event.target.value }); clearFieldError('password') }}
              />
              {renderPasswordToggle()}
            </div>
            <span className="settings-field-hint" id="settings-password-rule">8–128 位字符</span>
            {formMode === 'edit' && <span className="settings-field-hint" id="settings-password-hint">留空则不修改密码</span>}
            {errors.password && <span className="settings-field-error" id="settings-password-error" role="alert">{errors.password}</span>}
          </div>
          <div className="settings-field">
            <label htmlFor="settings-confirm-password">确认密码</label>
            <div className="settings-input-affix">
              <input
                id="settings-confirm-password"
                ref={confirmPasswordRef}
                type={passwordType}
                name="confirmPassword"
                {...credentialAutoComplete.newPassword}
                value={draft.confirmPassword}
                disabled={busy}
                aria-invalid={errors.confirmPassword ? true : undefined}
                aria-describedby={errors.confirmPassword ? 'settings-confirm-password-error' : undefined}
                onChange={(event) => { updateDraft({ confirmPassword: event.target.value }); clearFieldError('confirmPassword') }}
                onBlur={handleConfirmPasswordBlur}
              />
              {renderPasswordToggle()}
            </div>
            {errors.confirmPassword && <span className="settings-field-error" id="settings-confirm-password-error" role="alert">{errors.confirmPassword}</span>}
          </div>
          <div className="settings-form-actions">
            <button type="button" className="button" disabled={busy} onClick={requestCloseCredentialForm}>取消</button>
            <button type="submit" className="button primary" disabled={busy} aria-busy={busy}>
              {busy && <span className="loading-spinner" aria-hidden="true" />}
              {busy ? '正在保存…' : formMode === 'enable' ? '保存并开启' : '保存修改'}
            </button>
          </div>
        </form>
      )}
      {pendingDiscard && (
        <ConfirmDialog
          title="放弃修改"
          message="已输入的登录账户信息尚未保存，确定放弃吗？"
          confirmLabel="放弃修改"
          danger
          onConfirm={() => {
            const discard = pendingDiscard
            setPendingDiscard(null)
            discard()
          }}
          onClose={() => setPendingDiscard(null)}
        />
      )}
    </>
  )
}
