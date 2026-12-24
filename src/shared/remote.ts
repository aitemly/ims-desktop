export const REMOTE_CHANNELS = {
  getState: 'remote:get-state',
  configure: 'remote:configure',
  check: 'remote:check',
  login: 'remote:login',
  logout: 'remote:logout',
  updateCredentials: 'remote:update-credentials',
  stateChanged: 'remote:state-changed'
} as const

/**
 * 远端连接状态只描述连接与会话，不代表远端业务数据已经可用。
 * 数据源是否可切换仍由 DataSourceState.availableSources 决定。
 */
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

export interface RemoteConnectionState {
  readonly status: RemoteConnectionStatus
  /** 规范化服务地址；空字符串表示未配置 */
  readonly serviceUrl: string
  /** 已登录时为远端账户名，否则为登录名提示 */
  readonly username: string
  readonly sessionExpiresAt: string | null
  readonly sessionPersistence: 'none' | 'persistent' | 'memory-only'
  /** 不阻止当前操作的提示，例如本机已退出但服务端撤销未确认 */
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
  /** 省略表示只修改用户名 */
  readonly password?: string
  readonly confirmPassword?: string
}

export interface RemoteBridge {
  getState(): Promise<RemoteResult<RemoteConnectionState>>
  configure(input: ConfigureRemoteRequest): Promise<RemoteResult<RemoteConnectionState>>
  check(): Promise<RemoteResult<RemoteConnectionState>>
  login(input: RemoteLoginRequest): Promise<RemoteResult<RemoteConnectionState>>
  logout(): Promise<RemoteResult<RemoteConnectionState>>
  updateCredentials(input: RemoteCredentialsRequest): Promise<RemoteResult<RemoteConnectionState>>
  onChanged(listener: (state: RemoteConnectionState) => void): () => void
}
