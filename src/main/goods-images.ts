import { net, protocol } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { GoodsImageChange } from '../shared/goods'
import { goodsImageFileName, goodsImageUrl, type LocalImageStore } from '@ims/local-service'
import { isAccessAllowed } from './auth'
import { isRemoteImageId } from './remote/image-resolver'
import { getDefaultLocalService } from './local-service-host'

export { goodsImageFileName, goodsImageUrl }

const SCHEME = 'ims-image'

/** 必须在 app ready 之前调用 */
export function registerGoodsImageScheme(): void {
  protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true } }])
}

function localImages(): LocalImageStore {
  return getDefaultLocalService().images
}

export interface GoodsImageProtocolOptions {
  resolveRemoteImage?: (imageId: string) => Promise<Response>
  localImagesEnabled?: () => boolean
}

/** 仅在本地图片访问/写入时调用（包装 LocalService 的图片存储） */
export function ensureGoodsImagesDirectory(): string {
  return localImages().ensureDirectory()
}

export function handleGoodsImageProtocol(options: GoodsImageProtocolOptions = {}): void {
  const localImagesEnabled = options.localImagesEnabled ?? (() => true)
  protocol.handle(SCHEME, async (request) => {
    if (!isAccessAllowed()) return new Response(null, { status: 401 })
    let url: URL
    try {
      url = new URL(request.url)
    } catch {
      return new Response(null, { status: 404 })
    }
    if (url.port || url.username || url.password || url.search || url.hash) {
      return new Response(null, { status: 404 })
    }

    if (url.hostname === 'local') {
      if (!localImagesEnabled()) return new Response(null, { status: 404 })
      const images = localImages()
      images.ensureDirectory()
      const fileName = url.pathname.slice(1)
      if (!images.isValidFileName(fileName)) return new Response(null, { status: 404 })
      const resolvedPath = images.resolveFilePath(fileName) ?? join(images.legacyDirectory, fileName)
      return net.fetch(pathToFileURL(resolvedPath).toString())
    }

    if (url.hostname === 'remote') {
      const imageId = url.pathname.slice(1)
      if (!isRemoteImageId(imageId)) return new Response(null, { status: 404 })
      if (!options.resolveRemoteImage) return new Response(null, { status: 503 })
      try {
        return await options.resolveRemoteImage(imageId)
      } catch {
        return new Response(null, { status: 502 })
      }
    }

    return new Response(null, { status: 404 })
  })
}

export function readLocalGoodsImageSync(fileName: string): { bytes: Buffer; contentType: string } | null {
  return localImages().readSync(fileName)
}

export function readLocalGoodsImage(fileName: string): Promise<{ bytes: Buffer; contentType: string } | null> {
  return localImages().read(fileName)
}

export function unchangedGoodsImage(image: GoodsImageChange | undefined, url: string | null | undefined): boolean {
  return localImages().unchanged(image, url)
}

export function saveGoodsImage(extension: string, data: Uint8Array): Promise<string> {
  return localImages().save(extension, data)
}

export function deleteGoodsImage(fileName: string): Promise<void> {
  return localImages().delete(fileName)
}

export function emptyGoodsImageTrash(): void {
  localImages().emptyTrash()
}

export function trashGoodsImage(fileName: string): Promise<void> {
  return localImages().trash(fileName)
}

export function restoreGoodsImage(fileName: string): Promise<void> {
  return localImages().restore(fileName)
}
