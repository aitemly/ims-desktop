import v8 from 'node:v8'

export const LOCAL_RPC_PROTOCOL_VERSION = 1 as const
/** 小于该字节数的内联消息直接结构化克隆；超过则使用 node:v8 序列化后按固定块大小切分 */
export const RPC_INLINE_MAX_BYTES = 1024 * 1024
export const RPC_CHUNK_BYTES = 2 * 1024 * 1024
export const RPC_DEFAULT_MAX_REQUEST_BYTES = 8 * 1024 * 1024
export const RPC_DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024

export type LocalRpcKind = 'read' | 'write' | 'meta'

export interface LocalRpcOperationSpec {
  readonly kind: LocalRpcKind
  readonly timeoutMs: number
  readonly maxRequestBytes: number
  readonly maxResponseBytes: number
}

const MB = 1024 * 1024
const reqSpec = (kind: LocalRpcKind, timeoutMs: number, maxRequestBytes = RPC_DEFAULT_MAX_REQUEST_BYTES, maxResponseBytes = RPC_DEFAULT_MAX_RESPONSE_BYTES): LocalRpcOperationSpec =>
  ({ kind, timeoutMs, maxRequestBytes, maxResponseBytes })

/**
 * 本地子进程 RPC 操作白名单（显式穷举；不在表内的 op 一律拒绝，不接受任意 SQL、文件命令或路径执行）。
 */
export const LOCAL_RPC_OPERATIONS = {
  'goods.list': reqSpec('read', 15_000, 64 * 1024, 64 * MB),
  'goods.listPage': reqSpec('read', 15_000, 64 * 1024, 16 * MB),
  'goods.listCartonSizes': reqSpec('read', 15_000, 64 * 1024, 2 * MB),
  'goods.create': reqSpec('write', 60_000, 64 * MB, 8 * MB),
  'goods.update': reqSpec('write', 60_000, 64 * MB, 8 * MB),
  'goods.updateStock': reqSpec('write', 60_000, 2 * MB, 8 * MB),
  'goods.remove': reqSpec('write', 60_000, 64 * 1024, 2 * MB),
  'goods.removeMany': reqSpec('write', 60_000, 1024 * 1024, 2 * MB),
  'goods.undo': reqSpec('write', 60_000, 64 * 1024, 8 * MB),
  'import.scan': reqSpec('read', 90_000, 22 * MB, 96 * MB),
  'import.buildPreview': reqSpec('read', 90_000, 24 * MB, 24 * MB),
  'import.confirm': reqSpec('write', 90_000, 64 * 1024, 2 * MB),
  'import.importBatch': reqSpec('write', 90_000, 64 * MB, 2 * MB),
  'import.discardPreview': reqSpec('meta', 10_000, 4096, 4096),
  'import.template': reqSpec('meta', 30_000, 1024, 4 * MB),
  'image.read': reqSpec('meta', 15_000, 4096, 12 * MB),
  'migration.stats': reqSpec('meta', 15_000, 4096, 64 * 1024),
  'migration.getSourceInstanceId': reqSpec('meta', 15_000, 4096, 64 * 1024),
  'migration.loadPointer': reqSpec('meta', 15_000, 4096, 64 * 1024),
  'migration.savePointer': reqSpec('meta', 15_000, 4096, 64 * 1024),
  'migration.captureSnapshot': reqSpec('meta', 120_000, 16 * 1024, 2 * MB),
  'migration.loadManifest': reqSpec('meta', 15_000, 16 * 1024, 2 * MB),
  'migration.hasFiles': reqSpec('meta', 15_000, 2 * MB, 4096),
  'migration.readStagedFile': reqSpec('meta', 30_000, 16 * 1024, 10 * MB),
  'migration.readProgress': reqSpec('meta', 15_000, 16 * 1024, 4 * MB),
  'migration.writeProgress': reqSpec('meta', 15_000, 4 * MB, 4096),
  'migration.discardSnapshot': reqSpec('meta', 15_000, 16 * 1024, 4096),
  'control.health': reqSpec('meta', 20_000, 4096, 64 * 1024),
  'control.status': reqSpec('meta', 10_000, 4096, 64 * 1024),
  'control.closeDatabase': reqSpec('meta', 30_000, 4096, 64 * 1024),
  'test.delayRead': reqSpec('read', 10_000, 4096, 64 * 1024),
  'test.delayWrite': reqSpec('write', 60_000, 64 * MB, 8 * MB)
} as const satisfies Record<string, LocalRpcOperationSpec>

export type LocalRpcOperationName = keyof typeof LOCAL_RPC_OPERATIONS

export function isLocalRpcOperation(value: unknown): value is LocalRpcOperationName {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(LOCAL_RPC_OPERATIONS, value)
}

export function isValidRpcRequestId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(value)
}

export interface RpcErrorPayload {
  readonly code: string
  readonly message: string
}

export interface RpcRequestContext {
  readonly generation?: number
  readonly undoContextId?: string
}

