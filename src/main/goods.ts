import {
  listCartonSizes,
  listGoods,
  listGoodsPage,
  validateGoodsBatch,
  type GoodsDataAccess
} from '@ims/local-service'
import { GOODS_CHANNELS } from './ipc/channels'
import { protectedHandle } from './auth-guard'
import type { GoodsDataDispatcher } from './data-access/types'
import type { ImportResult } from '../shared/goods-transfer'
import { getDefaultLocalService } from './local-service-host'

// 纯查询/批量校验函数保留原签名导出（接收显式 DatabaseSync，实现位于 @ims/local-service）
export { listGoods, listCartonSizes, listGoodsPage, validateGoodsBatch }

/** 预览批量导入（委托给宿主 LocalService 实例；兼容层，Task 07 改为显式接口注入） */
export function previewGoodsBatch(values: unknown[]) {
  const service = getDefaultLocalService()
  service.initialize()
  return service.previewGoodsBatch(values)
}

/** 批量导入确认写入（与读取共用 LocalService 的唯一数据库连接） */
export function importGoodsBatch(values: unknown[], expectedBaseline?: string): Promise<ImportResult> {
  const service = getDefaultLocalService()
  service.initialize()
  return service.importGoodsBatch(values, expectedBaseline)
}

/**
 * 本地数据访问适配器：仅做实例懒初始化转发，业务规则与 SQL 均在 @ims/local-service 的实例内。
 * 不在模块内保存数据库连接或撤销栈。
 */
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

/**
 * 业务通道只注册一次，并始终委托给注入的调度入口（生产环境为 DataSourceManager）。
 * 通道本身不感知数据源，与业务实现完全分离。
 */
export function registerGoodsHandlers(dispatcher: GoodsDataDispatcher): void {
  protectedHandle(GOODS_CHANNELS.list, () => dispatcher.list())
  protectedHandle(GOODS_CHANNELS.listPage, (_event, query: unknown) => dispatcher.listPage(query))
  protectedHandle(GOODS_CHANNELS.listCartonSizes, () => dispatcher.listCartonSizes())
  protectedHandle(GOODS_CHANNELS.create, (_event, input: unknown) => dispatcher.create(input))
  protectedHandle(GOODS_CHANNELS.update, (_event, id: unknown, input: unknown) => dispatcher.update(id, input))
  protectedHandle(GOODS_CHANNELS.updateStock, (_event, id: unknown, stocks: unknown) => dispatcher.updateStock(id, stocks))
  protectedHandle(GOODS_CHANNELS.remove, (_event, id: unknown) => dispatcher.remove(id))
  protectedHandle(GOODS_CHANNELS.removeMany, (_event, ids: unknown) => dispatcher.removeMany(ids))
  protectedHandle(GOODS_CHANNELS.undo, () => dispatcher.undo())
}
