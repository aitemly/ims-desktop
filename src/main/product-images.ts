import { app, net, protocol } from 'electron'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { PRODUCT_IMAGE_EXTENSIONS } from '../shared/products'

const SCHEME = 'ims-image'
const FILE_NAME_PATTERN = new RegExp(`^[0-9a-f-]{36}\\.(${PRODUCT_IMAGE_EXTENSIONS.join('|')})$`)

function imagesDirectory(): string {
  return join(app.getPath('userData'), 'product-images')
}

// 必须在 app ready 之前调用
export function registerProductImageScheme(): void {
  protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true } }])
}

export function handleProductImageProtocol(): void {
  mkdirSync(imagesDirectory(), { recursive: true })

  protocol.handle(SCHEME, (request) => {
    const fileName = decodeURIComponent(new URL(request.url).pathname.slice(1))

    // 只允许访问由应用生成的文件名，防止路径穿越
    if (!FILE_NAME_PATTERN.test(fileName)) {
      return new Response(null, { status: 404 })
    }
    return net.fetch(pathToFileURL(join(imagesDirectory(), fileName)).toString())
  })
}

export function productImageUrl(fileName: string): string {
  return `${SCHEME}://local/${fileName}`
}

export async function saveProductImage(extension: string, data: Uint8Array): Promise<string> {
  const fileName = `${randomUUID()}.${extension}`
  await writeFile(join(imagesDirectory(), fileName), data)
  return fileName
}

// 数据已提交后才删除旧图，删除失败只记录日志，避免把已成功的保存报告为失败
export async function deleteProductImage(fileName: string): Promise<void> {
  try {
    await rm(join(imagesDirectory(), fileName), { force: true })
  } catch (error) {
    console.error(`Failed to delete product image ${fileName}:`, error)
  }
}
