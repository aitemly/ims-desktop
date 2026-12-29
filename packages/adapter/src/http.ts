export interface RemoteApiError {
  readonly code: string
  readonly message: string
  readonly path?: string
  readonly requestId?: string
}

export type RemoteApiResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: RemoteApiError }

export type RemoteHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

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

export interface RemoteRequester {
  request<T>(options: RemoteRequestOptions): Promise<RemoteResponse<T>>
}
