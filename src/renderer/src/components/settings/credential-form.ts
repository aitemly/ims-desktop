import type { AuthSettings } from '../../../../shared/settings'

export interface CredentialDraft {
  username: string
  currentPassword: string
  password: string
  confirmPassword: string
}

export const EMPTY_CREDENTIAL_DRAFT: CredentialDraft = {
  username: '',
  currentPassword: '',
  password: '',
  confirmPassword: ''
}

/**
 * 打开内联表单时的初始值：已有账户回填当前用户名；
 * 免登录首次开启时保持为空，只用 placeholder 提示格式，避免默认账户名被直接保存。
 */
export function createCredentialDraft(auth: Pick<AuthSettings, 'username' | 'credentialConfigured'>): CredentialDraft {
  return {
    ...EMPTY_CREDENTIAL_DRAFT,
    username: auth.credentialConfigured ? auth.username ?? '' : ''
  }
}

/** 相对初始值是否有未提交的输入；密码类字段只要非空即视为未提交 */
export function isCredentialDraftDirty(draft: CredentialDraft, initial: CredentialDraft): boolean {
  return draft.username !== initial.username
    || draft.currentPassword !== ''
    || draft.password !== ''
    || draft.confirmPassword !== ''
}