/** 发送方编码：小于阈值返回内联载荷，否则返回 v8 字节块数组（调用方按白名单 maxBytes 校验 totalBytes） */
export function encodeRpcPayload(payload: unknown, maxBytes: number): { inline: unknown; totalBytes?: number; chunks?: Uint8Array[] } {
  const estimated = estimateStructuredBytes(payload)
  if (estimated <= RPC_INLINE_MAX_BYTES) {
    if (estimated > maxBytes) throw new RpcProtocolError('LOCAL_RPC_PAYLOAD_TOO_LARGE', `RPC 载荷超过大小上限（${maxBytes} 字节）`)
    return { inline: payload }
  }
  const bytes = Buffer.from(v8.serialize(payload))
  if (bytes.byteLength > maxBytes) throw new RpcProtocolError('LOCAL_RPC_PAYLOAD_TOO_LARGE', `RPC 载荷超过大小上限（${bytes.byteLength} > ${maxBytes} 字节）`)
  const chunks: Uint8Array[] = []
  for (let offset = 0; offset < bytes.byteLength; offset += RPC_CHUNK_BYTES) {
    chunks.push(new Uint8Array(bytes.buffer, bytes.byteOffset + offset, Math.min(RPC_CHUNK_BYTES, bytes.byteLength - offset)))
  }
  return { inline: null, totalBytes: bytes.byteLength, chunks }
}

/** 分块重组器：校验总数/总字节/下标去重/活跃传输数上限，带 TTL 清理超时未完成的分块组 */
export class RpcPayloadAssembler {
  private readonly entries = new Map<string, { parts: Map<number, Uint8Array>; totalBytes: number; chunkCount: number; received: number; lastAt: number }>()
  private readonly maxTotalBytes: number
  private readonly maxConcurrent: number
  private readonly ttlMs: number
  private readonly now: () => number
  constructor(
    maxTotalBytes: number,
    maxConcurrent = 8,
    ttlMs = 30_000,
    now: () => number = Date.now
  ) {
    this.maxTotalBytes = maxTotalBytes
    this.maxConcurrent = maxConcurrent
    this.ttlMs = ttlMs
    this.now = now
  }

  get size(): number { return this.entries.size }

  start(id: string, totalBytes: unknown, chunkCount: unknown): void {
    if (this.entries.has(id)) throw new RpcProtocolError('LOCAL_RPC_CHUNK_CONFLICT', '重复的传输起始标识')
    this.sweep()
    if (this.entries.size >= this.maxConcurrent) throw new RpcProtocolError('LOCAL_RPC_TRANSFER_BUSY', '并发分块传输过多，请稍后重试')
    if (typeof totalBytes !== 'number' || !Number.isSafeInteger(totalBytes) || totalBytes < 0 || totalBytes > this.maxTotalBytes) {
      throw new RpcProtocolError('LOCAL_RPC_PAYLOAD_TOO_LARGE', '分块总字节数超出允许范围')
    }
    const maxChunks = Math.max(1, Math.ceil(this.maxTotalBytes / RPC_CHUNK_BYTES)) + 2
    if (typeof chunkCount !== 'number' || !Number.isSafeInteger(chunkCount) || chunkCount < 1 || chunkCount > maxChunks) {
      throw new RpcProtocolError('LOCAL_RPC_CHUNK_INVALID', '分块数量非法')
    }
    this.entries.set(id, { parts: new Map(), totalBytes, chunkCount, received: 0, lastAt: this.now() })
  }

  push(id: string, index: unknown, data: unknown): { complete: true; value: unknown } | { complete: false } {
    const entry = this.entries.get(id)
    if (!entry) return { complete: false }
    entry.lastAt = this.now()
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index >= entry.chunkCount) {
      throw new RpcProtocolError('LOCAL_RPC_CHUNK_INVALID', '分块下标越界')
    }
    if (!(data instanceof Uint8Array)) throw new RpcProtocolError('LOCAL_RPC_CHUNK_INVALID', '分块内容不是字节数组')
    if (!entry.parts.has(index)) {
      entry.parts.set(index, data)
      entry.received += data.byteLength
      if (entry.received > entry.totalBytes) {
        this.entries.delete(id)
        throw new RpcProtocolError('LOCAL_RPC_PAYLOAD_TOO_LARGE', '分块累计字节超出声明总大小')
      }
    }
    if (entry.parts.size !== entry.chunkCount || entry.received !== entry.totalBytes) return { complete: false }
    const parts: Buffer[] = []
    for (let i = 0; i < entry.chunkCount; i++) {
      const part = entry.parts.get(i)
      if (!part) throw new RpcProtocolError('LOCAL_RPC_CHUNK_INVALID', '分块缺失')
      parts.push(Buffer.from(part.buffer, part.byteOffset, part.byteLength))
    }
    this.entries.delete(id)
    try {
      return { complete: true, value: v8.deserialize(Buffer.concat(parts, entry.totalBytes)) }
    } catch {
      throw new RpcProtocolError('LOCAL_RPC_DESERIALIZE_FAILED', '分块载荷反序列化失败')
    }
  }

  drop(id: string): void { this.entries.delete(id) }
  clear(): void { this.entries.clear() }

  private sweep(): void {
    const cutoff = this.now() - this.ttlMs
    for (const [key, entry] of this.entries) if (entry.lastAt < cutoff) this.entries.delete(key)
  }
}

export class RpcProtocolError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'RpcProtocolError'
    this.code = code
  }
}

export function estimateStructuredBytes(value: unknown, depth = 0): number {
  if (value === null || value === undefined) return 4
  if (typeof value === 'number' || typeof value === 'boolean') return 8
  if (typeof value === 'string') return value.length * 2 + 4
  if (depth > 12) return 16
  if (value instanceof ArrayBuffer) return value.byteLength
  if (ArrayBuffer.isView(value)) return value.byteLength
  if (Array.isArray(value)) {
    let sum = 16
    for (const item of value) sum += estimateStructuredBytes(item, depth + 1)
    return sum
  }
  if (typeof value === 'object') {
    let sum = 32
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      sum += key.length * 2 + estimateStructuredBytes(child, depth + 1)
    }
    return sum
  }
  return 8
}
