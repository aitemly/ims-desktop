import { protocol } from 'electron'
import {
  goodsImageFileName,
  goodsImageUrl,
  isGoodsImageFileName,
  type LocalImageStore
} from '@ims/local-service'
import type { GoodsImageChange } from '../shared/goods'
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

export interface LocalImageData {
  readonly bytes: Uint8Array
  readonly contentType: string
}

export interface GoodsImageProtocolOptions {
  /** 远端图片由受鉴权和 generation 约束的 RemoteImageResolver 解析 */
  resolveRemoteImage?: (imageId: string) => Promise<Response>
  /** 本地图片由 Local Adapter / LocalService 返回受限字节数据；缺省委托给宿主本地服务实例 */
  resolveLocalImage?: (fileName: string) => Promise<LocalImageData | null>
  localImagesEnabled?: () => boolean
}

/**
 * 宿主图片协议边界：只处理权限会话、URL/主机/扩展名白名单与 HTTP Response。
 * 不创建目录、不改名目录、不清理文件，也不拼接本地磁盘路径。
 */
export function handleGoodsImageProtocol(options: GoodsImageProtocolOptions = {}): void {
  const localImagesEnabled = options.localImagesEnabled ?? (() => true)
  const resolveLocal = options.resolveLocalImage ?? ((fileName: string) => getDefaultLocalService().readImageData({ fileName }))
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
      const fileName = url.pathname.slice(1)
      if (!isGoodsImageFileName(fileName)) return new Response(null, { status: 404 })
      let image: LocalImageData | null = null
      try {
        image = await resolveLocal(fileName)
      } catch {
        return new Response(null, { status: 404 })
      }
      if (!image || !image.bytes || image.bytes.byteLength === 0 || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(image.contentType)) {
        return new Response(null, { status: 404 })
      }
      return new Response(image.bytes as BodyInit, {
        status: 200,
        headers: { 'content-type': image.contentType, 'cache-control': 'no-store' }
      })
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

// 以下为兼容转发（本地文件读写由 LocalService 图片存储执行），宿主协议不再调用它们
export function ensureGoodsImagesDirectory(): string {
  return localImages().ensureDirectory()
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
