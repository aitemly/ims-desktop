import { createHash } from 'node:crypto'

export const SOURCE_SCHEMA_VERSION = 14
export const MAX_CHUNK_BYTES = 8 * 1024 * 1024
export const MAX_CHUNK_GOODS = 500
export const MAX_MIGRATION_IMAGE_BYTES = 10 * 1024 * 1024

export interface ManifestChunkMeta {
  readonly chunkNumber: number
  readonly sha256: string
  readonly goodsCount: number
  readonly colorCount: number
}

export interface ManifestImageMeta {
  readonly imageId: string
  readonly sha256: string
  readonly sizeBytes: number
}

/** 键名递归按字典序排序、无多余空白的 UTF-8 JSON（与服务端约定一致） */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) as string
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  const parts = keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
  return `{${parts.join(',')}}`
}

export function computeManifestSha256(options: {
  readonly sourceSchemaVersion: number
  readonly goodsCount: number
  readonly colorCount: number
  readonly imageCount: number
  readonly chunks: readonly ManifestChunkMeta[]
  readonly images: readonly ManifestImageMeta[]
}): string {
  const chunks = [...options.chunks]
    .sort((left, right) => left.chunkNumber - right.chunkNumber)
    .map((chunk) => ({
      chunkNumber: chunk.chunkNumber,
      colorCount: chunk.colorCount,
      goodsCount: chunk.goodsCount,
      sha256: chunk.sha256
    }))
  const images = [...options.images]
    .sort((left, right) => (left.imageId < right.imageId ? -1 : left.imageId > right.imageId ? 1 : 0))
    .map((image) => ({ imageId: image.imageId, sha256: image.sha256, sizeBytes: image.sizeBytes }))
  const document = {
    chunks,
    colorCount: options.colorCount,
    goodsCount: options.goodsCount,
    imageCount: options.imageCount,
    images,
    sourceSchemaVersion: options.sourceSchemaVersion
  }
  return createHash('sha256').update(Buffer.from(canonicalJson(document), 'utf8')).digest('hex')
}

export function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

export function decimalText(value: number, decimals: 2 | 4, label: string): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) {
    throw new Error(`${label} 超出可迁移的非负数值范围`)
  }
  const fixed = value.toFixed(decimals)
  if (Math.abs(Number(fixed) - value) > 1e-7) {
    throw new Error(`${label} 小数位数超出迁移协议精度（${decimals} 位）`)
  }
  const trimmed = fixed.replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1')
  return trimmed === '' ? '0' : trimmed
}
