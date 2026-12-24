/** 远端连接、协议与请求生命周期错误；预期业务失败由 RemoteApiResult 返回。 */
export type RemoteHttpErrorCode =
  | 'REMOTE_NOT_CONFIGURED'
  | 'CONNECTION_FAILED'
  | 'TIMEOUT'
  | 'TLS_ERROR'
  | 'OUTCOME_UNKNOWN'
  | 'CONFLICT'
  | 'UNAUTHENTICATED'
  | 'API_VERSION_UNSUPPORTED'
  | 'INVALID_SERVER_RESPONSE'
  | 'REQUEST_ABORTED'

export class RemoteHttpError extends Error {
  readonly code: RemoteHttpErrorCode
  readonly status?: number
  readonly requestId?: string

  constructor(
    code: RemoteHttpErrorCode,
    message: string,
    options: { cause?: unknown; status?: number; requestId?: string } = {}
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'RemoteHttpError'
    this.code = code
    this.status = options.status
    this.requestId = options.requestId
  }
}

export type RemoteConfigurationErrorCode = 'INVALID_REMOTE_URL' | 'INVALID_REMOTE_USERNAME' | 'INVALID_REMOTE_SESSION'

export class RemoteConfigurationError extends Error {
  readonly code: RemoteConfigurationErrorCode

  constructor(code: RemoteConfigurationErrorCode, message: string) {
    super(message)
    this.name = 'RemoteConfigurationError'
    this.code = code
  }
}

export interface RemoteApiError {
  readonly code: string
  readonly message: string
  readonly path?: string
  readonly requestId?: string
}

export type RemoteApiResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: RemoteApiError }
