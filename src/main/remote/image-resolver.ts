import { createHash, randomUUID } from 'node:crypto'
import { REMOTE_CLIENT_CONTRACT_VERSION } from './client'

export const MAX_REMOTE_IMAGE_BYTES = 10 * 1024 * 1024
export const DEFAULT_REMOTE_IMAGE_CACHE_BYTES = 64 * 1024 * 1024
export const DEFAULT_REMOTE_IMAGE_TIMEOUT_MS = 15_000

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ALLOWED_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

export interface RemoteImageContext {
  readonly origin: string
  readonly token: string
  readonly generation: number
}

export interface RemoteImageResolverOptions {
  /** 仅在远端工作区处于活动状态且持有有效会话时返回上下文，否则返回 null */
  readonly getContext: () => RemoteImageContext | null
  /** 数据源或远端会话状态变化时通知解析器，用于取消旧上下文在途请求 */
  readonly subscribe?: (listener: () => void) => () => void
  readonly fetch: typeof fetch
  /** 远端返回 401 时回调，用于在 Token 未变化时清理失效会话 */
  readonly onUnauthorized?: (token: string) => void | Promise<void>
  readonly maxImageBytes?: number
  readonly maxCacheBytes?: number
  readonly timeoutMs?: number
  readonly requestId?: () => string
}

interface CacheEntry {
  readonly bytes: Uint8Array
  readonly contentType: string
  readonly etag: string | null
  readonly size: number
}

interface InFlightRequest {
  readonly controller: AbortController
  readonly context: RemoteImageContext
}

export function isRemoteImageId(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value)
}

/** 只接受规范的 ims-image://remote/<uuid>，拒绝端口、查询串、fragment 和额外路径 */
export function parseRemoteImageId(url: string): string | null {
  if (typeof url !== 'string' || !url.startsWith('ims-image://remote/')) return null
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'ims-image:' || parsed.hostname !== 'remote' || parsed.port || parsed.username || parsed.password) return null
    if (parsed.search || parsed.hash) return null
    const id = parsed.pathname.slice(1)
    return UUID_PATTERN.test(id) ? id : null
  } catch {
    return null
  }
}

function imageResponse(bytes: Uint8Array, contentType: string, etag: string | null): Response {
  const headers = new Headers({
    'Content-Type': contentType,
    'Cache-Control': 'private, max-age=3600'
  })
  if (etag) headers.set('ETag', etag)
  return new Response(bytes as BodyInit, { status: 200, headers })
}

/**
 * 远端私有图片解析器（纯内存、有界 LRU，不写明文磁盘）。
 *
 * - 只接受合法 UUID 与图片 Content-Type，大小不超过服务端上限；
 * - 捕获请求时的 origin、token 与 generation，期间任一变化即中止在途并返回 410；
 * - 401 只回调当前 Token 的失效处理；任何失败都不回退到本地图片或本地数据。
 */
export class RemoteImageResolver {
  private readonly getContext: RemoteImageResolverOptions['getContext']
  private readonly fetchImpl: typeof fetch
  private readonly onUnauthorized?: RemoteImageResolverOptions['onUnauthorized']
  private readonly maxImageBytes: number
  private readonly maxCacheBytes: number
  private readonly timeoutMs: number
  private readonly createRequestId: () => string
  private readonly cache = new Map<string, CacheEntry>()
  private readonly keyByImage = new Map<string, string>()
  private cacheBytes = 0
  private lastSessionKey: string | null = null
  private readonly inFlight = new Set<InFlightRequest>()
  private readonly unsubscribe: (() => void) | undefined
  private disposed = false

  constructor(options: RemoteImageResolverOptions) {
    this.getContext = options.getContext
    this.fetchImpl = options.fetch
    this.onUnauthorized = options.onUnauthorized
    this.maxImageBytes = options.maxImageBytes ?? MAX_REMOTE_IMAGE_BYTES
    this.maxCacheBytes = options.maxCacheBytes ?? DEFAULT_REMOTE_IMAGE_CACHE_BYTES
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REMOTE_IMAGE_TIMEOUT_MS
    this.createRequestId = options.requestId ?? randomUUID
    for (const value of [this.maxImageBytes, this.maxCacheBytes, this.timeoutMs]) {
      if (!Number.isFinite(value) || value <= 0) throw new TypeError('Remote image limits and timeout must be positive')
    }
    this.unsubscribe = options.subscribe?.(() => this.handleContextChange())
  }

  async load(imageId: string): Promise<Response> {
    if (this.disposed) return new Response(null, { status: 503 })
    if (!isRemoteImageId(imageId)) return new Response(null, { status: 404 })
    const context = this.getContext()
    if (!context || !context.token || !context.origin) return new Response(null, { status: 401 })

    const imageKey = this.imageKeyFor(context, imageId)
    this.syncSessionKey(imageKey)
    const cachedKey = this.keyByImage.get(imageKey)
    if (cachedKey) {
      const entry = this.cache.get(cachedKey)
      if (entry) {
        // 触摸 LRU 位置
        this.cache.delete(cachedKey)
        this.cache.set(cachedKey, entry)
        return imageResponse(entry.bytes, entry.contentType, entry.etag)
      }
    }

    let url: URL
    try {
      url = new URL(`${context.origin.replace(/\/+$/, '')}/api/v1/images/${imageId}`)
    } catch {
      return new Response(null, { status: 502 })
    }

    const controller = new AbortController()
    const record: InFlightRequest = { controller, context }
    this.inFlight.add(record)
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, this.timeoutMs)
    timer.unref?.()

