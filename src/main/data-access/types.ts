import type { DataSource, Goods, GoodsMutationResult, GoodsPage, GoodsUndoResult, ServiceCapabilities } from '@ims/contracts'

export type MaybePromise<T> = T | Promise<T>

export interface DataAccessContext {
  readonly source: DataSource
  readonly generation: number
  readonly undoContextId: string
  readonly signal?: AbortSignal
}

export interface GoodsDataAccess {
  readonly capabilities?: Partial<ServiceCapabilities>
  list(context: DataAccessContext): MaybePromise<Goods[]>
  listPage(context: DataAccessContext, query: unknown): MaybePromise<GoodsPage>
  listCartonSizes(context: DataAccessContext): MaybePromise<string[]>
  create(context: DataAccessContext, input: unknown): MaybePromise<GoodsMutationResult>
  update(context: DataAccessContext, id: unknown, input: unknown): MaybePromise<GoodsMutationResult>
  updateStock(context: DataAccessContext, id: unknown, stocks: unknown): MaybePromise<GoodsMutationResult>
  remove(context: DataAccessContext, id: unknown): MaybePromise<void>
  removeMany(context: DataAccessContext, ids: unknown): MaybePromise<void>
  undo(context: DataAccessContext): MaybePromise<GoodsUndoResult>
}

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
