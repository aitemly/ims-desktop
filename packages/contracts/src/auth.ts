/** 不变量：loginEnabled === true 时 username 必为已配置的用户名 */
export type AuthState =
  | { loginEnabled: false }
  | { loginEnabled: true; username: string; signedIn: boolean; recoveryNotice?: string }

export interface LoginRequest {
  username: string
  password: string
}

export interface SetCredentialsRequest {
  username: string
  /** 省略表示保留现有密码；首次设置或重新开启登录时必须提供 */
  password?: string
  confirmPassword?: string
  /** loginEnabled === true 时必填，用于校验身份 */
  currentPassword?: string
  /** true = 同一次操作内重设密码并开启登录 */
  enableLogin?: boolean
}

export interface DisableLoginRequest {
  currentPassword: string
}
