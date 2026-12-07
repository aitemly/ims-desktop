export type CredentialField = 'currentPassword' | 'username' | 'password' | 'confirmPassword'
export type CredentialErrors = Partial<Record<CredentialField, string>>

/** 字段顺序即校验报错与错误聚焦的优先级顺序 */
export const CREDENTIAL_FIELDS = ['currentPassword', 'username', 'password', 'confirmPassword'] as const

export function isCredentialField(value: unknown): value is CredentialField {
  return typeof value === 'string' && (CREDENTIAL_FIELDS as readonly string[]).includes(value)
}

export interface CredentialValidationInput {
  username: string
  currentPassword?: string
  password?: string
  confirmPassword?: string
  requireCurrentPassword: boolean
  requirePassword: boolean
}

/** 与主进程凭据规则保持一致；编辑时留空密码表示保留现有密码，开启登录时必须重设。 */
export function validateCredentials(input: CredentialValidationInput): CredentialErrors {
  const username = input.username.trim()
  const usernameLength = Array.from(username).length
  if (usernameLength < 1 || usernameLength > 64) return { username: '用户名应为 1–64 个字符' }
  if (/[\u0000-\u001f\u007f]/.test(username)) return { username: '用户名不能包含控制字符' }

  const currentPassword = input.currentPassword ?? ''
  if (input.requireCurrentPassword && currentPassword.length === 0) {
    return { currentPassword: '请输入当前密码' }
  }
  if (currentPassword.length > 128) {
    return { currentPassword: '当前密码过长' }
  }

  const password = input.password ?? ''
  const confirmPassword = input.confirmPassword ?? ''
  if (input.requirePassword && password.length === 0) return { password: '请设置登录密码' }
  if (password.length > 0 && (password.length < 8 || password.length > 128)) {
    return { password: '密码长度应为 8–128 位' }
  }
  if (password.length > 0 && confirmPassword !== password) {
    return { confirmPassword: '两次输入的密码不一致' }
  }
  if (password.length === 0 && confirmPassword.length > 0) {
    return { password: '请先设置新密码' }
  }
  return {}
}
