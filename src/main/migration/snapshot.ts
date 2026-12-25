import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { Goods } from '../../shared/goods'
import {
  MAX_CHUNK_BYTES,
  MAX_CHUNK_GOODS,
  MAX_MIGRATION_IMAGE_BYTES,
  SOURCE_SCHEMA_VERSION,
  computeManifestSha256,
  decimalText,
  sha256Hex
} from './manifest'

export interface SnapshotManifestChunk {
  readonly chunkNumber: number
  readonly sha256: string
  readonly goodsCount: number
  readonly colorCount: number
  readonly sizeBytes: number
  readonly fileName: string
}

export interface SnapshotManifestImage {
  readonly id: string
  readonly sha256: string
  readonly sizeBytes: number
  readonly contentType: string
  readonly fileName: string
}

export interface SnapshotManifest {
  readonly formatVersion: 1
  readonly snapshotId: string
  readonly sourceInstanceId: string
  readonly sourceSchemaVersion: number
  readonly manifestSha256: string
  readonly goodsCount: number
  readonly colorCount: number
  readonly imageCount: number
  readonly chunks: readonly SnapshotManifestChunk[]
  readonly images: readonly SnapshotManifestImage[]
}

export interface SnapshotProgress {
  readonly uploadedImageIds: string[]
}

interface CapturedImage {
  readonly id: string
  readonly bytes: Buffer
  readonly sha256: string
  readonly contentType: string
  readonly extension: string
}

export const MANIFEST_FILE_NAME = 'manifest.json'
export const PROGRESS_FILE_NAME = 'progress.json'

function writeJsonAtomic(filePath: string, value: unknown): void {
  const temporary = `${filePath}.${randomUUID()}.tmp`
  writeFileSync(temporary, JSON.stringify(value), { encoding: 'utf8', mode: 0o600 })
  renameSync(temporary, filePath)
}

function extensionForContentType(contentType: string): string {
  switch (contentType.split(';', 1)[0].trim().toLowerCase()) {
    case 'image/png': return 'png'
    case 'image/jpeg': return 'jpg'
    case 'image/webp': return 'webp'
    case 'image/gif': return 'gif'
    default: throw new Error('本地图片格式不受支持，无法迁移')
  }
}

/**
 * 在单个同步执行片段内完成本地目录快照与图片字节捕获，写入独立暂存目录。
 * 随后的上传与重试只读取暂存副本，不再引用可变的本地业务图片文件。
 */
