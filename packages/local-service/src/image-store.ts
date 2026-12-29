import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { GOODS_IMAGE_EXTENSIONS, type GoodsImageChange } from '@ims/contracts'

export const IMAGE_SCHEME = 'ims-image'
const FILE_NAME_PATTERN = new RegExp(`^[0-9a-f-]{36}\\.(${GOODS_IMAGE_EXTENSIONS.join('|')})$`)

const EXTENSION_MIMES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif'
}

export function goodsImageUrl(fileName: string): string {
  return `${IMAGE_SCHEME}://local/${fileName}`
}

export function isGoodsImageFileName(fileName: string): boolean {
  return FILE_NAME_PATTERN.test(fileName)
}

export function goodsImageFileName(url: string): string {
  const fileName = new URL(url).pathname.slice(1)
  if (!url.startsWith(`${IMAGE_SCHEME}://local/`) || !FILE_NAME_PATTERN.test(fileName)) throw new Error('图片地址无效')
  return fileName
}

export interface LocalImageStoreOptions {
  readonly imagesDir: string
  readonly legacyImagesDir: string
  readonly trashDir?: string
}

/** 本地图片文件存储：纯 Node 文件系统实现，目录由实例注入，不依赖 Electron 或全局路径。 */
export class LocalImageStore {
  readonly directory: string
  readonly legacyDirectory: string
  readonly trashDirectory: string

  constructor(options: LocalImageStoreOptions) {
    this.directory = options.imagesDir
    this.legacyDirectory = options.legacyImagesDir
    this.trashDirectory = options.trashDir ?? join(dirname(options.imagesDir), 'goods-images-trash')
    // 允许方法作为回调裸引用传递（例如 .map(imageStore.delete)）
    this.save = this.save.bind(this)
    this.delete = this.delete.bind(this)
    this.trash = this.trash.bind(this)
    this.restore = this.restore.bind(this)
    this.read = this.read.bind(this)
    this.readSync = this.readSync.bind(this)
    this.unchanged = this.unchanged.bind(this)
  }

  /** 仅在本地服务启动或首次本地图片访问时执行：把旧 product-images 目录原地改名为 goods-images（不主动建空目录） */
  migrateLegacyDirectory(): void {
    if (existsSync(this.legacyDirectory) && !existsSync(this.directory)) {
      renameSync(this.legacyDirectory, this.directory)
    }
  }

  ensureDirectory(): string {
    this.migrateLegacyDirectory()
    mkdirSync(this.directory, { recursive: true })
    return this.directory
  }

  url(fileName: string): string {
    return goodsImageUrl(fileName)
  }

  fileNameFromUrl(url: string): string {
    return goodsImageFileName(url)
  }

  isValidFileName(fileName: string): boolean {
    return FILE_NAME_PATTERN.test(fileName)
  }

  /** 返回本地图片文件的磁盘路径（新目录优先，旧目录兼容兜底），不存在返回 null */
  resolveFilePath(fileName: string): string | null {
    if (!FILE_NAME_PATTERN.test(fileName)) return null
    const primary = join(this.directory, fileName)
    if (existsSync(primary)) return primary
    const legacy = join(this.legacyDirectory, fileName)
    if (existsSync(legacy)) return legacy
    return null
  }

  readSync(fileName: string): { bytes: Buffer; contentType: string } | null {
    const filePath = this.resolveFilePath(fileName)
    if (!filePath) return null
    const extension = fileName.split('.').pop() ?? 'png'
    try {
      return { bytes: readFileSync(filePath), contentType: EXTENSION_MIMES[extension] ?? 'image/png' }
    } catch {
      return null
    }
  }

  async read(fileName: string): Promise<{ bytes: Buffer; contentType: string } | null> {
    if (!FILE_NAME_PATTERN.test(fileName)) return null
    const extension = fileName.split('.').pop() ?? 'png'
    for (const directory of [this.directory, this.legacyDirectory]) {
      try {
        const bytes = await readFile(join(directory, fileName))
        return { bytes, contentType: EXTENSION_MIMES[extension] ?? 'image/png' }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    return null
  }

  unchanged(image: GoodsImageChange | undefined, url: string | null | undefined): boolean {
    if (!image || image.kind === 'keep') return true
    if (image.kind === 'remove') return !url
    if (!url || !url.startsWith(`${IMAGE_SCHEME}://local/`)) return false
    const file = goodsImageFileName(url)
    for (const directory of [this.directory, this.legacyDirectory]) {
      try { return readFileSync(join(directory, file)).equals(image.data) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    return false
  }

  async save(extension: string, data: Uint8Array): Promise<string> {
    const directory = this.ensureDirectory()
    const fileName = `${randomUUID()}.${extension}`
    try {
      await writeFile(join(directory, fileName), data)
    } catch (error) {
      await this.delete(fileName)
      throw error
    }
    return fileName
  }

  async delete(fileName: string): Promise<void> {
    try {
      await Promise.all([
        rm(join(this.directory, fileName), { force: true }),
        rm(join(this.legacyDirectory, fileName), { force: true })
      ])
    } catch (error) {
      console.error(`Failed to delete goods image ${fileName}:`, error)
    }
  }

  emptyTrash(): void {
    rmSync(this.trashDirectory, { recursive: true, force: true })
  }

  async trash(fileName: string): Promise<void> {
    try {
      mkdirSync(this.trashDirectory, { recursive: true })
      try {
        await rename(join(this.directory, fileName), join(this.trashDirectory, fileName))
      } catch (error) {
        if (!isMissing(error)) throw error
        await rename(join(this.legacyDirectory, fileName), join(this.trashDirectory, fileName))
      }
    } catch (error) {
      if (!isMissing(error)) {
        console.error(`Failed to trash goods image ${fileName}:`, error)
      }
    }
  }

  async restore(fileName: string): Promise<void> {
    try {
      mkdirSync(this.directory, { recursive: true })
      await rename(join(this.trashDirectory, fileName), join(this.directory, fileName))
    } catch (error) {
      if (!isMissing(error)) {
        console.error(`Failed to restore goods image ${fileName}:`, error)
      }
    }
  }
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}
