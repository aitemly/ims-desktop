import {
  importTemplateWorkbook,
  parseImportWithInspector,
  type GoodsImportParseResult,
  type ImportImageInspector
} from '@ims/local-service'
import type { Goods } from '../shared/goods'
import { createImportImageInspector } from './goods-import-images'
import { getDefaultLocalService } from './local-service-host'

export { importTemplateWorkbook, type GoodsImportParseResult }

/**
 * 兼容入口（测试/工具使用）：解析与业务校验在 @ims/local-service。
 * 默认注入桌面 Chromium 图片检查器；目录快照未显式给出时读取本地服务实例目录（不调用 getDatabase）。
 */
export async function parseImport(
  buffer: Uint8Array,
  inspectorFactory: (() => ImportImageInspector) | undefined = () => createImportImageInspector(),
  current?: readonly Goods[]
): Promise<GoodsImportParseResult> {
  const snapshot = current ? [...current] : (() => {
    const service = getDefaultLocalService()
    service.initialize()
    return service.listGoods()
  })()
  return parseImportWithInspector(buffer, inspectorFactory, snapshot, (change, url) => getDefaultLocalService().images.unchanged(change, url))
}
