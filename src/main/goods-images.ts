import { app, net, protocol } from 'electron'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { GOODS_IMAGE_EXTENSIONS } from '../shared/goods'
import type { GoodsImageChange } from '../shared/goods'
import { isAccessAllowed } from './auth'

const SCHEME = 'ims-image'
const FILE_NAME_PATTERN = new RegExp(`^[0-9a-f-]{36}\\.(${GOODS_IMAGE_EXTENSIONS.join('|')})$`)

function imagesDirectory(): string {
  return join(app.getPath('userData'), 'goods-images')
}

// 仅用于兼容旧版本的图片目录。
function legacyImagesDirectory(): string {
  return join(app.getPath('userData'), 'product-images')
}

// 必须在 app ready 之前调用
export function registerGoodsImageScheme(): void {
  protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true } }])
}

export function handleGoodsImageProtocol(): void {
  const directory = imagesDirectory()
  const legacyDirectory = legacyImagesDirectory()
  if (existsSync(legacyDirectory) && !existsSync(directory)) {
    renameSync(legacyDirectory, directory)
  }
  mkdirSync(directory, { recursive: true })

  protocol.handle(SCHEME, (request) => {
    if (!isAccessAllowed()) return new Response(null, { status: 401 })
    // 文件名由应用生成（UUID + 扩展名），无需解码；白名单同时挡住畸形的转义序列
    const fileName = new URL(request.url).pathname.slice(1)

    // 只允许访问由应用生成的文件名，防止路径穿越
    if (!FILE_NAME_PATTERN.test(fileName)) {
      return new Response(null, { status: 404 })
    }
    const imagePath = join(directory, fileName)
    // 两个目录同时存在时，继续兼容旧图片；新图片始终写入新目录。
    const resolvedPath = existsSync(imagePath) ? imagePath : join(legacyDirectory, fileName)
    return net.fetch(pathToFileURL(resolvedPath).toString())
  })
}

export function goodsImageUrl(fileName: string): string {
  return `${SCHEME}://local/${fileName}`
}

export function goodsImageFileName(url: string): string {
  const fileName = new URL(url).pathname.slice(1)
  if (!url.startsWith(`${SCHEME}://local/`) || !FILE_NAME_PATTERN.test(fileName)) throw new Error('图片地址无效')
  return fileName
}

// Compare content, not generated filenames: importing the same image is a no-op.
export function unchangedGoodsImage(image: GoodsImageChange | undefined, url: string | null | undefined): boolean {
  if (!image || image.kind === 'keep') return true
  if (image.kind === 'remove') return !url
  if (!url) return false
  const file = goodsImageFileName(url)
  for (const directory of [imagesDirectory(), legacyImagesDirectory()]) {
    try { return readFileSync(join(directory, file)).equals(image.data) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return false
}

export async function saveGoodsImage(extension: string, data: Uint8Array): Promise<string> {
  const fileName = `${randomUUID()}.${extension}`
  try {
    await writeFile(join(imagesDirectory(), fileName), data)
  } catch (error) {
    await deleteGoodsImage(fileName)
    throw error
  }
  return fileName
}

// 数据已提交后才删除旧图，删除失败只记录日志，避免把已成功的保存报告为失败
export async function deleteGoodsImage(fileName: string): Promise<void> {
  try {
    await Promise.all([
      rm(join(imagesDirectory(), fileName), { force: true }),
      rm(join(legacyImagesDirectory(), fileName), { force: true })
    ])
  } catch (error) {
    console.error(`Failed to delete goods image ${fileName}:`, error)
  }
}

// 删除货品时图片先移入回收目录，撤销删除时可以完整找回
function trashDirectory(): string {
  return join(app.getPath('userData'), 'goods-images-trash')
}

// 应用启动时清空回收目录，未撤销的删除至此才真正释放
export function emptyGoodsImageTrash(): void {
  rmSync(trashDirectory(), { recursive: true, force: true })
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

export async function trashGoodsImage(fileName: string): Promise<void> {
  try {
    mkdirSync(trashDirectory(), { recursive: true })
    try {
      await rename(join(imagesDirectory(), fileName), join(trashDirectory(), fileName))
    } catch (error) {
      if (!isMissing(error)) throw error
      await rename(join(legacyImagesDirectory(), fileName), join(trashDirectory(), fileName))
    }
  } catch (error) {
    if (!isMissing(error)) {
      console.error(`Failed to trash goods image ${fileName}:`, error)
    }
  }
}

export async function restoreGoodsImage(fileName: string): Promise<void> {
  try {
    mkdirSync(imagesDirectory(), { recursive: true })
    await rename(join(trashDirectory(), fileName), join(imagesDirectory(), fileName))
  } catch (error) {
    if (!isMissing(error)) {
      console.error(`Failed to restore goods image ${fileName}:`, error)
    }
  }
}
