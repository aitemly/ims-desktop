import { randomUUID } from 'node:crypto'
import { net } from 'electron'
import { RemoteHttpError, type RemoteApiError, type RemoteApiResult } from './errors'
import { normalizeRemoteServiceUrl } from './url'

export const REMOTE_CLIENT_CONTRACT_VERSION = 1
export const DEFAULT_READ_TIMEOUT_MS = 15_000
export const DEFAULT_WRITE_TIMEOUT_MS = 30_000
export const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const DEFINITELY_NOT_SENT_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ERR_CONNECTION_REFUSED',
  'ERR_NAME_NOT_RESOLVED',
  'ERR_INTERNET_DISCONNECTED'
])

export type RemoteHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export interface RemoteClientSession {
  getAccessToken(): string | null
  clear(): Promise<void> | void
}

export interface RemoteRequestOptions {
  /** 客户端内部端点路径；不接受完整 URL、query 或 fragment */
  readonly path: string
  readonly method?: RemoteHttpMethod
  readonly query?: Readonly<Record<string, string | number | boolean | null | undefined>>
  readonly body?: unknown
  /** multipart 请求体；不能与 JSON body 同时提供，Content-Type 由 fetch 自动生成边界 */
  readonly form?: FormData
  /** 原始二进制/NDJSON 请求体（迁移端点专用）；不能与 body 或 form 同时提供 */
  readonly rawBody?: Uint8Array
  /** rawBody 的 Content-Type；与 rawBody 一起提供 */
  readonly contentType?: string
  /** 默认 true；登录和 meta 等公开端点显式传 false */
  readonly authenticated?: boolean
  readonly ifMatch?: string
  readonly undoContext?: string
  /** 迁移分片/图片完整性头 X-Content-SHA256（小写 64 hex） */
  readonly contentSha256?: string
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

export interface RemoteResponseMetadata {
  readonly status: number
  readonly requestId: string | null
  readonly etag: string | null
}

export type RemoteResponse<T> = RemoteApiResult<T> & RemoteResponseMetadata

export interface RemoteHttpClientOptions {
  readonly serviceUrl: string
  readonly session?: RemoteClientSession
  readonly fetch?: typeof fetch
  readonly requestId?: () => string
  readonly maxResponseBytes?: number
  /** 已认证请求确认会话失效并完成清理后调用 */
  readonly onUnauthenticated?: () => void | Promise<void>
}

class ResponseBodyTooLargeError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function errorCodes(error: unknown): string[] {
  const codes: string[] = []
  let current: unknown = error
  for (let depth = 0; depth < 8 && current !== null && typeof current === 'object'; depth += 1) {
    const code = (current as { code?: unknown }).code
    if (typeof code === 'string') codes.push(code.toUpperCase())
    current = (current as { cause?: unknown }).cause
  }
  return codes
}

function isTlsError(error: unknown): boolean {
  return errorCodes(error).some((code) => code.includes('CERT') || code.includes('TLS') || code.includes('SSL'))
}

function wasDefinitelyNotSent(error: unknown): boolean {
  return errorCodes(error).some((code) => DEFINITELY_NOT_SENT_CODES.has(code))
}

function invalidResponse(requestId: string, status: number, cause?: unknown): RemoteHttpError {
  return new RemoteHttpError('INVALID_SERVER_RESPONSE', '远端服务返回了无法识别的响应', {
    cause,
    status,
    requestId
  })
}

async function readLimitedText(response: Response, maxBytes: number): Promise<string> {
  const contentLength = response.headers.get('content-length')
  if (contentLength !== null && /^\d+$/.test(contentLength) && Number(contentLength) > maxBytes) {
    throw new ResponseBodyTooLargeError()
  }
  if (response.body === null) return response.text()

  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) throw new ResponseBodyTooLargeError()
      chunks.push(Buffer.from(value))
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    throw error
  }
  return Buffer.concat(chunks, total).toString('utf8')
}

/**
 * 面向单一远端服务的 HTTP 客户端。
 *
 * 只负责请求、响应与错误映射，不持有数据源状态，也绝不在失败时访问本地数据。
 * 业务请求不自动重试；已发出的写请求若结果不明，统一报告 `OUTCOME_UNKNOWN`。
 */
export class RemoteHttpClient {
  readonly serviceUrl: string
  private readonly session?: RemoteClientSession
  private readonly fetchImpl: typeof fetch
  private readonly createRequestId: () => string
  private readonly maxResponseBytes: number
  private readonly onUnauthenticated?: () => void | Promise<void>

  constructor(options: RemoteHttpClientOptions) {
    this.serviceUrl = normalizeRemoteServiceUrl(options.serviceUrl)
    this.session = options.session
    this.fetchImpl = options.fetch ?? ((input, init) => net.fetch(input instanceof URL ? input.toString() : input, init))
    this.createRequestId = options.requestId ?? randomUUID
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES
    this.onUnauthenticated = options.onUnauthenticated
    if (!Number.isInteger(this.maxResponseBytes) || this.maxResponseBytes <= 0) {
      throw new TypeError('maxResponseBytes must be a positive integer')
    }
  }

