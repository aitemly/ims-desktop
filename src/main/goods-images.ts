import { app, net, protocol } from 'electron'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, renameSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { GOODS_IMAGE_EXTENSIONS } from '../shared/goods'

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
    const fileName = decodeURIComponent(new URL(request.url).pathname.slice(1))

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