    try {
      const response = await this.fetchImpl(url.toString(), {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${context.token}`,
          Accept: 'image/png, image/jpeg, image/webp, image/gif',
          'X-Client-Contract-Version': String(REMOTE_CLIENT_CONTRACT_VERSION),
          'X-Request-ID': this.createRequestId()
        },
        signal: controller.signal,
        redirect: 'error',
        cache: 'no-store',
        credentials: 'omit'
      })

      if (!this.isCurrent(context)) {
        await response.body?.cancel().catch(() => undefined)
        return new Response(null, { status: 410 })
      }

      if (response.status === 401) {
        await response.body?.cancel().catch(() => undefined)
        try {
          await this.onUnauthorized?.(context.token)
        } catch {
          console.warn('Failed to publish rejected remote image session')
        }
        return new Response(null, { status: 401 })
      }
      if (response.status === 404) {
        await response.body?.cancel().catch(() => undefined)
        return new Response(null, { status: 404 })
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined)
        return new Response(null, { status: response.status >= 500 && response.status <= 599 ? 503 : 502 })
      }

      const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() ?? ''
      if (!ALLOWED_MIMES.has(contentType)) {
        await response.body?.cancel().catch(() => undefined)
        return new Response(null, { status: 502 })
      }

      const contentLength = response.headers.get('content-length')
      if (contentLength !== null && /^\d+$/.test(contentLength) && Number(contentLength) > this.maxImageBytes) {
        await response.body?.cancel().catch(() => undefined)
        return new Response(null, { status: 502 })
      }

      const bytes = await this.readLimited(response, controller.signal)
      if (this.disposed || !this.isCurrent(context)) return new Response(null, { status: 410 })

      const etag = response.headers.get('etag')
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      this.store(imageKey, `${imageKey}\n${sha256}`, { bytes, contentType, etag, size: bytes.byteLength })
      return imageResponse(bytes, contentType, etag)
    } catch (error) {
      if (!this.isCurrent(context)) return new Response(null, { status: 410 })
      if (timedOut) return new Response(null, { status: 504 })
      return new Response(null, { status: 502 })
    } finally {
      clearTimeout(timer)
      this.inFlight.delete(record)
    }
  }

  clearCache(): void {
    this.cache.clear()
    this.keyByImage.clear()
    this.cacheBytes = 0
    this.lastSessionKey = null
  }

  dispose(): void {
    this.disposed = true
    this.unsubscribe?.()
    for (const record of this.inFlight) record.controller.abort()
    this.inFlight.clear()
    this.clearCache()
  }

  private async readLimited(response: Response, signal: AbortSignal): Promise<Uint8Array> {
    if (response.body === null) {
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (bytes.byteLength > this.maxImageBytes) throw new Error('Remote image exceeds size limit')
      return bytes
    }
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      while (true) {
        if (signal.aborted) throw new Error('Remote image request aborted')
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > this.maxImageBytes) {
          await reader.cancel().catch(() => undefined)
          throw new Error('Remote image exceeds size limit')
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    if (total === 0) throw new Error('Remote image is empty')
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    return merged
  }

  private store(imageKey: string, fullKey: string, entry: CacheEntry): void {
    if (entry.size > this.maxCacheBytes) return
    const previousKey = this.keyByImage.get(imageKey)
    if (previousKey) {
      const previous = this.cache.get(previousKey)
      if (previous) {
        this.cacheBytes -= previous.size
        this.cache.delete(previousKey)
      }
    }
    while (this.cacheBytes + entry.size > this.maxCacheBytes && this.cache.size > 0) {
      const oldestKey = this.cache.keys().next().value as string
      const oldest = this.cache.get(oldestKey)!
      this.cache.delete(oldestKey)
      this.cacheBytes -= oldest.size
    }
    this.cache.set(fullKey, entry)
    this.keyByImage.set(imageKey, fullKey)
    this.cacheBytes += entry.size
  }

  private sessionKey(context: RemoteImageContext): string {
    return `${context.origin}\n${createHash('sha256').update(context.token).digest('hex')}`
  }

  private imageKeyFor(context: RemoteImageContext, imageId: string): string {
    return `${this.sessionKey(context)}\n${imageId}`
  }

  /** 缓存索引只含 origin 与 Token 摘要：换 Token/会话后绝不命中旧会话的私有图片 */
  private syncSessionKey(imageKey: string): void {
    const sessionKey = imageKey.slice(0, imageKey.lastIndexOf('\n'))
    if (this.lastSessionKey !== sessionKey) {
      this.clearCache()
      this.lastSessionKey = sessionKey
    }
  }

  private isCurrent(captured: RemoteImageContext): boolean {
    const current = this.getContext()
    return (
      current !== null &&
      current.origin === captured.origin &&
      current.token === captured.token &&
      current.generation === captured.generation
    )
  }

  private handleContextChange(): void {
    const current = this.getContext()
    if (!current) {
      this.clearCache()
    } else {
      this.syncSessionKey(this.sessionKey(current))
    }
    for (const record of [...this.inFlight]) {
      if (!this.isCurrent(record.context)) record.controller.abort()
    }
  }
}
