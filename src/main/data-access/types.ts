import type { Goods, GoodsMutationResult, GoodsPage, GoodsUndoResult } from '../../shared/goods'
import type { MaybePromise } from '@ims/local-service'

export type { MaybePromise, DataAccessContext, GoodsDataAccess } from '@ims/local-service'

/**
 * 业务通道只注册一次，并始终委托给注入的调度入口（生产环境为 DataSourceManager）。
 * 故意不接收上下文参数——数据源、世代和撤销上下文只能由主进程裁决。
 */
export interface GoodsDataDispatcher {
  list(): MaybePromise<Goods[]>
  listPage(query: unknown): MaybePromise<GoodsPage>
  listCartonSizes(): MaybePromise<string[]>
  create(input: unknown): MaybePromise<GoodsMutationResult>
  update(id: unknown, input: unknown): MaybePromise<GoodsMutationResult>
  updateStock(id: unknown, stocks: unknown): MaybePromise<GoodsMutationResult>
  remove(id: unknown): MaybePromise<void>
  removeMany(ids: unknown): MaybePromise<void>
  undo(): MaybePromise<GoodsUndoResult>
}