  async request<T>(options: RemoteRequestOptions): Promise<RemoteResponse<T>> {
    const method = options.method ?? 'GET'
    const authenticated = options.authenticated ?? true
    const requestId = this.createRequestId()
    const url = this.resolveUrl(options.path, options.query)
    const timeoutMs = options.timeoutMs ?? (MUTATING_METHODS.has(method) ? DEFAULT_WRITE_TIMEOUT_MS : DEFAULT_READ_TIMEOUT_MS)
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('timeoutMs must be positive')

    if (options.signal?.aborted) {
      throw new RemoteHttpError('REQUEST_ABORTED', '远端请求已取消', { requestId })
    }

    const headers = new Headers({
      Accept: 'application/json',
      'X-Client-Contract-Version': String(REMOTE_CLIENT_CONTRACT_VERSION),
      'X-Request-ID': requestId
    })
    let body: BodyInit | undefined
    const bodyKinds = [options.form !== undefined, options.body !== undefined, options.rawBody !== undefined]
      .filter(Boolean).length
    if (bodyKinds > 1) {
      throw new TypeError('only one of form, JSON body or rawBody can be provided')
    }
    if (options.contentType !== undefined && options.rawBody === undefined) {
      throw new TypeError('contentType is only valid with rawBody')
    }
    if (options.rawBody !== undefined) {
      if (method === 'GET') throw new TypeError('GET requests cannot have a body')
      if (options.rawBody.byteLength === 0) throw new TypeError('rawBody must not be empty')
      body = new Blob([options.rawBody as Uint8Array<ArrayBuffer>])
      headers.set('Content-Type', options.contentType ?? 'application/octet-stream')
    } else if (options.form !== undefined) {
      if (method === 'GET') throw new TypeError('GET requests cannot have a body')
      body = options.form
    } else if (options.body !== undefined) {
      if (method === 'GET') throw new TypeError('GET requests cannot have a body')
      const serialized = JSON.stringify(options.body)
      if (serialized === undefined) throw new TypeError('request body must be JSON serializable')
      body = serialized
      headers.set('Content-Type', 'application/json')
    }
    if (options.ifMatch !== undefined) headers.set('If-Match', options.ifMatch)
    if (options.undoContext !== undefined) headers.set('X-Undo-Context', options.undoContext)
    if (options.contentSha256 !== undefined) {
      if (!/^[0-9a-f]{64}$/.test(options.contentSha256)) throw new TypeError('contentSha256 must be 64 lowercase hex characters')
      headers.set('X-Content-SHA256', options.contentSha256)
    }
    let requestToken: string | null = null
    if (authenticated) {
      requestToken = this.session?.getAccessToken() ?? null
      if (requestToken === null) {
        throw new RemoteHttpError('UNAUTHENTICATED', '远端会话未登录', { requestId })
      }
      headers.set('Authorization', `Bearer ${requestToken}`)
    }

    const controller = new AbortController()
    let timedOut = false
    let externallyAborted = false
    const abortFromCaller = (): void => {
      externallyAborted = true
      controller.abort(options.signal?.reason)
    }
    options.signal?.addEventListener('abort', abortFromCaller, { once: true })
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)

    let response: Response
    try {
      response = await this.fetchImpl(url.toString(), {
        method,
        headers,
        body,
        signal: controller.signal,
        redirect: 'error',
        cache: 'no-store',
        credentials: 'omit'
      })
    } catch (error) {
      this.cleanup(timer, options.signal, abortFromCaller)
      throw this.transportError(error, method, 'request', timedOut, externallyAborted, requestId)
    }

    let sessionInvalidated = false
    const invalidateSession = async (): Promise<void> => {
      if (sessionInvalidated) return
      sessionInvalidated = true
      await this.invalidateSession(requestToken)
    }