export function buildLocalMigrationSnapshotSync(options: {
  readonly goods: readonly Goods[]
  readonly sourceInstanceId: string
  readonly stagingDir: string
  readonly snapshotId?: string
  readonly readImageSync: (imageUrl: string) => { bytes: Buffer; contentType: string } | null
}): { manifest: SnapshotManifest; stagingDir: string } {
  const snapshotId = options.snapshotId ?? randomUUID()
  const { goods, stagingDir } = options
  mkdirSync(stagingDir, { recursive: true, mode: 0o700 })

  const imagesBySha = new Map<string, CapturedImage>()
  const imageIdByUrl = new Map<string, string>()
  const captureImage = (url: string | null, label: string): string | null => {
    if (url === null || url === '') return null
    const known = imageIdByUrl.get(url)
    if (known) return known
    let loaded: { bytes: Buffer; contentType: string } | null = null
    try {
      loaded = options.readImageSync(url)
    } catch {
      loaded = null
    }
    if (!loaded || loaded.bytes.byteLength === 0) {
      throw new Error(`本地货品「${label}」引用的图片文件缺失，请先修复本地图片后再迁移`)
    }
    if (loaded.bytes.byteLength > MAX_MIGRATION_IMAGE_BYTES) {
      throw new Error(`本地货品「${label}」的图片超过 10 MiB，无法通过迁移接口上传`)
    }
    const contentType = loaded.contentType.split(';', 1)[0].trim().toLowerCase()
    const extension = extensionForContentType(contentType)
    const sha256 = sha256Hex(loaded.bytes)
    let entry = imagesBySha.get(sha256)
    if (!entry) {
      entry = {
        id: randomUUID(),
        bytes: Buffer.from(loaded.bytes),
        sha256,
        contentType,
        extension
      }
      imagesBySha.set(sha256, entry)
    }
    imageIdByUrl.set(url, entry.id)
    return entry.id
  }

  const lines: string[] = []
  let colorCount = 0
  for (const item of goods) {
    const imageId = captureImage(item.imageUrl, item.articleNumber)
    const colors = item.colors.map((color, index) => ({
      code: color.code,
      colorName: color.colorName,
      colorNameSource: color.colorNameSource ?? 'input',
      colorHex: color.colorHex.toUpperCase(),
      colorHexSource: color.colorHexSource ?? 'input',
      imageId: captureImage(color.imageUrl, `${item.articleNumber}/${color.code}`),
      stock: color.stock,
      unitPrice: decimalText(color.unitPrice, 2, `颜色 ${color.code} 单价`),
      weight: decimalText(color.weight, 4, `颜色 ${color.code} 重量`),
      sortOrder: index
    }))
    if (colors.length === 0) throw new Error(`本地货品「${item.articleNumber}」没有颜色，无法迁移`)
    colorCount += colors.length
    lines.push(JSON.stringify({
      articleNumber: item.articleNumber,
      name: item.name,
      imageId,
      unitPrice: decimalText(item.unitPrice, 2, `货品 ${item.articleNumber} 单价`),
      cartonSize: item.cartonSize,
      volume: decimalText(item.volume, 4, `货品 ${item.articleNumber} 体积`),
      capacity: item.capacity,
      weight: decimalText(item.weight, 4, `货品 ${item.articleNumber} 重量`),
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      colors
    }))
  }

  // 贪心装箱：按 500 件与 8 MiB 双上限切分，记录实际上传的精确分片元数据
  const packed: Array<{ bytes: Buffer; goodsCount: number; colorCount: number }> = []
  let current: Buffer[] = []
  let currentBytes = 0
  let currentGoods = 0
  let currentColors = 0
  const flush = (): void => {
    if (current.length === 0) return
    packed.push({ bytes: Buffer.concat(current), goodsCount: currentGoods, colorCount: currentColors })
    current = []
    currentBytes = 0
    currentGoods = 0
    currentColors = 0
  }
  for (let index = 0; index < goods.length; index += 1) {
    const lineBuffer = Buffer.from(`${lines[index]}\n`, 'utf8')
    if (lineBuffer.byteLength > MAX_CHUNK_BYTES) {
      throw new Error(`货品「${goods[index].articleNumber}」单行数据超过 8 MiB 分片上限`)
    }
    if (currentGoods >= MAX_CHUNK_GOODS || (current.length > 0 && currentBytes + lineBuffer.byteLength > MAX_CHUNK_BYTES)) {
      flush()
    }
    current.push(lineBuffer)
    currentBytes += lineBuffer.byteLength
    currentGoods += 1
    currentColors += goods[index].colors.length
  }
  flush()

  const manifestChunks: SnapshotManifestChunk[] = []
  for (const [index, chunk] of packed.entries()) {
    const fileName = `chunk-${index}.ndjson`
    writeFileSync(join(stagingDir, fileName), chunk.bytes, { mode: 0o600 })
    manifestChunks.push({
      chunkNumber: index,
      sha256: sha256Hex(chunk.bytes),
      goodsCount: chunk.goodsCount,
      colorCount: chunk.colorCount,
      sizeBytes: chunk.bytes.byteLength,
      fileName
    })
  }

  const manifestImages: SnapshotManifestImage[] = []
  const sortedCaptures = [...imagesBySha.values()].sort((left, right) => (left.id < right.id ? -1 : 1))
  for (const image of sortedCaptures) {
    const fileName = `image-${image.id}.${image.extension}`
    writeFileSync(join(stagingDir, fileName), image.bytes, { mode: 0o600 })
    manifestImages.push({
      id: image.id,
      sha256: image.sha256,
      sizeBytes: image.bytes.byteLength,
      contentType: image.contentType,
      fileName
    })
  }

  const manifest: SnapshotManifest = {
    formatVersion: 1,
    snapshotId,
    sourceInstanceId: options.sourceInstanceId,
    sourceSchemaVersion: SOURCE_SCHEMA_VERSION,
    manifestSha256: computeManifestSha256({
      sourceSchemaVersion: SOURCE_SCHEMA_VERSION,
      goodsCount: goods.length,
      colorCount,
      imageCount: manifestImages.length,
      chunks: manifestChunks.map(({ chunkNumber, sha256, goodsCount, colorCount: colors }) => ({ chunkNumber, sha256, goodsCount, colorCount: colors })),
      images: manifestImages.map((image) => ({ imageId: image.id, sha256: image.sha256, sizeBytes: image.sizeBytes }))
    }),
    goodsCount: goods.length,
    colorCount,
    imageCount: manifestImages.length,
    chunks: manifestChunks,
    images: manifestImages
  }
  writeJsonAtomic(join(stagingDir, MANIFEST_FILE_NAME), manifest)
  writeJsonAtomic(join(stagingDir, PROGRESS_FILE_NAME), { uploadedImageIds: [] } satisfies SnapshotProgress)
  return { manifest, stagingDir }
}

export function readSnapshotManifestSync(stagingDir: string): SnapshotManifest | null {
  try {
    const parsed = JSON.parse(readFileSync(join(stagingDir, MANIFEST_FILE_NAME), 'utf8')) as SnapshotManifest
    if (parsed?.formatVersion !== 1 || !Array.isArray(parsed.chunks) || !Array.isArray(parsed.images)) return null
    if (typeof parsed.manifestSha256 !== 'string' || typeof parsed.sourceInstanceId !== 'string') return null
    return parsed
  } catch {
    return null
  }
}

/** 读取暂存文件并核对文件白名单与 SHA-256/大小，绝不信任可变的远端目录或用户路径 */
export function readVerifiedStagedFile(stagingDir: string, fileName: string, expectedSha256: string, expectedSize: number): Buffer {
  if (!fileName || basename(fileName) !== fileName || fileName.includes('..')) {
    throw new Error('迁移暂存文件名无效')
  }
  const filePath = join(stagingDir, fileName)
  if (!existsSync(filePath)) throw new Error('迁移暂存文件缺失')
  const bytes = readFileSync(filePath)
  if (bytes.byteLength !== expectedSize || sha256Hex(bytes) !== expectedSha256) {
    throw new Error('迁移暂存文件摘要不一致，请重新生成快照')
  }
  return bytes
}

export function readSnapshotProgressSync(stagingDir: string): Set<string> {
  try {
    const parsed = JSON.parse(readFileSync(join(stagingDir, PROGRESS_FILE_NAME), 'utf8')) as SnapshotProgress
    if (Array.isArray(parsed?.uploadedImageIds)) return new Set(parsed.uploadedImageIds.filter((id) => typeof id === 'string'))
  } catch {
    // 进度文件缺失或损坏时从全量幂等上传恢复，不跳过任何图片
  }
  return new Set()
}

export function writeSnapshotProgressSync(stagingDir: string, uploadedImageIds: ReadonlySet<string>): void {
  writeJsonAtomic(join(stagingDir, PROGRESS_FILE_NAME), { uploadedImageIds: [...uploadedImageIds] })
}
