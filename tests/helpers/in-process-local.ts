// 测试专用夹具（生产代码严禁引用）：在测试主进程内按 LocalService 包实例创建本地业务库访问。
// 生产路径一律使用 src/main/bootstrap.ts 的 Utility Process RPC 后端（src/main 已无任何同进程业务库单例）。
import { app } from 'electron'
import { resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  createLocalService,
  planGoodsImport as planWithComparer,
  parseImportWithInspector,
  importTemplateWorkbook,
  validateImportArchive,
  type LocalService
} from '@ims/local-service'
import {
  goodsImageFileName,
  goodsImageUrl,
  isGoodsImageFileName,
  type Goods,
  type GoodsInput
} from '@ims/contracts'
import type { GoodsImportChange as _Unused } from '@ims/contracts'
import { createImportImageInspector } from '../../src/main/local-import-inspector'
import { handleGoodsImageProtocol as handleProtocolCore, registerGoodsImageScheme, type GoodsImageProtocolOptions } from '../../src/main/image-protocol'
import { registerGoodsHandlers } from '../../src/main/goods'
import type { GoodsDataAccess } from '../../src/main/data-access/types'
import type { ImportResult } from '@ims/contracts'

export {
  registerGoodsHandlers,
  registerGoodsImageScheme,
  goodsImageUrl,
  goodsImageFileName,
  isGoodsImageFileName,
  importTemplateWorkbook,
  validateImportArchive,
  listGoods as listGoodsRaw
}
export { listCartonSizes, listGoodsPage, validateGoodsBatch } from '@ims/local-service'

let defaultService: LocalService | null = null

export function getDefaultLocalService(): LocalService {
  const dir = resolve(app.getPath('userData'))
  if (!defaultService || defaultService.dataDir !== dir) {
    if (defaultService?.isOpen) defaultService.close()
    defaultService = createLocalService({ dataDir: dir })
  }
  return defaultService
}

export function peekDefaultLocalService(): LocalService | null {
  return defaultService
}

export interface DatabaseInfo {
  filePath: string
  schemaVersion: number
}

export function initializeDatabase(): DatabaseInfo {
  const info = getDefaultLocalService().initialize()
  return { filePath: info.filePath, schemaVersion: info.schemaVersion }
}

export function getDatabase(): DatabaseSync {
  const service = getDefaultLocalService()
  service.initialize()
  return service.database
}

export function closeDatabase(): void {
  peekDefaultLocalService()?.close()
}

export function isBusinessDatabaseOpen(): boolean {
  return peekDefaultLocalService()?.isOpen ?? false
}

export { listGoods } from '@ims/local-service'

export function createLocalGoodsDataAccess(): GoodsDataAccess {
  const readyGoods = (): GoodsDataAccess => {
    const service = getDefaultLocalService()
    service.initialize()
    return service.goods
  }
  return {
    list: (context) => readyGoods().list(context),
    listPage: (context, query) => readyGoods().listPage(context, query),
    listCartonSizes: (context) => readyGoods().listCartonSizes(context),
    create: (context, input) => readyGoods().create(context, input),
    update: (context, id, input) => readyGoods().update(context, id, input),
    updateStock: (context, id, stocks) => readyGoods().updateStock(context, id, stocks),
    remove: (context, id) => readyGoods().remove(context, id),
    removeMany: (context, ids) => readyGoods().removeMany(context, ids),
    undo: (context) => readyGoods().undo(context)
  }
}

export function previewGoodsBatch(values: unknown[]) {
  const service = getDefaultLocalService()
  service.initialize()
  return service.previewGoodsBatch(values)
}

export function importGoodsBatch(values: unknown[], expectedBaseline?: string): Promise<ImportResult> {
  const service = getDefaultLocalService()
  service.initialize()
  return service.importGoodsBatch(values, expectedBaseline)
}

export async function parseImport(
  buffer: Uint8Array,
  inspectorFactory: (() => ReturnType<typeof createImportImageInspector>) | undefined = () => createImportImageInspector(),
  current?: readonly Goods[]
) {
  const snapshot = current ? [...current] : (() => {
    const service = getDefaultLocalService()
    service.initialize()
    return service.listGoods()
  })()
  return parseImportWithInspector(buffer, inspectorFactory, snapshot, (change, url) => getDefaultLocalService().images.unchanged(change, url))
}

export function createLocalGoodsImportTransfer(options?: { inspectorFactory?: () => ReturnType<typeof createImportImageInspector> }) {
  const service = getDefaultLocalService()
  service.initialize()
  return service.createImportTransfer({ inspectorFactory: options?.inspectorFactory ?? (() => createImportImageInspector()) })
}

export function planGoodsImport(inputs: GoodsInput[], current: Goods[]) {
  const images = getDefaultLocalService().images
  return planWithComparer(inputs, current, (change, url) => images.unchanged(change, url))
}

export function handleGoodsImageProtocol(options: GoodsImageProtocolOptions = {}): void {
  handleProtocolCore({
    localImagesEnabled: () => true,
    resolveLocalImage: (fileName: string) => getDefaultLocalService().readImageData({ fileName }),
    ...options
  })
}

function localImages() {
  return getDefaultLocalService().images
}

export function ensureGoodsImagesDirectory(): string { return localImages().ensureDirectory() }
export function readLocalGoodsImageSync(fileName: string) { return localImages().readSync(fileName) }
export function readLocalGoodsImage(fileName: string) { return localImages().read(fileName) }
export function unchangedGoodsImage(image: Parameters<ReturnType<typeof localImages>['unchanged']>[0], url: string | null | undefined) { return localImages().unchanged(image, url) }
export function saveGoodsImage(extension: string, data: Uint8Array) { return localImages().save(extension, data) }
export function deleteGoodsImage(fileName: string) { return localImages().delete(fileName) }
export function emptyGoodsImageTrash(): void { localImages().emptyTrash() }
export function trashGoodsImage(fileName: string) { return localImages().trash(fileName) }
export function restoreGoodsImage(fileName: string) { return localImages().restore(fileName) }