    try {
      const result = await this.readResponse<T>(response, requestId)
      if (!result.ok && authenticated && response.status === 401 && result.error.code === 'UNAUTHENTICATED') {
        await invalidateSession()
        throw new RemoteHttpError('UNAUTHENTICATED', result.error.message, {
          status: response.status,
          requestId: result.requestId ?? requestId
        })
      }
      return result
    } catch (error) {
      // 无法解析的 401 无法确认错误码；按会话失效处理，要求用户重新登录。
      if (authenticated && response.status === 401) await invalidateSession()
      if (error instanceof RemoteHttpError || error instanceof ResponseBodyTooLargeError) {
        if (error instanceof ResponseBodyTooLargeError) throw invalidResponse(requestId, response.status, error)
        throw error
      }
      throw this.transportError(error, method, 'body', timedOut, externallyAborted, requestId, response.status)
    } finally {
      this.cleanup(timer, options.signal, abortFromCaller)
    }
  }

  private resolveUrl(path: string, query: RemoteRequestOptions['query']): URL {
    const segments = path.split('/')
    const escapesBasePath = segments.some((segment) => {
      try {
        const decoded = decodeURIComponent(segment)
        return decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')
      } catch {
        return true
      }
    })
    if (
      !path.startsWith('/') ||
      path.startsWith('//') ||
      path.includes('\\') ||
      path.includes('?') ||
      path.includes('#') ||
      escapesBasePath
    ) {
      throw new TypeError('remote request path must be an internal absolute path')
    }

    const url = new URL(`${this.serviceUrl}${path}`)
    const basePath = new URL(this.serviceUrl).pathname.replace(/\/$/, '')
    if (basePath.length > 0 && !url.pathname.startsWith(`${basePath}/`)) {
      throw new TypeError('remote request path must stay under the configured base path')
    }
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value))
    }
    return url
  }

  private async readResponse<T>(response: Response, requestId: string): Promise<RemoteResponse<T>> {
    const responseRequestId = response.headers.get('x-request-id') ?? requestId
    const metadata: RemoteResponseMetadata = {
      status: response.status,
      requestId: responseRequestId,
      etag: response.headers.get('etag')
    }

    if (response.status === 204) {
      if (!response.ok) throw invalidResponse(responseRequestId, response.status)
      return { ok: true, value: undefined as T, ...metadata }
    }

    const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
    if (contentType !== 'application/json') throw invalidResponse(responseRequestId, response.status)

    // 读取阶段的网络错误交给调用层按读/写语义映射；只有已完整读取但无法解析才是不合法响应。
    const text = await readLimitedText(response, this.maxResponseBytes)
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw invalidResponse(responseRequestId, response.status, error)
    }
    if (!isRecord(parsed) || typeof parsed.ok !== 'boolean') {
      throw invalidResponse(responseRequestId, response.status)
    }

    if (parsed.ok) {
      if (!response.ok || !('value' in parsed)) throw invalidResponse(responseRequestId, response.status)
      return { ok: true, value: parsed.value as T, ...metadata }
    }

    const error = parsed.error
    if (
      response.ok ||
      !isRecord(error) ||
      typeof error.code !== 'string' ||
      typeof error.message !== 'string' ||
      typeof error.requestId !== 'string'
    ) {
      throw invalidResponse(responseRequestId, response.status)
    }
    const apiError: RemoteApiError = {
      code: error.code,
      message: error.message,
      requestId: error.requestId,
      ...(typeof error.path === 'string' ? { path: error.path } : {})
    }

    if (apiError.code === 'API_VERSION_UNSUPPORTED') {
      throw new RemoteHttpError('API_VERSION_UNSUPPORTED', apiError.message, {
        status: response.status,
        requestId: responseRequestId
      })
    }
    // 凭据修改的 INVALID_CREDENTIALS 也使用 401，但它不代表现有令牌失效，
    // 因此由调用层只对 UNAUTHENTICATED 清理会话。
    return { ok: false, error: apiError, ...metadata }
  }

  private async invalidateSession(requestToken: string | null): Promise<void> {
    // 旧请求的 401 不能清理请求发出后已经替换的新会话。
    if (requestToken === null || this.session?.getAccessToken() !== requestToken) return
    try {
      await this.session?.clear()
    } catch {
      console.warn('Failed to clear the rejected remote session')
    }
    try {
      await this.onUnauthenticated?.()
    } catch {
      console.warn('Failed to publish the rejected remote session')
    }
  }

  private transportError(
    error: unknown,
    method: RemoteHttpMethod,
    phase: 'request' | 'body',
    timedOut: boolean,
    externallyAborted: boolean,
    requestId: string,
    status?: number
  ): RemoteHttpError {
    const mutating = MUTATING_METHODS.has(method)
    const options = { cause: error, requestId, status }

    if (isTlsError(error)) {
      return new RemoteHttpError('TLS_ERROR', '远端服务证书校验失败', options)
    }
    if (timedOut) {
      return mutating
        ? new RemoteHttpError('OUTCOME_UNKNOWN', '远端写入结果未确认，请恢复连接后核对', options)
        : new RemoteHttpError('TIMEOUT', '远端请求超时', options)
    }
    if (externallyAborted) {
      return mutating
        ? new RemoteHttpError('OUTCOME_UNKNOWN', '远端写入结果未确认，请恢复连接后核对', options)
        : new RemoteHttpError('REQUEST_ABORTED', '远端请求已取消', options)
    }
    if (phase === 'request' && wasDefinitelyNotSent(error)) {
      return new RemoteHttpError('CONNECTION_FAILED', '无法连接远端服务', options)
    }
    return mutating
      ? new RemoteHttpError('OUTCOME_UNKNOWN', '远端写入结果未确认，请恢复连接后核对', options)
      : new RemoteHttpError('CONNECTION_FAILED', '远端连接中断', options)
  }

  private cleanup(timer: ReturnType<typeof setTimeout>, signal: AbortSignal | undefined, abortFromCaller: () => void): void {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abortFromCaller)
  }
}
