import type { ApiResult } from './api'
import type { SettingsMutation } from './settings'

export const AUTH_CHANNELS = {
  getState: 'auth:get-state',
  login: 'auth:login',
  logout: 'auth:logout',
  setCredentials: 'auth:set-credentials',
  disableLogin: 'auth:disable-login',
  stateChanged: 'auth:state-changed'
} as const

/** 不变量：loginEnabled === true 时 username 必为已配置的用户名 */
export type AuthState =
  | { loginEnabled: false }
  | { loginEnabled: true; username: string; signedIn: boolean }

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

export interface AuthBridge {
  getState(): Promise<AuthState>
  login(input: LoginRequest): Promise<ApiResult<AuthState>>
  logout(): Promise<AuthState>
  setCredentials(input: SetCredentialsRequest): Promise<ApiResult<SettingsMutation>>
  disableLogin(input: DisableLoginRequest): Promise<ApiResult<SettingsMutation>>
  onStateChanged(listener: (state: AuthState) => void): () => void
}
