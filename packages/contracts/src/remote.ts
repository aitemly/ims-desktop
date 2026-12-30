export type RemoteConnectionStatus =
  | 'unconfigured'
  | 'checking'
  | 'authenticated'
  | 'unauthenticated'
  | 'unavailable'

export interface RemoteConnectionError {
  readonly code: string
  readonly message: string
  readonly path?: string
  readonly requestId?: string
}

/** 远端连接状态只描述连接与会话，不代表远端业务数据已经可用 */
export interface RemoteConnectionState {
  readonly status: RemoteConnectionStatus
  /** 规范化服务地址；空字符串表示未配置 */
  readonly serviceUrl: string
  /** 已登录时为远端账户名，否则为登录名提示 */
  readonly username: string
  readonly sessionExpiresAt: string | null
  readonly sessionPersistence: 'none' | 'persistent' | 'memory-only'
  readonly warning: string | null
  readonly error: RemoteConnectionError | null
}

export type RemoteResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: RemoteConnectionError }

export interface ConfigureRemoteRequest {
  readonly serviceUrl: string
  /** 可选的登录名提示，不是凭据 */
  readonly username?: string
}

export interface RemoteLoginRequest {
  readonly username: string
  readonly password: string
}

export interface RemoteCredentialsRequest {
  readonly username: string
  readonly currentPassword: string
  readonly password?: string
  readonly confirmPassword?: string
}
