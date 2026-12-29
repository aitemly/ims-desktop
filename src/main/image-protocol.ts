import { protocol } from 'electron'
import {
  GOODS_IMAGE_MAX_BYTES,
  goodsImageFileName,
  goodsImageUrl,
  isGoodsImageFileName
} from '@ims/contracts'
import { isAccessAllowed } from './auth'
import { isRemoteImageId } from './remote/image-resolver'

export { goodsImageFileName, goodsImageUrl }

const SCHEME = 'ims-image'

/** 必须在 app ready 之前调用 */
export function registerGoodsImageScheme(): void {
  protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true } }])
}

export interface LocalImageData {
  readonly bytes: Uint8Array
  readonly contentType: string
}

export interface GoodsImageProtocolOptions {
  /** 远端图片由受鉴权和 generation 约束的 RemoteImageResolver 解析 */
  resolveRemoteImage?: (imageId: string) => Promise<Response>
  /** 本地图片由宿主显式注入的受限读取器（如子进程 RPC image.read）提供；未注入时 local 分支一律拒绝，绝不回退本地文件 */
  resolveLocalImage?: (fileName: string) => Promise<LocalImageData | null>
  localImagesEnabled?: () => boolean
}

/**
 * 宿主图片协议边界：只处理权限会话、URL/主机/扩展名白名单与 HTTP Response。
 * 不创建目录、不改名目录、不清理文件、不拼接本地磁盘路径，也不默认打开本地服务。
 */
export function handleGoodsImageProtocol(options: GoodsImageProtocolOptions = {}): void {
  const localImagesEnabled = options.localImagesEnabled ?? (() => Boolean(options.resolveLocalImage))
  const resolveLocal = options.resolveLocalImage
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
      if (!localImagesEnabled() || !resolveLocal) return new Response(null, { status: 404 })
      const fileName = url.pathname.slice(1)
      if (!isGoodsImageFileName(fileName)) return new Response(null, { status: 404 })
      let image: LocalImageData | null = null
      try {
        image = await resolveLocal(fileName)
      } catch {
        return new Response(null, { status: 404 })
      }
      if (!image || !image.bytes || image.bytes.byteLength === 0 || image.bytes.byteLength > GOODS_IMAGE_MAX_BYTES || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(image.contentType)) {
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
