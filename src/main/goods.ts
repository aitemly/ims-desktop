import { GOODS_CHANNELS } from './ipc/channels'
import { protectedHandle } from './auth-guard'
import type { GoodsDataDispatcher } from './data-access/types'

/**
 * 业务通道只注册一次，并始终委托给注入的调度入口（生产环境为 DataSourceManager）。
 * 纯宿主通道适配层：不导入本地数据库、本地服务包或任何同进程本地实现。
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
