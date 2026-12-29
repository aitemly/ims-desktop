import type { DataSource, Goods, GoodsMutationResult, GoodsPage, GoodsUndoResult, ServiceCapabilities } from '@ims/contracts'

export type MaybePromise<T> = T | Promise<T>

/** 调用上下文（由受信宿主构造；本地实例自身已固定本地数据库，不依赖 context 选库） */
export interface DataAccessContext {
  readonly source: DataSource
  readonly generation: number
  readonly undoContextId: string
  readonly signal?: AbortSignal
}

/** 本地/远端后端实现共同满足的货品数据访问接口 */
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
